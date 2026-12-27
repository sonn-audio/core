import assert from 'node:assert/strict';
import { test } from './testHarness';
import { CollectionIndex } from '../src/adapters/content/collectionIndex';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileCollectionStore } from '../src/adapters/content/collectionStore';
import type { CollectionShelf, CollectionStore } from '../src/adapters/content/collectionStore';
import { CollectionService } from '../src/adapters/http/api/collectionService';
import { compareSortKeys, foldName, letterOf, letterRuns, mergeKey, sortKey } from '../src/domain/media/collection';
import { decodeBrowseRef } from '../src/domain/media/browseRef';
import { capabilitiesFor } from '../src/adapters/content/providerCapabilities';
import { mapLibraryAlbum, mapLibraryPlaylist, mapLibraryTrack } from '../src/adapters/content/providers/applemusic/appleMusicParsers';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';
import type { BrowsableService, ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

// The collection is every service's "yours" read as one list. What these guard is the part a
// listener would notice: a record shown twice, two records shown as one, a list out of order,
// and a service that is down taking its albums with it.

test('collection: two services agree on a name when only the punctuation differs', () => {
  assert.equal(foldName('…And Out Of The Void Came Love'), foldName('...And Out of the Void Came Love'));
  assert.equal(foldName('An Acoustic Skunk Anansie - Live in London'), foldName('An Acoustic Skunk Anansie – Live In London'));
  assert.equal(foldName('Beyoncé'), foldName('Beyonce'));
  assert.equal(foldName('Simon & Garfunkel'), foldName('Simon and Garfunkel'));
  // An edition is another record, and stays one.
  assert.notEqual(foldName('Brand New Day'), foldName('Brand New Day (Expanded Edition)'));
});

test('collection: an album is its title and its artist, and is never merged on a title alone', () => {
  assert.equal(
    mergeKey('album', { name: 'Heligoland', artist: 'Massive Attack' }),
    mergeKey('album', { name: 'HELIGOLAND', artist: 'Massive Attack' }),
  );
  assert.notEqual(
    mergeKey('album', { name: 'Greatest Hits', artist: 'Queen' }),
    mergeKey('album', { name: 'Greatest Hits', artist: 'ABBA' }),
  );
  assert.equal(mergeKey('album', { name: 'Greatest Hits' }), null);
  // Two playlists of one name are two lists; a station is an address, not a name.
  assert.equal(mergeKey('playlist', { name: 'Favourites' }), null);
  assert.equal(mergeKey('radio', { name: 'NPO Radio 2' }), null);
  // The same song on the album and on a compilation are two entries.
  assert.notEqual(
    mergeKey('track', { name: 'Teardrop', artist: 'Massive Attack', album: 'Mezzanine' }),
    mergeKey('track', { name: 'Teardrop', artist: 'Massive Attack', album: 'Collected' }),
  );
});

test('collection: the alphabet opens on A — punctuation does not count and digits come last', () => {
  const names = ['21', '…And Out of the Void Came Love', 'Absolute Garbage', '#8', 'Volume 10', 'Volume 2', 'Élan'];
  const sorted = [...names].sort((a, b) => compareSortKeys(sortKey(a), sortKey(b)));
  assert.deepEqual(sorted, [
    'Absolute Garbage', '…And Out of the Void Came Love', 'Élan', 'Volume 2', 'Volume 10', '#8', '21',
  ]);
});

test('collection: a name is filed without its article, as a rack files it', () => {
  const names = ['The National', 'A Rush of Blood to the Head', 'An Awesome Wave', 'Moon Safari', 'The The', 'A', 'Los Angeles', 'A-ha'];
  const sorted = [...names].sort((a, b) => compareSortKeys(sortKey(a), sortKey(b)));
  assert.deepEqual(sorted, [
    'A', 'A-ha', 'An Awesome Wave', 'Los Angeles', 'Moon Safari', 'The National', 'A Rush of Blood to the Head', 'The The',
  ]);
  // Punctuation in front of the article does not hide it, nor behind it what follows.
  assert.equal(sortKey('…The Dandy Warhols Come Down'), 'dandy warhols come down');
  assert.equal(sortKey('The (International) Noise Conspiracy'), 'international) noise conspiracy');
});

test('collection: the divider cards are runs of a sorted list, with one card for what has no letter', () => {
  const names = [
    'Aerosmith', 'Ærø', 'Air', 'The Beatles', 'Élan', 'Zucchero', 'Ωmega', 'Кино', '10cc', '2 Unlimited', '',
  ];
  const keys = names.map(sortKey).sort(compareSortKeys);
  // A name with nothing to sort on stands last in a list; the index puts it there itself.
  const ordered = [...keys.filter(Boolean), ...keys.filter((key) => !key)];
  assert.deepEqual(letterRuns(ordered), [
    { letter: 'A', start: 0, count: 3 },
    { letter: 'B', start: 3, count: 1 },
    { letter: 'E', start: 4, count: 1 },
    { letter: 'Z', start: 5, count: 1 },
    { letter: '#', start: 6, count: 5 },
  ]);
  assert.equal(letterOf(sortKey('ßig')), 'S');
  assert.equal(letterOf(sortKey('…And Justice for All')), 'A');
  assert.deepEqual(letterRuns([]), []);
});

// ── A house with a library, two streaming services and a radio ─────────────────────────────

type Folders = Record<string, ContentFolderItem[]>;

const container = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'category' });
const album = (id: string, name: string, artist: string): ContentFolderItem => ({
  id, name, artist, kind: 'album', audiopath: id, coverurl: `http://cover/${id}`,
});
const artist = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'artist' });
const playlist = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'playlist' });
const track = (id: string, name: string, by: string, on: string): ContentFolderItem => ({
  id, name, artist: by, album: on, kind: 'track', audiopath: id, duration: 200,
});
const station = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'radio', audiopath: id });

