import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { makeNotifierFake } from './fakes/notifierPort';
import { catalogPlace } from '../src/adapters/content/providers/catalogPlace';
import {
  encodeId,
  mapLibraryTrack,
  mapTrack,
} from '../src/adapters/content/providers/applemusic/appleMusicParsers';
import { DeezerProvider } from '../src/adapters/content/providers/deezer/deezerProvider';
import { TidalProvider } from '../src/adapters/content/providers/tidal/tidalProvider';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';
import { LocalLibraryProvider } from '../src/adapters/content/providers/localLibraryProvider';
import { LocalLibraryStore } from '../src/adapters/content/providers/localLibraryStore';
import { forLoxoneFolder, forLoxoneServiceFolder } from '../src/adapters/loxone/commands/utils/loxoneItems';
import type { ConfigPort } from '../src/ports/ConfigPort';

// Where a track sits: its album, its artist and its number. The ids have to be the ones the
// service lists that album and artist under, or following one opens nothing.

test('catalog place: only what was stated, and nothing when nothing was', () => {
  assert.deepEqual(catalogPlace({ track: 0, disc: null, albumId: '' }), {});
  assert.deepEqual(catalogPlace({ track: 3, albumId: 'a' }), { place: { track: 3, albumId: 'a' } });
});

test('catalog place: apple music reads the album from the address of a song', () => {
  const attributes = {
    name: 'Song',
    url: 'https://music.apple.com/nl/album/some-name/1440857781?i=1440857999',
    trackNumber: 4,
    discNumber: 1,
  };
  const albumId = `applemusic:album:${encodeId('1440857781')}`;
  assert.deepEqual(mapTrack('applemusic', { id: '1440857999', attributes }).place, {
    albumId,
    track: 4,
    disc: 1,
  });
  const related = mapTrack('applemusic', {
    id: '1',
    attributes,
    relationships: { albums: { data: [{ id: '77' }] }, artists: { data: [{ id: '88' }] } },
  });
  assert.equal(related.place?.albumId, `applemusic:album:${encodeId('77')}`);
  assert.equal(related.place?.artistId, `applemusic:artist:${encodeId('88')}`);
  // A library song: its own relations are library ids, its catalogue twin has the address.
  const owned = mapLibraryTrack('applemusic', {
    id: 'i.abc',
    attributes: { name: 'Song', trackNumber: 4 },
    relationships: { albums: { data: [{ id: 'l.xyz' }] }, catalog: { data: [{ attributes }] } },
  });
  assert.equal(owned.place?.albumId, albumId);
  const uploaded = mapLibraryTrack('applemusic', { id: 'i.d', attributes: { name: 'Own', trackNumber: 2 } });
  assert.deepEqual(uploaded.place, { track: 2 });
});

test('catalog place: spotify, tidal and deezer give the ids they list albums under', () => {
  const spotify = new SpotifyAccountProvider({
    providerId: 'spotify@A',
    account: { id: 'A', spotifyId: 'a', user: 'A', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  }) as any;
  const web = spotify.mapTrack({
    id: 't', artists: [{ id: 'ar', name: 'X' }], album: { id: 'al' }, track_number: 5, disc_number: 2,
  });
  assert.deepEqual(web.place, {
    albumId: spotify.mapAlbum({ id: 'al' }).id,
    artistId: spotify.mapArtist({ id: 'ar' }).id,
    track: 5,
    disc: 2,
  });
  const entry = spotify.mapMediaEntry({
    uri: 'spotify:track:t', kind: 'track', name: 'T',
    albumUri: 'spotify:album:al', artistUri: 'spotify:artist:ar', trackNumber: 5, discNumber: 2,
  });
  assert.deepEqual(entry.place, web.place);

  const bare = (type: { prototype: unknown }): any =>
    Object.assign(Object.create(type.prototype as object), { audiopathPrefix: 'svc' });
  const tidal = bare(TidalProvider);
  assert.deepEqual(
    tidal.mapTrack({ id: 1, album: { id: 2 }, artists: [{ id: 3 }], trackNumber: 4, volumeNumber: 1 }).place,
    { albumId: tidal.mapAlbum({ id: 2 }).id, artistId: tidal.mapArtist({ id: 3 }).id, track: 4, disc: 1 },
  );
  const deezer = bare(DeezerProvider);
  assert.deepEqual(
    deezer.mapTrack({ id: 1, album: { id: 2 }, artist: { id: 3 }, track_position: 4, disk_number: 1 }).place,
    { albumId: deezer.mapAlbum({ id: 2 }).id, artistId: deezer.mapArtist({ id: 3 }).id, track: 4, disc: 1 },
  );
});

test('catalog place: a local track leads to the album it is listed on', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-catalog-place-'));
  const store = new LocalLibraryStore({ dbPath: path.join(dir, 'library.db') });
  try {
    await store.init();
    // On a compilation the album is filed under another artist than the track.
    store.insertTrack({
      storageId: 'local',
      relPath: 'local/Sampler/03 - Song.mp3',
      title: 'Song',
      album: 'Sampler',
      artist: 'Queen',
      albumArtist: 'Various Artists',
      audiopath: 'library:local:track:1',
      cover: undefined,
      mtime: undefined,
      size: undefined,
      duration: 200,
      trackNo: 3,
      discNo: 0,
    });
    const provider = new LocalLibraryProvider(makeNotifierFake(), {
      getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }),
    } as unknown as ConfigPort);
    (provider as any).store = store;

    const [track] = (await provider.getMediaFolder('library-local-tracks', 0, 10))?.items ?? [];
    const [album] = (await provider.getMediaFolder('library-local-albums', 0, 10))?.items ?? [];
    const [artist] = (await provider.getMediaFolder('library-local-artists', 0, 10))?.items ?? [];
    assert.deepEqual(track?.place, { albumId: album?.id, artistId: artist?.id, track: 3 });
    assert.equal(album?.place?.albumArtist, 'Various Artists');
    const inside = await provider.getMediaFolder(track!.place!.albumId!, 0, 10);
    assert.deepEqual(inside?.items.map((item) => item.name), ['Song']);
    assert.deepEqual(provider.resolveItem('library:local:track:1')?.place, track?.place);
  } finally {
    store.reset();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('catalog place: the loxone app is not sent a field it does not know', () => {
  const folder = {
    items: [{ id: 't', name: 'T', kind: 'track' as const, audiopath: 't', place: { track: 1 } }],
  };
  for (const shaped of [forLoxoneFolder(folder), forLoxoneServiceFolder(folder)]) {
    assert.ok(!('place' in shaped.items[0]!));
  }
});
