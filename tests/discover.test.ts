import assert from 'node:assert/strict';
import { test } from './testHarness';
import { DiscoverIndex } from '../src/adapters/content/discoverIndex';
import { DiscoverService } from '../src/adapters/http/api/discoverService';
import { capabilitiesFor } from '../src/adapters/content/providerCapabilities';
import { decodeBrowseRef } from '../src/domain/media/browseRef';
import type {
  BrowsableService,
  ContentFolder,
  ContentFolderItem,
  ContentFolderSection,
} from '../src/ports/ContentTypes';

// Discover is every service's front read as one page. What these guard is what a listener
// would see: a shelf nobody put forward, a record standing on the page twice, one service's
// front with the other's hung underneath, and a service that is down taking the page with it.

type Front = { folders: Record<string, ContentFolderItem[]>; sections?: Record<string, ContentFolderSection[]> };

const door = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'category' });
const album = (id: string, name: string, artist = ''): ContentFolderItem => ({ id, name, artist, kind: 'album', audiopath: id });
const playlist = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'playlist' });
const track = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'track', audiopath: id });
const albums = (prefix: string, count: number): ContentFolderItem[] =>
  Array.from({ length: count }, (_, index) => album(`${prefix}${index}`, `${prefix} ${index}`, `${prefix} artist ${index}`));

function fakeService(
  key: string,
  front: Front,
  options: { provider?: string; fail?: (folderId: string) => boolean; asks?: string[]; hang?: () => boolean } = {},
): BrowsableService {
  const provider = options.provider ?? key;
  return {
    key,
    provider,
    title: key,
    rootFolderId: 'root',
    collectionFolders: async () => ['root'],
    searchSource: null,
    capabilities: capabilitiesFor(provider),
    browse: async (folderId, offset, limit): Promise<ContentFolder | null> => {
      options.asks?.push(`${key}:${folderId}:${limit}`);
      if (options.hang?.()) {
        return new Promise(() => undefined);
      }
      if (options.fail?.(folderId)) {
        throw new Error('service is down');
      }
      const all = front.folders[folderId];
      if (!all) {
        return null;
      }
      const sections = front.sections?.[folderId];
      return {
        id: folderId,
        name: folderId,
        items: all.slice(offset, offset + limit),
        totalitems: all.length,
        start: offset,
        ...(sections ? { sections } : {}),
      };
    },
  };
}

/** A service that knows the listener: a feed of its own shelves, and folders beside it. */
function apple(overrides: Parameters<typeof fakeService>[2] = {}): BrowsableService {
  const made = [playlist('pl-new', 'Nieuwe muziek'), playlist('pl-rep', 'Op repeat'), playlist('pl-ess', 'Jouw essentials'), playlist('pl-chill', 'Chill')];
  const fans = albums('fans', 6);
  return fakeService('applemusic', {
    folders: {
      root: [
        door('new-releases', 'New Releases'), door('recommended-albums', 'Recommended Albums'),
        door('albums', 'Albums'), door('artists', 'Artists'), door('playlists', 'Playlists'), door('songs', 'Songs'),
        door('recent', 'Recently Added'),
      ],
      recent: albums('mine', 12),
      'new-releases': [album('am-gilded', 'The Gilded Age', 'Harry Gregson-Williams'), album('am-shared', 'Head Trip', 'Calvin Harris'), ...albums('am-new', 4)],
      // The feed's shelves again, flattened: nothing on it is not already on the page.
      'recommended-albums': fans,
      albums: albums('mine', 30),
    },
    sections: {
      root: [
        { id: '6-a', name: 'Voor jou gemaakte afspeellijsten', items: made },
        { id: '15-b', name: 'Vinden fans van J.J. Cale leuk', items: fans },
        { id: '15-c', name: 'Te weinig', items: albums('thin', 2) },
      ],
    },
  }, overrides);
}

/** A service that only lists folders. */
function spotify(overrides: Parameters<typeof fakeService>[2] = {}): BrowsableService {
  return fakeService('spotify', {
    folders: {
      root: [
        door('popular', 'Popular Playlists'), door('new', 'New Releases'), door('genres', 'Genres & Moods'),
        door('playlists', 'My Playlists'), door('liked', 'Liked Songs'), door('albums', 'Albums'), door('artists', 'Artists'),
      ],
      popular: Array.from({ length: 20 }, (_, index) => playlist(`sp-pop${index}`, `Popular ${index}`)),
      new: [album('sp-untitled', 'UNTITLED', 'Somebody'), album('sp-shared', 'Head Trip', 'Calvin Harris'), ...albums('sp-new', 4)],
      // Doors, not sleeves: a folder of folders is not a shelf.
      genres: Array.from({ length: 8 }, (_, index) => door(`genre${index}`, `Genre ${index}`)),
      liked: Array.from({ length: 8 }, (_, index) => track(`liked${index}`, `Liked ${index}`)),
      albums: albums('saved', 30),
    },
  }, overrides);
}