function fakeService(
  key: string,
  folders: Folders,
  options: { provider?: string; root?: string; fail?: () => boolean; asks?: string[]; ignoreOffset?: boolean } = {},
): BrowsableService {
  const provider = options.provider ?? key;
  const root = options.root ?? 'root';
  return {
    key,
    provider,
    title: key,
    rootFolderId: root,
    collectionFolders: async () => [root],
    searchSource: null,
    capabilities: capabilitiesFor(provider),
    browse: async (folderId, offset, limit): Promise<ContentFolder | null> => {
      options.asks?.push(`${key}:${folderId}:${offset}`);
      if (options.fail?.()) {
        throw new Error('service is down');
      }
      const all = folders[folderId];
      if (!all) {
        return null;
      }
      const from = options.ignoreOffset ? 0 : offset;
      return { id: folderId, name: folderId, items: all.slice(from, from + limit), totalitems: all.length, totalKnown: !options.ignoreOffset, start: offset };
    },
  };
}

class MemoryStore implements CollectionStore {
  public shelves = new Map<string, CollectionShelf>();
  public async load(): Promise<CollectionShelf[]> { return [...this.shelves.values()]; }
  public async save(shelf: CollectionShelf): Promise<void> { this.shelves.set(shelf.service, structuredClone(shelf)); }
  public async remove(service: string): Promise<void> { this.shelves.delete(service); }
}

