import assert from 'node:assert/strict';
import { test } from './testHarness';
import { CollectionIndex } from '../src/adapters/content/collectionIndex';
import type { CollectionEntry, CollectionShelf } from '../src/adapters/content/collectionStore';
import type { DiscoverIndex, DiscoverShelf } from '../src/adapters/content/discoverIndex';
import type { ContentManager } from '../src/adapters/content/contentManager';
import { MediaServerCatalogue } from '../src/adapters/mediaserver/catalogue';
import { MediaContentProvider } from '../src/adapters/mediaserver/mediaContentProvider';
import { decodeObjectId, encodeContainerId } from '../src/adapters/mediaserver/objectId';
import type { BrowsableService } from '../src/ports/ContentTypes';

const entry = (kind: CollectionEntry['kind'], id: string, name: string, artist = ''): CollectionEntry => ({
  kind, id, audiopath: `x:${id}`, name, artist, album: '', coverurl: '', duration: 0,
});

const shelf = (service: string, entries: CollectionEntry[]): CollectionShelf => ({
  service, readAt: Date.now(), truncated: false, entries,
});

/** The provider over a house with a library and one streaming account. */
function house(options: { allowed?: string[]; shelves?: DiscoverShelf[] } = {}) {
  const keys = ['library', 'spotify'];
  const services = keys.map((key) => ({ key, title: key, provider: key }) as unknown as BrowsableService);
  const collection = new CollectionIndex({
    services: () => services,
    store: {
      load: async () => [
        shelf('library', [
          entry('album', 'l1', 'Mezzanine', 'Massive Attack'),
          entry('track', 't1', 'Teardrop', 'Massive Attack'),
          { ...entry('track', 't2', 'Nowhere'), audiopath: '' },
        ]),
        shelf('spotify', [
          entry('album', 's1', 'Mezzanine', 'Massive Attack'),
          entry('album', 's2', 'Dummy', 'Portishead'),
          entry('artist', 's3', 'Portishead'),
        ]),
      ],
      save: async () => undefined,
      remove: async () => undefined,
    },
  });
  const asked: Array<readonly string[] | undefined> = [];
  const discover = {
    ensure: async () => undefined,
    shelves: ({ services: wanted }: { services?: readonly string[] }) => {
      asked.push(wanted);
      return options.shelves ?? [];
    },
  } as unknown as DiscoverIndex;
  const allowed = options.allowed ?? keys;
  const provider = new MediaContentProvider(
    {} as ContentManager,
    () => allowed.map((key) => ({ key, title: key, rootFolderId: 'root', searchSource: null })) as never,
    () => 'http://sonn',
    new MediaServerCatalogue(collection, discover, () =>
      allowed.map((key) => ({ key, exceedsLibrary: key === 'spotify' })),
    ),
    (name) => `http://sonn/${name}.png`,
    () => 'Woonhuis',
  );
  return { provider, asked };
}

const titles = (result: { objects: Array<{ title: string }> }): string[] => result.objects.map((object) => object.title);

test('dlna catalogue: the root opens on the music, and what the house has nothing of is left out', async () => {
  const { provider } = house();
  const root = await provider.browse('0', 0, 0);
  assert.deepEqual(titles(root), ['Discover', 'Albums', 'Artists', 'Songs', 'Sources']);
  assert.deepEqual(titles(await provider.browse('0', 1, 2)), ['Albums', 'Artists']);
  assert.equal((await provider.browseMetadata('0'))?.title, 'Woonhuis');
});

test('dlna catalogue: an album two services have stands once, and opens in the service it is from', async () => {
  const { provider } = house();
  const albums = await provider.browse(encodeContainerId('catalogue', 'album'), 0, 0);
  assert.deepEqual(titles(albums), ['Dummy', 'Mezzanine']);
  assert.deepEqual(albums.objects.map((object) => decodeObjectId(object.id)), [
    { kind: 'container', service: 'spotify', folderId: 's2' },
    { kind: 'container', service: 'library', folderId: 'l1' },
  ]);
  // A page of it still says how long the whole list is.
  const second = await provider.browse(encodeContainerId('catalogue', 'album'), 1, 1);
  assert.deepEqual([titles(second), second.total], [['Mezzanine'], 2]);
});

test('dlna catalogue: a song that cannot be played is not listed', async () => {
  const { provider } = house();
  const songs = await provider.browse(encodeContainerId('catalogue', 'track'), 0, 0);
  assert.deepEqual([titles(songs), songs.total], [['Teardrop'], 1]);
  assert.equal(songs.objects[0]?.upnpClass, 'object.item.audioItem.musicTrack');
});

test('dlna catalogue: a service kept off DLNA is nowhere in it', async () => {
  const { provider } = house({ allowed: ['library'] });
  assert.deepEqual(titles(await provider.browse('0', 0, 0)), ['Albums', 'Songs', 'Sources']);
  assert.deepEqual(titles(await provider.browse(encodeContainerId('catalogue', 'album'), 0, 0)), ['Mezzanine']);
  assert.deepEqual(titles(await provider.browse(encodeContainerId('catalogue', 'sources'), 0, 0)), ['library']);
  const none = house({ allowed: [] });
  assert.deepEqual(titles(await none.provider.browse('0', 0, 0)), []);
  assert.deepEqual(titles(await none.provider.browse(encodeContainerId('catalogue', 'album'), 0, 0)), []);
});

test('dlna catalogue: discover lists shelves, and a shelf that is a folder opens that folder', async () => {
  const album = { id: 's9', name: 'New', type: 1, kind: 'album' as const, audiopath: 'x:s9' };
  const { provider, asked } = house({
    shelves: [
      { id: 'new', name: 'New Releases', services: ['spotify'], rows: [{ versions: [{ service: 'spotify', item: album }] }] },
      { id: 'pop', name: 'Popular', services: ['spotify'], rows: [], folder: { service: 'spotify', item: { ...album, id: 'popular', name: 'Popular', kind: 'folder' } } },
    ] as unknown as DiscoverShelf[],
  });
  const discover = await provider.browse(encodeContainerId('catalogue', 'discover'), 0, 0);
  assert.deepEqual(titles(discover), ['New Releases', 'Popular']);
  assert.deepEqual(asked[0], ['library', 'spotify']);
  assert.deepEqual(decodeObjectId(discover.objects[1]!.id), { kind: 'container', service: 'spotify', folderId: 'popular' });
  assert.deepEqual(titles(await provider.browse(discover.objects[0]!.id, 0, 0)), ['New']);
  assert.equal((await provider.browseMetadata(discover.objects[0]!.id))?.title, 'New Releases');
});
