import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { test } from './testHarness';
import { LocalLibraryStore } from '../src/adapters/content/providers/localLibraryStore';
import { QueueController } from '../src/application/zones/QueueController';
import type { ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

// A playlist made here took files of the library and refused everything else, so in a house that
// plays from Apple Music or Spotify it could hold nothing. It holds any track now: the path it
// plays from, what it is called, where its picture is and whose account plays it.

async function tempDb(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-core-playlist-any-'));
  return path.join(dir, 'library.db');
}

test('a playlist keeps a streaming track with its picture and account, through a move', async () => {
  const store = new LocalLibraryStore({ dbPath: await tempDb() });
  await store.init();
  const list = store.createPlaylist('Sunday');
  assert.equal(list.cover_url, null);

  store.appendPlaylistItems(list.id, [
    { audiopath: 'library:local:track:a1', title: 'A file', cover: 'cover.jpg', relPath: 'local/A/B/01.mp3' },
    {
      audiopath: 'applemusic:track:42',
      title: 'Majesty',
      artist: 'Madrugada',
      album: 'Industrial Silence',
      duration: 321,
      coverUrl: 'https://img.example/majesty.jpg',
      user: 'applemusic',
    },
  ]);
  assert.equal(store.movePlaylistItem(list.id, 1, 0), true);

  const { items } = store.getPlaylistItems(list.id, 0, 10);
  assert.deepEqual(
    items.map((item) => [item.position, item.audiopath, item.cover_url, item.user, item.cover]),
    [
      [0, 'applemusic:track:42', 'https://img.example/majesty.jpg', 'applemusic', null],
      [1, 'library:local:track:a1', null, null, 'cover.jpg'],
    ],
  );
  // A list of streaming tracks alone still has a picture: its first track's.
  const streamed = store.createPlaylist('Evening');
  store.appendPlaylistItems(streamed.id, [{ audiopath: 'spotify@me:track:9', title: 'x', coverUrl: 'https://img.example/x.jpg' }]);
  assert.equal(store.getPlaylist(streamed.id)?.cover_url, 'https://img.example/x.jpg');
  assert.equal(store.listPlaylists(0, 10).items.find((row) => row.id === streamed.id)?.cover_url, 'https://img.example/x.jpg');
});

test('a database from before a playlist could hold one gets the columns, and keeps its rows', async () => {
  const dbPath = await tempDb();
  const first = new LocalLibraryStore({ dbPath });
  await first.init();
  const list = first.createPlaylist('Old');
  first.appendPlaylistItems(list.id, [{ audiopath: 'library:local:track:a1', title: 'A file' }]);

  // As it was: the two columns taken away again.
  const raw = new Database(dbPath);
  raw.exec('ALTER TABLE local_playlist_items DROP COLUMN cover_url; ALTER TABLE local_playlist_items DROP COLUMN user;');
  raw.close();

  const again = new LocalLibraryStore({ dbPath });
  await again.init();
  assert.equal(again.getPlaylistItems(list.id, 0, 10).items[0]?.title, 'A file');
  again.appendPlaylistItems(list.id, [{ audiopath: 'applemusic:track:1', title: 'New', coverUrl: 'https://img.example/n.jpg' }]);
  assert.equal(again.getPlaylistItems(list.id, 0, 10).items[1]?.cover_url, 'https://img.example/n.jpg');
});

function controller(options: { folder?: ContentFolderItem[]; track?: ContentFolderItem | null } = {}) {
  const folder: ContentFolder = { id: 'library:playlist:1', name: 'Sunday', start: 0, totalitems: 0, items: options.folder ?? [] };
  const deps = {
    log: { debug: () => {}, warn: () => {}, info: () => {}, spam: () => {} },
    contentPort: {
      getDefaultSpotifyAccountId: () => 'me',
      getBridgeRegistry: () => ({ byServiceSlug: new Map(), byBridgeId: new Map(), accountCountByService: new Map() }),
      listBrowsableServices: () => [],
      getServiceTrack: async () => options.track ?? null,
      getMediaFolder: async () => folder,
      resolveMetadata: async () => null,
      getServiceFolder: async () => null,
    },
    resolveBridgeProvider: (audiopath: string) => (audiopath.startsWith('applemusic') ? 'applemusic' : null),
    isMusicAssistantAudiopath: () => false,
    isAppleMusicAudiopath: (audiopath: string) => audiopath.startsWith('applemusic'),
    getMusicAssistantUserId: () => 'ma',
  };
  return new QueueController({} as any, deps as any);
}

test('a list of files and streaming tracks is queued in its order, each as its own service queues it', async () => {
  const qc = controller({
    folder: [
      { id: 'library:local:track:a1', name: 'A file', audiopath: 'library:local:track:a1', artist: 'A' },
      { id: 'applemusic:track:42', name: 'Majesty', audiopath: 'applemusic:track:42', artist: 'Madrugada', owner_id: 'applemusic', coverurl: 'https://img.example/m.jpg' },
      { id: 'spotify@me:track:9', name: 'Vocal', audiopath: 'spotify@me:track:9', artist: 'Madrugada', owner_id: 'me' },
    ],
  });
  const queue = await qc.buildQueueForUri('library:playlist:1', 'Room');
  assert.deepEqual(
    queue.map((item) => [item.title, item.audiotype, item.user]),
    [
      ['A file', 0, 'nouser'],
      ['Majesty', 5, 'applemusic'],
      ['Vocal', 5, 'me'],
    ],
  );
  assert.equal(queue[1]?.coverurl, 'https://img.example/m.jpg');
  assert.equal(new Set(queue.map((item) => item.unique_id)).size, 3);
});

test('what is kept of an id is its tracks: one for a track, none for a station or a nameless row', async () => {
  const track = { id: 'applemusic:track:42', name: 'Majesty', audiopath: 'applemusic:track:42', artist: 'Madrugada', duration: 321 };
  const kept = await controller({ track }).tracksFor('applemusic:track:42');
  assert.deepEqual(kept.map((item) => [item.audiopath, item.title, item.duration]), [['applemusic:track:42', 'Majesty', 321]]);

  assert.deepEqual(await controller({ track: { ...track, name: '' } }).tracksFor('applemusic:track:42'), []);
  assert.deepEqual(await controller().tracksFor('tunein:station:s1234'), []);
  assert.deepEqual(await controller().tracksFor(''), []);
});