function house(overrides: { appleDown?: () => boolean; asks?: string[] } = {}) {
  const library = fakeService('library', {
    root: [container('albums', 'Albums'), container('tracks', 'Tracks'), container('folders', 'Folders')],
    albums: [{ id: 'lib-journeyman', name: 'Journeyman', kind: 'album', place: { albumArtist: 'Eric Clapton' } }],
    tracks: [track('lib-t1', 'Pretending', 'Eric Clapton', 'Journeyman')],
    folders: [{ id: 'dir', name: 'A directory', kind: 'folder' }],
  });
  const apple = fakeService('applemusic', {
    root: [container('new', 'New Releases'), container('al', 'Albums'), container('ar', 'Artists'), container('pl', 'Playlists'), container('so', 'Songs')],
    new: [album('am-new', 'Not Mine', 'Somebody')],
    al: [
      album('am-heligoland', 'Heligoland', 'Massive Attack'),
      album('am-void', '…And Out of the Void Came Love', 'The Veils'),
      album('am-journeyman', 'Journeyman', 'Eric Clapton'),
      album('am-21', '21', 'Adele'),
    ],
    ar: [artist('am-veils', 'The Veils'), artist('am-adele', 'Adele')],
    pl: [playlist('am-fav', 'Favourites')],
    so: [track('am-t1', 'Pretending', 'Eric Clapton', 'Journeyman'), track('am-t2', 'Hello', 'Adele', '25')],
  }, { fail: overrides.appleDown, asks: overrides.asks });
  const spotify = fakeService('spotify', {
    root: [container('pop', 'Popular Playlists'), container('mine', 'My Playlists'), container('liked', 'Liked Songs'), container('al', 'Albums'), container('ar', 'Artists')],
    pop: [playlist('sp-pop', 'Top 50')],
    mine: [playlist('sp-fav', 'Favourites')],
    liked: [track('sp-t1', 'Hello', 'Adele', '25')],
    al: [
      album('sp-void', '...And Out Of The Void Came Love', 'The Veils'),
      album('sp-mezzanine', 'Mezzanine', 'Massive Attack'),
    ],
    ar: [artist('sp-veils', 'The Veils')],
  });
  const radio = fakeService('radio', {
    start: [container('presets', 'TuneIn Presets'), container('custom', 'Custom Streams')],
    presets: [station('st-1', 'NPO Radio 2'), station('st-2', 'Radio Paradise')],
    custom: [],
  }, { provider: 'radio', root: 'start' });
  return [library, apple, spotify, radio];
}

function build(
  services: BrowsableService[],
  store = new MemoryStore(),
  clock = { now: 1_000_000 },
  options: { onChange?: () => void; pageTimeoutMs?: number } = {},
) {
  const index = new CollectionIndex({
    services: () => services,
    store,
    onChange: () => options.onChange?.(),
    now: () => clock.now,
    pause: async () => undefined,
    ...(options.pageTimeoutMs ? { pageTimeoutMs: options.pageTimeoutMs } : {}),
  });
  return { index, store, clock };
}

test('collection: every service is read through, and a record in two of them is one row', async () => {
  const { index } = build(house());
  await index.ensure();
  await index.settled();

  const albums = index.rows('album');
  assert.deepEqual(
    albums.map((row) => `${row.versions[0]!.entry.name} [${row.versions.map((v) => v.service).join('+')}]`),
    [
      '…And Out of the Void Came Love [applemusic+spotify]',
      'Heligoland [applemusic]',
      // The library is listed first, so its copy is the one a row opens with.
      'Journeyman [library+applemusic]',
      'Mezzanine [spotify]',
      '21 [applemusic]',
    ],
  );
  // What a service merely offers — its new releases, its charts — is not the listener's.
  assert.ok(!albums.some((row) => row.versions[0]!.entry.name === 'Not Mine'));
  assert.deepEqual(index.totals(), { album: 5, artist: 2, playlist: 2, track: 2, radio: 2 });
  // Two playlists of one name stay two.
  assert.deepEqual(index.rows('playlist').map((row) => row.versions[0]!.service), ['applemusic', 'spotify']);
});

test('collection: two rows of one name within a service stay two, as the service lists them', async () => {
  const apple = fakeService('applemusic', {
    root: [container('al', 'Albums')],
    al: [album('am-1-2000', '1', 'The Beatles'), album('am-1-2015', '1', 'The Beatles')],
  });
  const spotify = fakeService('spotify', { root: [container('al', 'Albums')], al: [album('sp-1', '1', 'The Beatles')] });
  const { index } = build([apple, spotify]);
  await index.ensure();
  await index.settled();
  assert.deepEqual(
    index.rows('album').map((row) => row.versions.map((version) => version.entry.id)),
    [['am-1-2000', 'sp-1'], ['am-1-2015']],
  );
});

