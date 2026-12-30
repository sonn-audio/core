import assert from 'node:assert/strict';
import { test } from './testHarness';
import { BrowseService } from '../src/adapters/http/api/browseService';
import type { ContentManager } from '../src/adapters/content/contentManager';
import {
  buildBrowsableServices,
  parseProviderAllowlist,
} from '../src/adapters/content/browsableServices';
import { describeByFirstRow } from '../src/adapters/content/folderIdentity';
import { toApiBrowseItem } from '../src/adapters/http/api/browseProjection';
import { encodeContainerRef } from '../src/domain/media/browseRef';
import type { ConfigPort } from '../src/ports/ConfigPort';

// A browse id is opaque and promised to round-trip, which makes `container.id` a contract and not
// a convenience: whatever a caller browsed with is what it must get back, labelled the way it
// asked. The content layer's own idea of what a folder is cannot be allowed to rewrite it — for
// several providers an artist folder resolves to `album`, and a client that re-used the answer
// (the player does, for `/items/{id}/about`) then held an artist page addressed as an album.

const config = ({
  getConfig: () => ({
    content: {
      streamingServices: [{ id: 'am1', provider: 'applemusic', enabled: true, label: 'Apple Music' }],
      radio: { radioParadise: { enabled: false } },
    },
  }),
}) as unknown as ConfigPort;

/**
 * A content layer that behaves the way Apple Music's does: a folder that names its kind rather
 * than itself, and a `resolveFolder` that describes an artist as an album named after the first
 * child it could see.
 */
const contentManager = {
  getServiceFolder: async () => ({
    id: 'applemusic:library-artist:1',
    name: 'Artist',
    service: 'applemusic',
    start: 0,
    totalitems: 1,
    items: [],
  }),
  resolveFolder: async () => ({
    id: 'applemusic:library-artist:1',
    name: 'Live at River Plate',
    kind: 'album',
    tag: 'album',
  }),
  // The catalogue comes off the content layer now, so the double answers it with the real
  // builder bound to itself — which is what keeps this test exercising the Apple Music branch.
  listBrowsableServices: (providers?: string[] | null) =>
    buildBrowsableServices(config, contentManager, parseProviderAllowlist(providers)),
} as unknown as ContentManager;

test('browse answers with the id it was asked with, and the kind that id carries', async () => {
  const id = encodeContainerRef({
    kind: 'artist',
    service: 'applemusic',
    folderId: 'applemusic:library-artist:1',
  });
  const result = await new BrowseService(contentManager).browse(id, 0, 50);

  assert.ok(result);
  assert.equal(result.container?.id, id, 'the container is the thing that was asked for');
  assert.equal(result.container?.kind, 'artist');
  // The name is still worth taking from the description — that is the one thing the listing
  // could not tell us, and the reason to ask at all.
  assert.equal(result.container?.name, 'Live at River Plate');
});

// A playlist is not one of the records in it. Its first track belongs to an album of its own, and
// a container described from that track opened a list under the name, the sleeve and the artist
// of a remix single.

test('a playlist is not named after the album of its first track', () => {
  const first = {
    id: 'applemusic:library-track:i.1',
    name: 'If U Seek Amy',
    album: 'If U Seek Amy Remixes',
    artist: 'Britney Spears',
    coverurl: 'http://covers/remixes.jpg',
  };
  assert.equal(describeByFirstRow('applemusic:library-playlist:p.1', first), null);
  assert.equal(describeByFirstRow('spotify:acct:playlist:37i9', first), null);
  // An album is: that is the one thing a track does say about where it stands.
  assert.deepEqual(describeByFirstRow('applemusic:library-album:l.1', first), {
    id: 'applemusic:library-album:l.1',
    name: 'If U Seek Amy Remixes',
    type: 7,
    kind: 'album',
    artist: 'Britney Spears',
    coverurl: 'http://covers/remixes.jpg',
  });
  assert.equal(describeByFirstRow('applemusic:library-album:l.1', undefined), null);
});

test('an album names its own artist where its first track states one', () => {
  const angel = {
    id: 'library:track:1',
    name: 'Angel',
    album: 'Mezzanine',
    artist: 'Massive Attack, Horace Andy',
    place: { albumArtist: 'Massive Attack' },
  };
  assert.equal(describeByFirstRow('library:album:9', angel)?.artist, 'Massive Attack');
  assert.equal(describeByFirstRow('library:album:9', { ...angel, place: undefined })?.artist, 'Massive Attack, Horace Andy');
});

test('a container that stands in the collection is described as it is listed there', async () => {
  const folderId = 'applemusic:library-playlist:p.1';
  const id = encodeContainerRef({ kind: 'playlist', service: 'applemusic', folderId });
  const asked: string[] = [];
  // Apple Music calls every folder by its kind, which is what makes the service ask at all.
  const named = {
    ...contentManager,
    getServiceFolder: async (_service: string, _user: string, folder: string) => ({
      id: folder,
      name: folder.includes('playlist') ? 'Playlist' : 'Artist',
      service: 'applemusic',
      start: 0,
      totalitems: 0,
      items: [],
    }),
    listBrowsableServices: (providers?: string[] | null) =>
      buildBrowsableServices(config, named, parseProviderAllowlist(providers)),
  } as unknown as ContentManager;
  const service = new BrowseService(named, async (key, folder) => {
    asked.push(`${key} ${folder}`);
    return folder === folderId
      ? toApiBrowseItem({ id: folder, name: 'Beosound Blauw', kind: 'playlist', coverurl: 'http://covers/collage.jpg' }, key)
      : null;
  });

  const result = await service.browse(id, 0, 50);
  assert.deepEqual(asked, [`applemusic ${folderId}`]);
  assert.equal(result?.container?.id, id);
  assert.equal(result?.container?.name, 'Beosound Blauw');
  assert.equal(result?.container?.coverUrl, 'http://covers/collage.jpg');
  assert.equal(result?.container?.artist, undefined);

  // What the collection does not hold is still described by the content layer.
  const other = encodeContainerRef({ kind: 'artist', service: 'applemusic', folderId: 'applemusic:library-artist:1' });
  assert.equal((await service.browse(other, 0, 50))?.container?.name, 'Live at River Plate');
  // And a collection that cannot answer does not take the page down with it.
  const broken = new BrowseService(named, async () => { throw new Error('unreadable'); });
  assert.equal((await broken.browse(other, 0, 50))?.container?.name, 'Live at River Plate');
});

test('a record that was heard is the album with its number at apple music', () => {
  const id = new BrowseService(contentManager).appleAlbumId('1584918202/2');
  assert.equal(id, encodeContainerRef({ kind: 'album', service: 'applemusic', folderId: 'applemusic:album:b64_MTU4NDkxODIwMg==' }));

  const without = { listBrowsableServices: () => [] } as unknown as ContentManager;
  assert.equal(new BrowseService(without).appleAlbumId('1584918202/2'), null);
});
