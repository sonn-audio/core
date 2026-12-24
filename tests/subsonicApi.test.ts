import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { SubsonicApi } from '../src/adapters/subsonic/subsonicApi';
import { encodeSongId, musicFolderId } from '../src/adapters/subsonic/subsonicIds';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { ContentManager } from '../src/adapters/content/contentManager';
import {
  buildBrowsableServices,
  parseProviderAllowlist,
} from '../src/adapters/content/browsableServices';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';
import type { ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

const USERNAME = 'rudy';
const PASSWORD = 's3cret';
const BRIDGE_ID = 'bridge-applemusic-p0gngd';
/**
 * What Subsonic calls this account. The bridge id above is its Loxone name and
 * stays inside that adapter; every other consumer uses the service-native one.
 */
const SERVICE_KEY = 'applemusic';

type BrowseCall = { service: string; user: string; folderId: string; offset: number; limit: number };

function folderItem(over: Partial<ContentFolderItem> & { id: string; name: string }): ContentFolderItem {
  return { type: 1, ...over };
}

function trackItem(id: string, name: string, audiopath: string): ContentFolderItem {
  return { id, name, type: 2, audiopath, artist: 'A', album: 'B', duration: 200 };
}

function folder(id: string, name: string, items: ContentFolderItem[], total?: number): ContentFolder {
  return { id, name, items, totalitems: total ?? items.length, start: 0 };
}

/**
 * A content layer with one local library and one Apple Music bridge, so the
 * tests exercise the bridge path — the reason this API exists alongside DLNA.
 */
function makeHarness(
  options: {
    directoryLimit?: number;
    bigFolderSize?: number;
    /** Answers the Apple Music root, when a test wants it to fail. */
    serviceRoot?: () => ContentFolder | null;
    /** Adds a NAS share beside the server's own disk, with one artist and one album. */
    nas?: boolean;
    providers?: string[];
    /** The songs each service finds, best first; it hands out as many as it is asked for. */
    hits?: { local: string[]; service: string[] };
  } = {},
) {
  const browseCalls: BrowseCall[] = [];
  const searchCalls: Array<{ source: string; query: string }> = [];

  const configPort = {
    getConfig: () => ({
      // Standalone with a local account: keeps these tests about the API surface
      // rather than about which credential source admitted the caller.
      system: {
        audioserver: { mode: 'standalone', paired: false, ip: '192.168.1.209' },
        users: [{ username: USERNAME, password: PASSWORD, admin: true }],
      },
      content: {
        subsonic: {
          enabled: true,
          ...(options.providers ? { providers: options.providers } : {}),
          ...(options.directoryLimit ? { directoryLimit: options.directoryLimit } : {}),
        },
        streamingServices: [
          { id: BRIDGE_ID, provider: 'applemusic', label: 'Apple Music', enabled: true },
          { id: 'bridge-off', provider: 'tidal', label: 'Tidal', enabled: false },
        ],
      },
    }),
  } as unknown as ConfigPort;

  const bigSize = options.bigFolderSize ?? 0;

  const contentManager = {
    getMediaFolder: async (folderId: string, offset: number, limit: number) => {
      browseCalls.push({ service: 'library', user: 'local', folderId, offset, limit });
      if (folderId === 'root') {
        return folder('root', 'Local Media', [
          folderItem({ id: 'library-local', name: 'Local Media' }),
          folderItem({ id: 'sd-alerts', name: 'alerts' }),
          ...(options.nas ? [folderItem({ id: 'library-nas-7', name: 'NAS' })] : []),
        ]);
      }
      if (folderId === 'library-nas-7') {
        return folder('library-nas-7', 'NAS', [
          folderItem({ id: 'library-nas-7-albums', name: 'Albums' }),
          folderItem({ id: 'library-nas-7-artists', name: 'Artists' }),
          folderItem({ id: 'library-nas-7-tracks', name: 'Tracks' }),
        ]);
      }
      if (folderId === 'library-nas-7-artists') {
        return folder(folderId, 'NAS Artists', [
          folderItem({ id: 'library:artist:y', name: 'Autechre', items: 1 }),
        ]);
      }
      if (folderId === 'library-nas-7-albums') {
        return folder(folderId, 'NAS Albums', [folderItem({ id: 'nas-album', name: 'Amber' })]);
      }
      if (folderId === 'library-local-tracks') {
        const tracks = ['One', 'Two', 'Three'].map((name) => trackItem(name, name, `library://${name}.flac`));
        return folder(folderId, 'Tracks', tracks.slice(offset, offset + limit), tracks.length);
      }
      if (folderId === 'nas-album' || folderId === 'library-nas-7-tracks') {
        return folder(folderId, 'Amber', [trackItem('n1', 'Foil', 'library://nas/7/foil.flac')]);
      }
      if (folderId === 'library-local-albums' && options.nas) {
        const albums = Array.from({ length: 12 }, (_, i) =>
          folderItem({ id: `local-album-${i}`, name: `Local ${i}` }),
        );
        return folder(folderId, 'Albums', albums.slice(offset, offset + limit), albums.length);
      }
      if (folderId.startsWith('local-album-')) {
        return folder(folderId, 'Local', [
          trackItem(folderId, folderId, `library://${folderId}.flac`),
        ]);
      }
      if (folderId === 'library-local') {
        return folder('library-local', 'Local Media', [
          folderItem({ id: 'library-local-albums', name: 'Albums' }),
          folderItem({ id: 'library-local-artists', name: 'Artists' }),
          folderItem({ id: 'library-local-tracks', name: 'Tracks' }),
        ]);
      }
      if (folderId === 'library-local-artists') {
        return folder('library-local-artists', 'Artists', [
          folderItem({ id: 'library:artist:x', name: 'Aphex Twin', items: 3 }),
        ]);
      }
      return folder(folderId, 'Empty', []);
    },
    getServiceFolder: async (
      service: string,
      user: string,
      folderId: string,
      offset: number,
      limit: number,
    ) => {
      browseCalls.push({ service, user, folderId, offset, limit });
      if (service === 'radioparadise') {
        return folder('start', 'Radio', []);
      }
      if (folderId === 'root' && options.serviceRoot) {
        return options.serviceRoot();
      }
      if (folderId === 'root') {
        return folder('root', 'Apple Music', [
          folderItem({ id: 'albums', name: 'Albums' }),
          folderItem({ id: 'artists', name: 'Artists' }),
          folderItem({ id: 'playlists', name: 'Playlists' }),
        ]);
      }
      if (folderId === 'big' && bigSize > 0) {
        // A provider container far larger than one page, to exercise the walk.
        const page: ContentFolderItem[] = [];
        for (let i = offset; i < Math.min(offset + limit, bigSize); i += 1) {
          page.push(trackItem(`t${i}`, `Track ${i}`, `applemusic:track:${i}`));
        }
        return { id: 'big', name: 'Big', items: page, totalitems: bigSize, start: offset };
      }
      if (folderId === 'albums') {
        return folder('albums', 'Albums', [folderItem({ id: 'album-1', name: 'Kid A', items: 2 })]);
      }
      if (folderId === 'album-1') {
        return folder('album-1', 'Kid A', [
          trackItem('s1', 'Everything', 'applemusic:track:1'),
          trackItem('s2', 'The National Anthem', 'applemusic:track:2'),
        ]);
      }
      return folder(folderId, 'Empty', []);
    },
    // The content layer names its buckets in the PLURAL — the local library
    // returns tracks/albums/artists/playlists/folders and every bridge provider
    // does the same. Mirrored here so the mapping is tested against the real
    // contract rather than a convenient one.
    globalSearch: async (source: string, query: string) => {
      searchCalls.push({ source, query });
      if (options.hits) {
        const names = source.startsWith('local') ? options.hits.local : options.hits.service;
        const limit = Number(/track#(\d+)/.exec(source)?.[1]);
        const tracks = names
          .slice(0, limit)
          .map((name) => trackItem(name, name, `applemusic:track:${name}`));
        return { result: { tracks }, user: 'u', providerId: 'x' };
      }
      if (source.startsWith('local')) {
        return {
          result: {
            tracks: [trackItem('l1', 'Local Hit', 'library://a.mp3')],
            albums: [folderItem({ id: 'al1', name: 'Local Album' })],
            artists: [folderItem({ id: 'lar1', name: 'Local Artist' })],
            playlists: [],
            folders: [],
          },
          user: 'local',
          providerId: 'local',
        };
      }
      return {
        result: {
          artists: [folderItem({ id: 'ar1', name: 'Radiohead' })],
          tracks: [
            {
              ...trackItem('s9', 'Idioteque', 'applemusic:track:9'),
              place: { albumId: 'album-1', artistId: 'artist-1', track: 7, disc: 2 },
            },
          ],
          // Spotify counts its hits next to the lists; read as a list it failed every search.
          _totals: { tracks: 1, artists: 1 },
        },
        user: 'u',
        providerId: 'applemusic',
      };
    },
    resolveMetadata: async () => null,
    getScanStatus: () => 0,
    rescanLibrary: async () => {},
    // The catalogue now comes off the content layer rather than being assembled by each
    // consumer, so the double answers it the way the real one does: with the real builder,
    // bound to this double.
    listBrowsableServices: (providers?: string[] | null) =>
      buildBrowsableServices(configPort, contentManager, parseProviderAllowlist(providers)),
  } as unknown as ContentManager;

  /** What playback was asked for; the stream itself is left unplayable. */
  const resolved: string[] = [];
  const transcodedAt: string[] = [];
  const content = {
    providerForAudiopath: (path: string) => (path.startsWith('applemusic') ? 'applemusic' : null),
    resolveMetadata: async () => null,
    resolvePlaybackSource: async ({ audiopath }: { audiopath: string }) => {
      resolved.push(audiopath);
      return { playbackSource: null };
    },
  } as unknown as ContentPort;
  const engine = {
    createLocalSession: (
      _key: unknown,
      source: { url?: string },
      _profile: unknown,
      settings: { mp3Bitrate: string },
    ) => {
      transcodedAt.push(settings.mp3Bitrate);
      resolved.push(source.url ?? 'file');
      throw new Error('no engine in this test');
    },
  } as unknown as EnginePort;
  const api = new SubsonicApi(configPort, contentManager, content, engine);
  return { api, browseCalls, searchCalls, resolved, transcodedAt };
}

function makeReq(url: string): IncomingMessage {
  return { url, method: 'GET', headers: {}, on: () => undefined } as unknown as IncomingMessage;
}

function makeRes(): { res: ServerResponse; json(): any; status(): number } {
  const chunks: Buffer[] = [];
  let status = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    once: () => undefined,
    writeHead(code: number) {
      status = code;
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    end(chunk?: Buffer) {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      (this as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;
  return {
    res,
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8'))['subsonic-response'],
    status: () => status,
  };
}

const auth = `u=${USERNAME}&p=${PASSWORD}&v=1.16.1&c=test&f=json`;

async function call(api: SubsonicApi, method: string, query = ''): Promise<any> {
  const url = `/rest/${method}.view?${auth}${query ? `&${query}` : ''}`;
  const cap = makeRes();
  await api.handle(makeReq(url), cap.res, `/rest/${method}.view`);
  return cap.json();
}

test('subsonic api: ping succeeds with plaintext credentials', async () => {
  const { api } = makeHarness();
  const body = await call(api, 'ping');
  assert.equal(body.status, 'ok');
});

test('subsonic api: salted token auth is accepted', async () => {
  const { api } = makeHarness();
  const salt = 'abc123';
  const token = createHash('md5').update(`${PASSWORD}${salt}`).digest('hex');
  const cap = makeRes();
  const url = `/rest/ping.view?u=${USERNAME}&t=${token}&s=${salt}&f=json`;
  await api.handle(makeReq(url), cap.res, '/rest/ping.view');
  assert.equal(cap.json().status, 'ok');
});

test('subsonic api: hex-encoded password auth is accepted', async () => {
  const { api } = makeHarness();
  const hex = Buffer.from(PASSWORD, 'utf8').toString('hex');
  const cap = makeRes();
  const url = `/rest/ping.view?u=${USERNAME}&p=enc:${hex}&f=json`;
  await api.handle(makeReq(url), cap.res, '/rest/ping.view');
  assert.equal(cap.json().status, 'ok');
});

test('subsonic api: wrong password is rejected with code 40', async () => {
  const { api } = makeHarness();
  const cap = makeRes();
  await api.handle(
    makeReq(`/rest/ping.view?u=${USERNAME}&p=nope&f=json`),
    cap.res,
    '/rest/ping.view',
  );
  const body = cap.json();
  assert.equal(body.status, 'failed');
  assert.equal(body.error.code, 40);
});

test('subsonic api: a wrong username of a different length is still rejected', async () => {
  // The comparison is length-guarded before timingSafeEqual; make sure the guard
  // rejects rather than throwing.
  const { api } = makeHarness();
  const cap = makeRes();
  await api.handle(
    makeReq(`/rest/ping.view?u=someoneelse&p=${PASSWORD}&f=json`),
    cap.res,
    '/rest/ping.view',
  );
  assert.equal(cap.json().error.code, 40);
});

test('subsonic api: an unknown method faults instead of hanging', async () => {
  const { api } = makeHarness();
  const body = await call(api, 'getNoSuchThing');
  assert.equal(body.status, 'failed');
  assert.equal(body.error.code, 70);
});

test('subsonic api: getMusicFolders lists library, radio and enabled bridges only', async () => {
  const { api } = makeHarness();
  const folders = (await call(api, 'getMusicFolders')).musicFolders.musicFolder;
  const names = folders.map((f: any) => f.name);
  assert.deepEqual(names, ['Library', 'Radio', 'Apple Music']);
  // The disabled Tidal bridge must not appear.
  assert.ok(!names.includes('Tidal'));
  // Ids are the stable hash, not an array index.
  assert.equal(folders[2].id, musicFolderId(SERVICE_KEY));
});

test('subsonic api: getIndexes buckets top-level entries alphabetically', async () => {
  const { api } = makeHarness();
  const body = await call(api, 'getIndexes', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const index = body.indexes.index;
  assert.deepEqual(
    index.map((entry: any) => entry.name),
    ['A', 'P'],
  );
  assert.deepEqual(
    index[0].artist.map((a: any) => a.name),
    ['Albums', 'Artists'],
  );
});

test('subsonic api: getMusicDirectory walks a bridge folder and maps tracks to songs', async () => {
  const { api, browseCalls } = makeHarness();
  const indexes = await call(api, 'getIndexes', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const albumsDir = indexes.indexes.index[0].artist[0];

  const body = await call(api, 'getMusicDirectory', `id=${encodeURIComponent(albumsDir.id)}`);
  assert.equal(body.directory.name, 'Albums');
  const child = body.directory.child;
  assert.equal(child.length, 1);
  assert.equal(child[0].title, 'Kid A');
  assert.equal(child[0].isDir, true);

  // Both arguments are the service-native identity; the content layer resolves the
  // account from it, so no Loxone bridge id reaches this path.
  const bridgeCalls = browseCalls.filter((c) => c.service === SERVICE_KEY);
  assert.ok(bridgeCalls.length > 0);
  assert.ok(bridgeCalls.every((c) => c.user === SERVICE_KEY));
});

test('subsonic api: getAlbum returns the album songs with playable ids', async () => {
  const { api } = makeHarness();
  const indexes = await call(api, 'getIndexes', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const albumsDir = indexes.indexes.index[0].artist[0];
  const dir = await call(api, 'getMusicDirectory', `id=${encodeURIComponent(albumsDir.id)}`);
  const albumId = dir.directory.child[0].id;

  const body = await call(api, 'getAlbum', `id=${encodeURIComponent(albumId)}`);
  assert.equal(body.album.songCount, 2);
  assert.equal(body.album.duration, 400);
  assert.deepEqual(
    body.album.song.map((s: any) => s.title),
    ['Everything', 'The National Anthem'],
  );
  // Provider tracks are transcoded, so they advertise MP3 rather than a guess.
  assert.equal(body.album.song[0].suffix, 'mp3');
  assert.equal(body.album.song[0].isDir, false);
});

test('subsonic api: getArtists builds the ID3 view from each service collection', async () => {
  const { api } = makeHarness();
  const body = await call(api, 'getArtists');
  const names = body.artists.index.flatMap((entry: any) => entry.artist.map((a: any) => a.name));
  // Library contributes from library-local-artists, the bridge from its Artists folder.
  assert.ok(names.includes('Aphex Twin'), `expected library artist in ${JSON.stringify(names)}`);
});

test('subsonic api: a service that fails once shows its albums as soon as it is back', async () => {
  const answers: Array<() => ContentFolder | null> = [
    () => {
      throw new Error('timeout');
    },
    () => null,
    () => folder('root', 'Apple Music', []),
  ];
  const back = folder('root', 'Apple Music', [folderItem({ id: 'albums', name: 'Albums' })]);
  const { api, browseCalls } = makeHarness({
    serviceRoot: () => (answers.shift() ?? (() => back))(),
  });
  const query = `musicFolderId=${musicFolderId(SERVICE_KEY)}`;

  for (let i = 0; i < 3; i += 1) {
    const failed = await call(api, 'getAlbumList2', query);
    assert.deepEqual(failed.albumList2.album, []);
  }
  for (let i = 0; i < 3; i += 1) {
    const body = await call(api, 'getAlbumList2', query);
    assert.deepEqual(body.albumList2.album.map((a: any) => a.name), ['Kid A']);
  }
  const probes = browseCalls.filter((c) => c.service === SERVICE_KEY && c.folderId === 'root');
  assert.equal(probes.length, 4, 'a real answer is still remembered');
});

test('subsonic api: music on a NAS is in the artists, albums and random songs', async () => {
  const { api } = makeHarness({ nas: true });
  const query = `musicFolderId=${musicFolderId('library')}`;

  const artists = await call(api, 'getArtists', query);
  assert.deepEqual(
    artists.artists.index.flatMap((entry: any) => entry.artist).map((a: any) => a.name),
    ['Aphex Twin', 'Autechre'],
  );

  // The pages run on from one storage into the next.
  const first = await call(api, 'getAlbumList2', `${query}&size=10`);
  const second = await call(api, 'getAlbumList2', `${query}&size=10&offset=10`);
  const names = [...first.albumList2.album, ...second.albumList2.album].map((a: any) => a.name);
  assert.equal(names.length, 13);
  assert.equal(new Set(names).size, 13);
  assert.equal(names.at(-1), 'Amber');

  // More than there is, so nothing is left to chance: the local disk must not crowd it out.
  const random = await call(api, 'getRandomSongs', `${query}&size=20`);
  assert.ok(random.randomSongs.song.some((s: any) => s.title === 'Foil'));
});

test('subsonic api: a song of a service that is switched off cannot be played', async () => {
  const id = encodeSongId('applemusic:track:1');
  const off = makeHarness({ providers: ['library'] });
  for (const method of ['stream', 'download', 'getSong', 'getCoverArt']) {
    const body = await call(off.api, method, `id=${id}`);
    assert.equal(body.status, 'failed', method);
    assert.equal(body.error.code, 70, method);
  }
  assert.deepEqual(off.resolved, []);

  const on = makeHarness({ providers: ['applemusic'] });
  assert.equal((await call(on.api, 'getSong', `id=${id}`)).status, 'ok');
  await call(on.api, 'stream', `id=${id}`);
  assert.deepEqual(on.resolved, ['applemusic:track:1']);
  const local = await call(on.api, 'getSong', `id=${encodeSongId('library://a.mp3')}`);
  assert.equal(local.status, 'failed', 'the allowlist holds for the library too');
});

test('subsonic api: a made-up id does not have the server fetch a web address', async () => {
  const address = 'http://192.168.1.1/admin';
  const wrapped = `applemusic:track:b64_${Buffer.from(address).toString('base64')}`;
  const { api, resolved } = makeHarness();
  for (const path of [address, wrapped]) {
    const body = await call(api, 'stream', `id=${encodeSongId(path)}`);
    assert.equal(body.error.code, 70, path);
  }
  assert.deepEqual(resolved, []);
});

test('subsonic api: format=raw is not held to the bitrate limit of the client', async () => {
  // No such file on disk, so both end at the engine; the bitrate tells whether the limit counted.
  const id = encodeSongId('library://no-such-file.flac');
  const stream = async (query: string): Promise<string | undefined> => {
    const { api, transcodedAt } = makeHarness();
    const url = `/rest/stream?${auth}&id=${id}&${query}`;
    await api.handle(makeReq(url), makeRes().res, '/rest/stream');
    return transcodedAt[0];
  };
  assert.equal(await stream('maxBitRate=96'), '96k');
  assert.notEqual(await stream('maxBitRate=96&format=raw'), '96k');
});

test('subsonic api: an album list by star, genre or year is empty, not everything', async () => {
  const { api } = makeHarness();
  for (const type of ['starred', 'byGenre&genre=Jazz', 'byYear&fromYear=1990&toYear=1999']) {
    for (const [method, key] of [['getAlbumList', 'albumList'], ['getAlbumList2', 'albumList2']] as const) {
      assert.deepEqual((await call(api, method, `type=${type}`))[key].album, [], type);
    }
  }
  const newest = await call(api, 'getAlbumList2', 'type=newest');
  assert.ok(newest.albumList2.album.length > 0, 'an ordering still lists the collection');
});

test('subsonic api: an album list is as long as the client asks', async () => {
  const { api } = makeHarness({ nas: true });
  const list = await call(api, 'getAlbumList2', `size=5&musicFolderId=${musicFolderId('library')}`);
  assert.equal(list.albumList2.album.length, 5);
});

test('subsonic api: a song leads to its album and artist, and knows its number', async () => {
  const { api } = makeHarness();
  const query = `query=x&musicFolderId=${musicFolderId(SERVICE_KEY)}`;
  const [found] = (await call(api, 'search3', query)).searchResult3.song;
  assert.equal(found.track, 7);
  assert.equal(found.discNumber, 2);

  const album = (await call(api, 'getAlbum', `id=${found.albumId}`)).album;
  assert.equal(album.name, 'Kid A');
  assert.equal(album.id, found.albumId);
  const artist = (await call(api, 'getArtist', `id=${found.artistId}`)).artist;
  assert.equal(artist.id, found.artistId);
});

test('subsonic api: songs of an album without numbers are numbered in its order', async () => {
  const { api } = makeHarness();
  const list = await call(api, 'getAlbumList2', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const id = list.albumList2.album[0].id;
  const { song } = (await call(api, 'getAlbum', `id=${id}`)).album;
  assert.deepEqual(song.map((s: any) => [s.title, s.track]), [
    ['Everything', 1],
    ['The National Anthem', 2],
  ]);
  assert.ok(song.every((s: any) => s.albumId === id));
});

test('subsonic api: search3 fans out across services and merges results', async () => {
  const { api, searchCalls } = makeHarness();
  const body = await call(api, 'search3', 'query=radio&songCount=5&artistCount=5&albumCount=5');
  const sources = searchCalls.map((c) => c.source);
  assert.ok(sources.some((s) => s.startsWith('local:')), `local missing in ${sources}`);
  assert.ok(
    sources.some((s) => s.startsWith(`${SERVICE_KEY}:`)),
    `streaming service missing in ${sources}`,
  );
  // Per-category limits ride along in the source. parseSearchLimits splits
  // `type#limit`, so an `=` here would be parsed as part of the type name and
  // silently fall back to the default limit.
  assert.ok(
    sources.every((s) => s.includes('track#5') && s.includes('album#5') && s.includes('artist#5')),
    `limits not in # form: ${sources}`,
  );

  const titles = body.searchResult3.song.map((s: any) => s.title).sort();
  assert.deepEqual(titles, ['Idioteque', 'Local Hit']);
  // Plural buckets must land in the right Subsonic collections, not be dropped.
  const artists = body.searchResult3.artist.map((a: any) => a.name).sort();
  assert.deepEqual(artists, ['Local Artist', 'Radiohead']);
  assert.deepEqual(body.searchResult3.album.map((a: any) => a.name), ['Local Album']);
});

test('subsonic api: an empty search lists the whole collection, page by page', async () => {
  // How a client copies the library. Some send the empty query as a pair of quotes.
  const { api, searchCalls } = makeHarness({ nas: true });
  const folder = `musicFolderId=${musicFolderId('library')}`;
  for (const query of ['query=', 'query=%22%22', '']) {
    const titles: string[] = [];
    for (let offset = 0; ; offset += 2) {
      const page = await call(
        api,
        'search3',
        `${folder}&${query}&songCount=2&songOffset=${offset}&albumCount=0&artistCount=0`,
      );
      assert.deepEqual(page.searchResult3.album, []);
      titles.push(...page.searchResult3.song.map((song: any) => song.title));
      if (page.searchResult3.song.length < 2) break;
    }
    assert.deepEqual(titles, ['One', 'Two', 'Three', 'Foil'], query);
  }
  const all = await call(api, 'search3', `${folder}&query=&albumCount=500&artistCount=500`);
  assert.equal(all.searchResult3.album.length, 13);
  assert.deepEqual(all.searchResult3.artist.map((a: any) => a.name), ['Aphex Twin', 'Autechre']);
  assert.equal(searchCalls.length, 0, 'nothing is searched for');
});

test('subsonic api: the next page of a search does not repeat the first', async () => {
  const { api } = makeHarness();
  const page = async (offset: number): Promise<string[]> =>
    (await call(api, 'search3', `query=idio&songCount=1&songOffset=${offset}`)).searchResult3.song
      .map((song: any) => song.title);
  assert.deepEqual([await page(0), await page(1), await page(2)], [['Local Hit'], ['Idioteque'], []]);
});

test('subsonic api: every service gets its turn in a search, on every page', async () => {
  const hits = { local: ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'], service: ['S1', 'S2'] };
  const { api } = makeHarness({ hits });
  const page = async (count: number, offset: number): Promise<string[]> =>
    (
      await call(api, 'search3', `query=x&songCount=${count}&songOffset=${offset}`)
    ).searchResult3.song.map((song: any) => song.title);
  const mixed = ['L1', 'S1', 'L2', 'S2', 'L3', 'L4', 'L5', 'L6'];
  assert.deepEqual(await page(3, 0), mixed.slice(0, 3), 'the first service does not fill the page');
  assert.deepEqual(await page(20, 0), mixed);
  assert.deepEqual([...(await page(3, 0)), ...(await page(3, 3)), ...(await page(3, 6))], mixed);
});

test('subsonic api: a directory larger than one page is walked to completion', async () => {
  const { api, browseCalls } = makeHarness({ bigFolderSize: 450 });
  const indexes = await call(api, 'getIndexes', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const serviceRoot = indexes.indexes.index[0].artist[0].id;
  // Re-point at the oversized folder by asking for it directly.
  const bigId = serviceRoot.replace(/\.[^.]+$/, `.${Buffer.from('big').toString('base64url')}`);

  const body = await call(api, 'getMusicDirectory', `id=${encodeURIComponent(bigId)}`);
  assert.equal(body.directory.child.length, 450);
  const pages = browseCalls.filter((c) => c.folderId === 'big');
  assert.ok(pages.length >= 3, `expected several pages, got ${pages.length}`);
  assert.equal(pages[0]!.offset, 0);
  // Pages must stay within what every provider accepts. Spotify rejects a limit
  // above 50 and Apple Music above 100, and a rejected page comes back empty —
  // which looks exactly like "this bridge has no content".
  assert.ok(
    pages.every((p) => p.limit <= 50),
    `page limit too large: ${pages.map((p) => p.limit).join(',')}`,
  );
  assert.equal(pages[1]!.offset, pages[0]!.limit);
});

test('subsonic api: the directory cap truncates instead of walking forever', async () => {
  const { api } = makeHarness({ bigFolderSize: 5000, directoryLimit: 300 });
  const indexes = await call(api, 'getIndexes', `musicFolderId=${musicFolderId(SERVICE_KEY)}`);
  const serviceRoot = indexes.indexes.index[0].artist[0].id;
  const bigId = serviceRoot.replace(/\.[^.]+$/, `.${Buffer.from('big').toString('base64url')}`);

  const body = await call(api, 'getMusicDirectory', `id=${encodeURIComponent(bigId)}`);
  assert.equal(body.directory.child.length, 300);
});

test('subsonic api: annotation endpoints acknowledge without persisting', async () => {
  // No annotation store yet; a fault here would make clients error on every tap.
  const { api } = makeHarness();
  for (const method of ['star', 'unstar', 'setRating', 'scrobble']) {
    const body = await call(api, method, 'id=t.YQ');
    assert.equal(body.status, 'ok', `${method} must succeed`);
  }
});

test('subsonic api: a disabled config serves nothing', async () => {
  const configPort = {
    getConfig: () => ({
      system: { audioserver: { mode: 'standalone', paired: false }, users: [] },
      content: { subsonic: { enabled: false }, streamingServices: [] },
    }),
  } as unknown as ConfigPort;
  const api = new SubsonicApi(
    configPort,
    {} as unknown as ContentManager,
    {} as unknown as ContentPort,
    {} as unknown as EnginePort,
  );
  const cap = makeRes();
  await api.handle(makeReq(`/rest/ping.view?${auth}`), cap.res, '/rest/ping.view');
  const body = cap.json();
  assert.equal(body.status, 'failed');
  assert.equal(body.error.code, 50);
});

test('subsonic api: enabled with no user store and no Miniserver refuses everyone', async () => {
  const configPort = {
    getConfig: () => ({
      system: { audioserver: { mode: 'standalone', paired: false }, users: [] },
      content: { subsonic: { enabled: true }, streamingServices: [] },
    }),
  } as unknown as ConfigPort;
  const api = new SubsonicApi(
    configPort,
    {} as unknown as ContentManager,
    {} as unknown as ContentPort,
    {} as unknown as EnginePort,
  );
  const cap = makeRes();
  await api.handle(makeReq(`/rest/ping.view?${auth}`), cap.res, '/rest/ping.view');
  assert.equal(cap.json().error.code, 50);
});

test('subsonic api: matches only the /rest surface', () => {
  const { api } = makeHarness();
  assert.equal(api.matches('/rest/ping.view'), true);
  assert.equal(api.matches('/rest'), true);
  assert.equal(api.matches('/restaurant'), false);
  assert.equal(api.matches('/dlna/track/x'), false);
});