test('collection: narrowed to one service, the list and its count are that service alone', async () => {
  const { index } = build(house());
  await index.ensure();
  await index.settled();
  const rows = index.rows('album', { services: ['spotify'] });
  assert.deepEqual(rows.map((row) => row.versions[0]!.entry.id), ['sp-void', 'sp-mezzanine']);
  assert.ok(rows.every((row) => row.versions.length === 1));
  // By artist: Massive Attack before The Veils.
  assert.deepEqual(
    index.rows('album', { services: ['spotify'], sort: 'artist' }).map((row) => row.versions[0]!.entry.id),
    ['sp-mezzanine', 'sp-void'],
  );
});

test('collection: a list says where each letter starts, in the order it is asked for', async () => {
  const { index } = build(house());
  await index.ensure();
  await index.settled();
  assert.deepEqual(index.letters('album'), [
    { letter: 'A', start: 0, count: 1 },
    { letter: 'H', start: 1, count: 1 },
    { letter: 'J', start: 2, count: 1 },
    { letter: 'M', start: 3, count: 1 },
    { letter: '#', start: 4, count: 1 },
  ]);
  // By artist the cards are the artists': Adele, Eric Clapton, Massive Attack twice, The Veils under V.
  assert.deepEqual(index.letters('album', { sort: 'artist' }), [
    { letter: 'A', start: 0, count: 1 },
    { letter: 'E', start: 1, count: 1 },
    { letter: 'M', start: 2, count: 2 },
    { letter: 'V', start: 4, count: 1 },
  ]);
  // Narrowed, the cards count what that service holds.
  assert.deepEqual(index.letters('album', { services: ['spotify'] }), [
    { letter: 'A', start: 0, count: 1 },
    { letter: 'M', start: 1, count: 1 },
  ]);
});

test('collection: a service that is down keeps the albums it had, and says so', async () => {
  let down = false;
  const services = house({ appleDown: () => down });
  const { index, clock } = build(services);
  await index.ensure();
  await index.settled();
  assert.equal(index.rows('album').length, 5);

  down = true;
  clock.now += 2 * 60 * 60 * 1000;
  await index.ensure();
  await index.settled();
  assert.equal(index.rows('album').length, 5, 'the shelf from before is still served');
  const apple = index.status().find((status) => status.service === 'applemusic')!;
  assert.equal(apple.failed, true);
  assert.equal(apple.counts.album, 4);
});

test('collection: nothing is read again while the shelves are fresh, and they survive a restart', async () => {
  const asks: string[] = [];
  const services = house({ asks });
  const first = build(services);
  await first.index.ensure();
  await first.index.settled();
  const read = asks.length;
  assert.ok(read > 0);

  await first.index.ensure();
  await first.index.settled();
  assert.equal(asks.length, read, 'a second ask within the hour reads nothing');

  // A new process with the same disk answers at once, without a single request.
  const second = build(services, first.store, first.clock);
  await second.index.ensure();
  assert.equal(second.index.building, false);
  assert.equal(second.index.rows('album').length, 5);
  assert.equal(asks.length, read);

  // Past its age the shelf is read again — and served meanwhile.
  second.clock.now += 61 * 60 * 1000;
  await second.index.ensure();
  assert.equal(second.index.building, true);
  assert.equal(second.index.rows('album').length, 5);
  await second.index.settled();
  assert.ok(asks.length > read);
});