const library = (): BrowsableService =>
  fakeService('library', { folders: { root: [door('folders', 'Folders')], folders: albums('disk', 20) } });

const names = (index: DiscoverIndex, services?: string[]): string[] =>
  index.shelves(services ? { services } : {}).map((shelf) => shelf.name);

test('discover: the services take turns, and the one that knows the listener opens the page', async () => {
  const index = new DiscoverIndex({ services: () => [library(), spotify(), apple()] });
  await index.ensure();
  assert.deepEqual(names(index), [
    'Voor jou gemaakte afspeellijsten',
    'Popular Playlists',
    'Vinden fans van J.J. Cale leuk',
    'New Releases',
  ]);
});

test('discover: a shelf is what a service put forward — not its collection, a folder of folders, songs, or a pair', async () => {
  const index = new DiscoverIndex({ services: () => [library(), spotify(), apple()] });
  await index.ensure();
  const shown = names(index);
  // What was added lately is the collection in another order; the collection answers that.
  for (const absent of ['Albums', 'My Playlists', 'Liked Songs', 'Genres & Moods', 'Te weinig', 'Folders', 'Recently Added']) {
    assert.ok(!shown.includes(absent), `${absent} is not a shelf`);
  }
  // The library has no catalogue beyond what is the listener's own, and is not asked at all.
  assert.deepEqual(index.status().map((status) => status.service), ['spotify', 'applemusic']);
});

test('discover: two services that both carry a shelf of one name share it, sleeve by sleeve', async () => {
  const index = new DiscoverIndex({ services: () => [spotify(), apple()] });
  await index.ensure();
  const fresh = index.shelves().find((shelf) => shelf.name === 'New Releases')!;
  assert.deepEqual(fresh.services, ['spotify', 'applemusic']);
  assert.deepEqual(
    fresh.rows.slice(0, 3).map((row) => row.versions.map((version) => `${version.service}:${version.item.id}`)),
    [['spotify:sp-untitled'], ['applemusic:am-gilded'], ['spotify:sp-shared', 'applemusic:am-shared']],
  );
  // The record both list as new is one sleeve; eleven records stand on a shelf of two times six.
  assert.equal(fresh.rows.length, 11);
  // Shared between two services, it is nobody's folder to open.
  assert.equal(fresh.folder, undefined);
});

test('discover: a sleeve stands on the page once, and a shelf that only repeats is not shown', async () => {
  const index = new DiscoverIndex({ services: () => [spotify(), apple()] });
  await index.ensure();
  // Everything in "Recommended Albums" is already under "Vinden fans van J.J. Cale leuk".
  assert.ok(!names(index).includes('Recommended Albums'));
  const seen = new Set<string>();
  for (const shelf of index.shelves()) {
    for (const row of shelf.rows) {
      for (const version of row.versions) {
        const identity = `${version.service}|${version.item.id}`;
        assert.ok(!seen.has(identity), `${identity} is on the page twice`);
        seen.add(identity);
      }
    }
  }
});

test('discover: narrowed to one service, a shelf is that service\'s folder and says so', async () => {
  const index = new DiscoverIndex({ services: () => [spotify(), apple()] });
  await index.ensure();
  assert.deepEqual(names(index, ['spotify']), ['Popular Playlists', 'New Releases']);
  const fresh = index.shelves({ services: ['spotify'] }).find((shelf) => shelf.name === 'New Releases')!;
  assert.deepEqual(fresh.services, ['spotify']);
  assert.equal(fresh.folder?.item.id, 'new');

  const answer = await new DiscoverService(index).describe({ services: ['spotify'] });
  const shelf = answer.shelves.find((entry) => entry.name === 'New Releases')!;
  assert.deepEqual(decodeBrowseRef(shelf.folder!), { target: 'container', kind: 'category', service: 'spotify', folderId: 'new' });
  assert.equal(shelf.items[0]!.name, 'UNTITLED');
  assert.equal(shelf.items[0]!.service, 'spotify');
  // A feed's shelf is not a folder, and has nothing behind it to open.
  const feed = (await new DiscoverService(index).describe({ services: [] })).shelves[0]!;
  assert.equal(feed.name, 'Voor jou gemaakte afspeellijsten');
  assert.equal(feed.folder, undefined);
});