test('collection: a list made here is on its shelf at once, and only the lists are read for it', async () => {
  const asks: string[] = [];
  const folders: Folders = {
    root: [container('albums', 'Albums'), container('lists', 'Playlists')],
    albums: [{ id: 'lib-journeyman', name: 'Journeyman', kind: 'album', place: { albumArtist: 'Eric Clapton' } }],
    lists: [playlist('lib-sunday', 'Sunday')],
  };
  let changes = 0;
  const { index, store } = build([fakeService('library', folders, { asks })], undefined, undefined, {
    onChange: () => { changes += 1; },
  });
  await index.ensure();
  await index.settled();
  assert.deepEqual(index.rows('playlist').map((row) => row.versions[0]!.entry.name), ['Sunday']);

  // One is made and one renamed; the hour has not passed.
  folders.lists = [playlist('lib-sunday', 'Zondag'), playlist('lib-cooking', 'Koken')];
  asks.length = 0;
  const heard = changes;
  await index.rereadLists('library');
  assert.deepEqual(index.rows('playlist').map((row) => row.versions[0]!.entry.name).sort(), ['Koken', 'Zondag']);
  assert.equal(index.rows('album').length, 1, 'the rest of the shelf stays as it was read');
  assert.deepEqual(asks, ['library:root:0', 'library:lists:0'], 'the albums are not read again');
  assert.ok(changes > heard, 'a listener hears of it');
  assert.equal(store.shelves.get('library')?.entries.filter((entry) => entry.kind === 'playlist').length, 2);

  // Thrown away, all of them.
  folders.lists = [];
  await index.rereadLists('library');
  assert.equal(index.rows('playlist').length, 0);
  await index.rereadLists('spotify');
});

test('collection: a long list is read page by page, and a service that ignores the offset ends', async () => {
  const many = Array.from({ length: 130 }, (_, i) => album(`a-${i}`, `Album ${i}`, 'Artist'));
  const asks: string[] = [];
  const paged = fakeService('applemusic', { root: [container('al', 'Albums')], al: many }, { asks });
  const { index } = build([paged]);
  await index.ensure();
  await index.settled();
  assert.equal(index.rows('album').length, 130);
  assert.deepEqual(asks.filter((ask) => ask.includes(':al:')), ['applemusic:al:0', 'applemusic:al:50', 'applemusic:al:100']);

  const stuck = fakeService('tidal', { root: [container('al', 'Albums')], al: many }, { ignoreOffset: true });
  const other = build([stuck]);
  await other.index.ensure();
  await other.index.settled();
  assert.equal(other.index.rows('album').length, 50, 'the first page, once');
});

test('collection: a first reading shows its albums before its songs are in', async () => {
  const seen: number[][] = [];
  const holder: { index?: CollectionIndex } = {};
  const built = build(house().filter((service) => service.key === 'applemusic'), new MemoryStore(), { now: 1 }, {
    onChange: () => {
      const totals = holder.index!.totals();
      seen.push([totals.album, totals.track]);
    },
  });
  holder.index = built.index;
  await built.index.ensure();
  await built.index.settled();
  assert.ok(
    seen.some(([albums, tracks]) => albums === 4 && tracks === 0),
    'the albums were there while the songs were still being read',
  );
  assert.deepEqual(seen.at(-1), [4, 2]);
  // Half a reading is never stored: a restart must not take it for the collection.
  assert.equal(built.store.shelves.get('applemusic')!.entries.length, 9);
});

test('collection: a service that never answers a page does not hold the reading open for ever', async () => {
  const hanging: BrowsableService = {
    ...fakeService('tidal', { root: [container('al', 'Albums')] }),
    browse: (folderId) =>
      folderId === 'root'
        ? Promise.resolve({ id: 'root', name: 'root', items: [container('al', 'Albums')], totalitems: 1, totalKnown: true, start: 0 })
        : new Promise(() => undefined),
  };
  const others = house().filter((service) => service.key === 'spotify');
  const { index } = build([hanging, ...others], new MemoryStore(), { now: 1 }, { pageTimeoutMs: 20 });
  await index.ensure();
  await index.settled();
  assert.equal(index.building, false);
  assert.equal(index.status().find((status) => status.service === 'tidal')!.failed, true);
  assert.equal(index.rows('album').length, 2, 'the service after it was still read');
});

test('collection: newest first is by when a record came into the house, and the rest follows by name', async () => {
  const day = 24 * 60 * 60 * 1000;
  const dated = (item: ContentFolderItem, daysAgo: number): ContentFolderItem => ({ ...item, addedAt: 100 * day - daysAgo * day });
  const apple = fakeService('applemusic', {
    root: [container('al', 'Albums')],
    al: [
      dated(album('am-heligoland', 'Heligoland', 'Massive Attack'), 30),
      dated(album('am-void', 'Out of the Void', 'The Veils'), 2),
      album('am-21', '21', 'Adele'),
      album('am-blue', 'Blue', 'Joni Mitchell'),
    ],
  });
  const spotify = fakeService('spotify', {
    root: [container('al', 'Albums')],
    al: [
      // Saved here today, but in the house for a month already: not new.
      dated(album('sp-heligoland', 'Heligoland', 'Massive Attack'), 0),
      dated(album('sp-mezzanine', 'Mezzanine', 'Massive Attack'), 5),
    ],
  });
  const { index } = build([apple, spotify]);
  await index.ensure();
  await index.settled();
  const newest = (sort: 'added' | 'name') => index.rows('album', { sort }).map((row) => row.versions[0]!.entry.name);
  assert.deepEqual(newest('added'), ['Out of the Void', 'Mezzanine', 'Heligoland', 'Blue', '21']);
  // A list in order of time has no alphabet; the same list by name still has.
  assert.deepEqual(index.letters('album', { sort: 'added' }), []);
  assert.ok(index.letters('album', { sort: 'name' }).length > 0);

  const page = await new CollectionService(index).list({ kind: 'album', services: [], sort: 'added', start: 0, limit: 2 });
  assert.deepEqual(page.items.map((item) => item.name), ['Out of the Void', 'Mezzanine']);
  // Each row says when, so a reader can tell the dated rows from the ones that follow by name.
  assert.equal(page.items[0]!.addedAt, new Date(98 * day).toISOString());
  const all = await new CollectionService(index).list({ kind: 'album', services: [], sort: 'added', start: 0, limit: 10 });
  assert.equal(all.items.find((item) => item.name === 'Heligoland')!.addedAt, new Date(70 * day).toISOString());
  assert.equal(all.items.find((item) => item.name === '21')!.addedAt, undefined);
  assert.equal(page.total, 5);
  assert.deepEqual(page.letters, []);
});

test('collection: when a record was added is kept between restarts', async () => {
  const apple = fakeService('applemusic', {
    root: [container('al', 'Albums')],
    al: [{ ...album('am-void', 'Out of the Void', 'The Veils'), addedAt: 1_700_000_000_000 }, album('am-21', '21', 'Adele')],
  });
  const { index, store } = build([apple]);
  await index.ensure();
  await index.settled();
  const entries = store.shelves.get('applemusic')!.entries;
  assert.equal(entries.find((entry) => entry.name === 'Out of the Void')!.addedAt, 1_700_000_000_000);
  // A service that does not say when is not given a time.
  assert.ok(!('addedAt' in entries.find((entry) => entry.name === '21')!));
});