test('discover: over the API a record in two services is one item with its versions', async () => {
  const index = new DiscoverIndex({ services: () => [spotify(), apple()] });
  const answer = await new DiscoverService(index).describe({ services: [] });
  const fresh = answer.shelves.find((shelf) => shelf.name === 'New Releases')!;
  const shared = fresh.items.find((item) => item.name === 'Head Trip')!;
  assert.deepEqual(shared.versions?.map((version) => version.service), ['spotify', 'applemusic']);
  assert.equal(fresh.items.find((item) => item.name === 'UNTITLED')!.versions, undefined);
  assert.deepEqual(answer.services.map((service) => [service.service, service.failed]), [['spotify', undefined], ['applemusic', undefined]]);
  assert.ok(answer.updatedAt);
});

test('discover: a shelf is twelve sleeves, and a folder is asked for no more', async () => {
  const asks: string[] = [];
  const index = new DiscoverIndex({ services: () => [spotify({ asks })] });
  await index.ensure();
  assert.equal(index.shelves()[0]!.rows.length, 12);
  assert.ok(asks.includes('spotify:popular:12'));
  // Its own collection is not looked into: that is the collection's to read.
  assert.ok(!asks.some((ask) => ask.startsWith('spotify:albums') || ask.startsWith('spotify:playlists')));
});

test('discover: a front is read once and kept; an old one is served while it is read again', async () => {
  let now = 1_000_000;
  const asks: string[] = [];
  const index = new DiscoverIndex({ services: () => [spotify({ asks })], now: () => now });
  await index.ensure();
  const first = asks.length;
  await index.ensure();
  assert.equal(asks.length, first);

  now += 31 * 60 * 1000;
  await index.ensure();
  // Answered from the front it had, with the reading under way behind it.
  assert.deepEqual(names(index), ['Popular Playlists', 'New Releases']);
  await index.settled();
  assert.equal(asks.length, first * 2);
  assert.equal(index.readAt(), now);
});

test('discover: a service that is down keeps the front it had, and the other one is still a page', async () => {
  let now = 1_000_000;
  let down = false;
  const index = new DiscoverIndex({
    services: () => [spotify(), apple({ fail: () => down })],
    now: () => now,
  });
  await index.ensure();
  const before = names(index);

  down = true;
  now += 31 * 60 * 1000;
  await index.ensure();
  await index.settled();
  assert.deepEqual(names(index), before);
  assert.deepEqual(index.status().map((status) => [status.service, status.failed]), [['spotify', false], ['applemusic', true]]);
});

test('discover: a service that never answered leaves a page of the ones that did', async () => {
  const index = new DiscoverIndex({
    services: () => [spotify(), apple({ hang: () => true })],
    pageTimeoutMs: 20,
  });
  await index.ensure();
  assert.deepEqual(names(index), ['Popular Playlists', 'New Releases']);
  const answer = await new DiscoverService(index).describe({ services: [] });
  assert.deepEqual(answer.services.map((service) => [service.service, service.failed, service.updatedAt === null]), [
    ['spotify', undefined, false],
    ['applemusic', true, true],
  ]);
});

test('discover: one folder that will not open is one shelf missing, not the front', async () => {
  const index = new DiscoverIndex({ services: () => [spotify({ fail: (folderId) => folderId === 'popular' })] });
  await index.ensure();
  assert.deepEqual(names(index), ['New Releases']);
  assert.equal(index.status()[0]!.failed, false);
});

test('discover: a folder that is itself a page of shelves gives its shelves', async () => {
  const tidal = fakeService('tidal', {
    folders: { root: [door('home', 'Home'), door('albums', 'Albums')], home: [door('more', 'More')] },
    sections: { home: [{ id: 'a', name: 'Because you listened', items: albums('because', 5) }, { id: 'b', name: 'Rising', items: albums('rising', 4) }] },
  });
  const index = new DiscoverIndex({ services: () => [tidal] });
  await index.ensure();
  assert.deepEqual(names(index), ['Because you listened', 'Rising']);
});

test('discover: a service taken out of the configuration takes its front with it', async () => {
  let configured = [spotify(), apple()];
  const index = new DiscoverIndex({ services: () => configured });
  await index.ensure();
  configured = [configured[0]!];
  await index.ensure();
  assert.deepEqual(names(index), ['Popular Playlists', 'New Releases']);
});