test('collection: a shelf an older core wrote is shown, read again at once, and written anew', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-collection-'));
  try {
    const apple = fakeService('applemusic', {
      root: [container('al', 'Albums')],
      al: [{ ...album('am-void', 'Out of the Void', 'The Veils'), addedAt: 1_700_000_000_000 }],
    });
    const old = { service: 'applemusic', readAt: 1_000_000, truncated: false, entries: [
      { kind: 'album', id: 'am-void', audiopath: '', name: 'Out of the Void', artist: 'The Veils', album: '', coverurl: '', duration: 0 },
    ] };
    await fs.writeFile(path.join(dir, 'applemusic.json'), JSON.stringify({ version: 1, shelf: old }));
    // One from before any version this core can show is left to its reading.
    await fs.writeFile(path.join(dir, 'spotify.json'), JSON.stringify({ shelf: { ...old, service: 'spotify' } }));

    const store = new FileCollectionStore({ dir });
    const loaded = await store.load();
    assert.deepEqual(loaded.map((shelf) => [shelf.service, shelf.outdated]), [['applemusic', true]]);

    // Within its hour, but outdated: served as it is while it is read again.
    const index = new CollectionIndex({
      services: () => [apple],
      store,
      onChange: () => undefined,
      now: () => 1_000_000 + 60_000,
      pause: async () => undefined,
    });
    await index.ensure();
    assert.equal(index.building, true);
    assert.equal(index.rows('album').length, 1);
    await index.settled();
    assert.equal(index.rows('album')[0]!.versions[0]!.entry.addedAt, 1_700_000_000_000);

    const written = JSON.parse(await fs.readFile(path.join(dir, 'applemusic.json'), 'utf-8'));
    assert.equal(written.version, 2);
    assert.ok(!('outdated' in written.shelf));
    assert.deepEqual((await new FileCollectionStore({ dir }).load()).map((shelf) => shelf.outdated), [undefined]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('collection: the API answers in browse items, with the versions where there are several', async () => {
  const { index } = build(house());
  const service = new CollectionService(index);
  const first = await service.describe();
  assert.equal(first.state, 'building');
  await index.settled();

  const described = await service.describe();
  assert.equal(described.state, 'ready');
  assert.deepEqual(described.kinds, [
    { kind: 'album', total: 5 },
    { kind: 'artist', total: 2 },
    { kind: 'playlist', total: 2 },
    { kind: 'track', total: 2 },
    { kind: 'radio', total: 2 },
  ]);
  assert.equal(described.services.find((entry) => entry.service === 'spotify')!.kinds.album, 2);
  assert.ok(described.updatedAt);

  const page = await service.list({ kind: 'album', services: [], sort: 'name', start: 0, limit: 2 });
  assert.equal(page.total, 5);
  assert.equal(page.items.length, 2);
  const shared = page.items[0]!;
  assert.equal(shared.service, 'applemusic');
  assert.equal(shared.artist, 'The Veils');
  assert.deepEqual(shared.versions?.map((version) => version.service), ['applemusic', 'spotify']);
  // Each version's id opens in its own service.
  const spotifyRef = decodeBrowseRef(shared.versions![1]!.id);
  assert.ok(spotifyRef && spotifyRef.target === 'container' && spotifyRef.service === 'spotify' && spotifyRef.folderId === 'sp-void');
  assert.equal(page.items[1]!.versions, undefined);

  const stations = await service.list({ kind: 'radio', services: [], sort: 'name', start: 0, limit: 50 });
  assert.deepEqual(stations.items.map((item) => [item.name, item.kind, item.playable]), [
    ['NPO Radio 2', 'radio', true],
    ['Radio Paradise', 'radio', true],
  ]);
  // The library's album names its artist through where it is filed.
  const journeyman = (await service.list({ kind: 'album', services: ['library'], sort: 'name', start: 0, limit: 5 })).items[0]!;
  assert.equal(journeyman.artist, 'Eric Clapton');
});

test('collection: a record is found again under the id its service listed it with', async () => {
  const store = new MemoryStore();
  const { index } = build(house(), store);
  // Before anything was read there is nothing to find, and asking does not start a reading.
  assert.equal(await index.find('spotify', 'sp-mezzanine'), null);
  assert.equal(index.building, false);

  await index.ensure();
  await index.settled();
  const service = new CollectionService(index);
  const mezzanine = await service.find('spotify', 'sp-mezzanine');
  assert.deepEqual([mezzanine?.name, mezzanine?.artist, mezzanine?.kind], ['Mezzanine', 'Massive Attack', 'album']);
  const ref = decodeBrowseRef(mezzanine!.id);
  assert.ok(ref && ref.target === 'container' && ref.service === 'spotify' && ref.folderId === 'sp-mezzanine');
  assert.equal((await service.find('applemusic', 'am-fav'))?.name, 'Favourites');
  // An id belongs to its service, and what a service merely offers is not kept.
  assert.equal(await service.find('applemusic', 'sp-mezzanine'), null);
  assert.equal(await service.find('applemusic', 'am-new'), null);

  // After a restart the stored shelves answer, without a reading.
  const again = build(house(), store).index;
  assert.equal((await again.find('spotify', 'sp-mezzanine'))?.artist, 'Massive Attack');
  assert.equal(again.building, false);
});

test('collection: a saved Spotify album names its artist, or it could never be matched', () => {
  const spotify = new SpotifyAccountProvider({
    providerId: 'spotify@A',
    account: { id: 'A', spotifyId: 'a', user: 'A', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  }) as any;
  const row = spotify.mapAlbum({ id: 'al', name: 'Mezzanine', artists: [{ id: 'ar', name: 'Massive Attack' }] });
  assert.equal(row.artist, 'Massive Attack');
  // The Loxone app reads the byline from `owner`, and still finds it there.
  assert.equal(row.owner, 'Massive Attack');
});

test('collection: a Spotify album found by browsing names its artist too', () => {
  const spotify = new SpotifyAccountProvider({
    providerId: 'spotify@A',
    account: { id: 'A', spotifyId: 'a', user: 'A', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  }) as any;
  const row = spotify.mapMediaEntry({ uri: 'spotify:album:al', kind: 'album', name: 'Head Trip', owner: 'Calvin Harris' });
  assert.equal(row.artist, 'Calvin Harris');
  // The Loxone app reads the byline from `owner`, and still finds it there.
  assert.equal(row.owner, 'Calvin Harris');
  // A playlist's owner is who made the list, not who plays on it.
  const list = spotify.mapMediaEntry({ uri: 'spotify:playlist:pl', kind: 'playlist', name: 'Hot Hits NL', owner: 'Spotify' });
  assert.equal(list.artist, undefined);
});

test('collection: Apple says when an album was added, and only on its library copy', () => {
  const row = mapLibraryAlbum('applemusic', {
    id: 'l.abc',
    attributes: { name: 'Blue', artistName: 'Joni Mitchell', dateAdded: '2026-12-20T10:00:00Z' },
    // The catalog copy is what is shown, and it never carries a date of its own.
    relationships: { catalog: { data: [{ attributes: { name: 'Blue', artistName: 'Joni Mitchell' } }] } },
  });
  assert.equal(row.addedAt, Date.parse('2026-12-20T10:00:00Z'));
  assert.equal(mapLibraryTrack('applemusic', { id: 'i.t', attributes: { name: 'A Case of You', dateAdded: '2026-12-21' } }).addedAt, Date.parse('2026-12-21'));
  assert.equal(mapLibraryPlaylist('applemusic', { id: 'p.x', attributes: { name: 'Mine', dateAdded: '2026-12-22' } }).addedAt, Date.parse('2026-12-22'));
  // An addition from before Apple kept dates has none.
  assert.equal(mapLibraryAlbum('applemusic', { id: 'l.old', attributes: { name: 'Old' } }).addedAt, undefined);
});

test('collection: a saved Spotify album keeps when it was saved', async () => {
  const spotify = new SpotifyAccountProvider({
    providerId: 'spotify@A',
    account: { id: 'A', spotifyId: 'a', user: 'A', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  }) as any;
  spotify.fetchPaged = async () => ({
    items: [
      { added_at: '2026-12-24T08:00:00Z', album: { id: 'al', name: 'Mezzanine', artists: [{ id: 'ar', name: 'Massive Attack' }] } },
      { album: { id: 'al2', name: 'Blue Lines', artists: [{ id: 'ar', name: 'Massive Attack' }] } },
      { added_at: '2026-12-01T08:00:00Z' },
    ],
    total: 3,
  });
  const { items } = await spotify.fetchUserAlbums(0, 50);
  assert.deepEqual(items.map((item: ContentFolderItem) => [item.name, item.addedAt]), [
    ['Mezzanine', Date.parse('2026-12-24T08:00:00Z')],
    ['Blue Lines', undefined],
  ]);
});
