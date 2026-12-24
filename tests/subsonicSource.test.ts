import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import {
  SubsonicSourceClient,
  checkSubsonicSource,
  normalizeSubsonicUrl,
} from '../src/adapters/content/providers/subsonic/subsonicSourceClient';
import { SubsonicSourceProvider } from '../src/adapters/content/providers/subsonic/subsonicSourceProvider';
import { SubsonicSourceStream, nativeFormatOf } from '../src/adapters/content/providers/subsonic/subsonicSourceStream';
import { SourceRoutes, encodeSourceId, parseSourceRef } from '../src/adapters/content/providers/ownServer/sourceIds';
import { detectServiceFromAudiopath, parseTrackAudiopath } from '../src/domain/zones/audiopath';
import { normalizeSpotifyAudiopath } from '../src/application/zones/helpers/queueHelpers';
import type { ConfigPort } from '../src/ports/ConfigPort';

/** The shape of a Navidrome id, which is also the shape of a Spotify one. */
const SONG_ID = '4uLU6hMCjMI75M1A2tKUQC';
const routes = new SourceRoutes('subsonic');
const PASSWORD = 'sésame ';
const AUDIO = Buffer.from('0123456789abcdef');

const SONG = {
  id: SONG_ID, title: 'Song', artist: 'Artist', artistId: 'ar1', album: 'Album', albumId: 'al:1/x', track: 3,
  coverArt: 'mf-1', duration: 200, suffix: 'flac', samplingRate: 96000, bitDepth: 24, channelCount: 2,
};

type Options = { type?: string; plainOnly?: boolean; albums?: number };

async function withServer(
  options: Options,
  run: (url: string, calls: URL[]) => Promise<void>,
): Promise<void> {
  const calls: URL[] = [];
  const albums = Array.from({ length: options.albums ?? 2 }, (_, i) => ({ id: `al${i}`, name: `Album ${i}`, artist: 'A' }));
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    calls.push(url);
    const q = url.searchParams;
    const answer = (payload: object, status = 'ok') => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'subsonic-response': { status, version: '1.16.1', type: options.type ?? 'navidrome', ...payload } }));
    };
    const fault = (code: number) => answer({ error: { code, message: 'no' } }, 'failed');
    const plain = q.get('p') === `enc:${Buffer.from(PASSWORD).toString('hex')}`;
    const token = q.get('t') === createHash('md5').update(PASSWORD + (q.get('s') ?? '')).digest('hex');
    if (options.plainOnly && !plain) return fault(41);
    if (!plain && !token && q.get('apiKey') !== 'key') return fault(40);
    switch (url.pathname.replace(/^.*\/rest\//, '').replace('.view', '')) {
      case 'ping': return answer({});
      case 'getSong': return q.get('id') === SONG_ID ? answer({ song: SONG }) : fault(70);
      case 'getAlbumList2': {
        const offset = Number(q.get('offset'));
        return answer({ albumList2: { album: albums.slice(offset, offset + Math.min(500, Number(q.get('size')))) } });
      }
      case 'getAlbum': return answer({ album: { id: q.get('id'), name: 'Album', artist: 'Artist', coverArt: 'c', song: [SONG] } });
      case 'getArtists': return answer({ artists: { index: [{ artist: [{ id: '1', name: 'A' }] }, { artist: [{ id: '2', name: 'B' }] }] } });
      case 'getPlaylists': return answer({ playlists: { playlist: [{ id: 'p1', name: 'Morning', songCount: 4 }, { id: 'p2', name: 'Evening' }] } });
      case 'search3': return answer({ searchResult3: { song: [SONG], album: albums } });
      case 'getCoverArt':
        if (q.get('id') === 'missing') return fault(70);
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end('jpeg');
      case 'stream': {
        const start = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
        res.writeHead(req.headers.range ? 206 : 200, {
          'Content-Type': 'audio/flac',
          'Content-Length': AUDIO.length - start,
          ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${AUDIO.length - 1}/${AUDIO.length}` } : {}),
        });
        return res.end(AUDIO.subarray(start));
      }
      default: return fault(0);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const service = (url: string) => ({
  id: 'bridge-subsonic-ab12', label: 'Navidrome', provider: 'subsonic',
  subsonicUrl: url, subsonicUsername: 'rudy', subsonicPassword: PASSWORD,
});

const providerFor = (url: string) =>
  new SubsonicSourceProvider({
    providerId: 'spotify@bridge-subsonic-ab12', serviceNativePrefix: 'subsonic', label: 'Navidrome',
    bridge: service(url), coverHost: '192.0.2.1',
  });

function streamFor(url: string, errors: string[] = []): SubsonicSourceStream {
  const config = { getConfig: () => ({ content: { streamingServices: [service(url)] } }) } as unknown as ConfigPort;
  const stream = new SubsonicSourceStream((_zone, reason) => errors.push(reason ?? ''), config);
  stream.configure();
  return stream;
}

test('subsonic source: an address is read the way people write one', () => {
  assert.equal(normalizeSubsonicUrl('nas:4533'), 'http://nas:4533');
  assert.equal(normalizeSubsonicUrl('https://music.example/navi/rest/'), 'https://music.example/navi');
  assert.equal(normalizeSubsonicUrl('ftp://nas'), null);
  assert.equal(normalizeSubsonicUrl('  '), null);
});

test('subsonic source: a server id that looks like a Spotify id stays a Subsonic one', () => {
  const path = `subsonic:track:${encodeSourceId(SONG_ID)}`;
  assert.equal(normalizeSpotifyAudiopath(path), path);
  const bare = `track:${encodeSourceId(SONG_ID)}`;
  assert.equal(normalizeSpotifyAudiopath(bare), bare);
  assert.equal(detectServiceFromAudiopath(path), 'subsonic');
  assert.equal(detectServiceFromAudiopath('spotify@bridge-subsonic-ab12:track:x'), 'subsonic');
  assert.equal(detectServiceFromAudiopath('library:local:track:subsonic/tidy.flac'), 'library');
  assert.equal(parseTrackAudiopath(path)?.id, encodeSourceId(SONG_ID));
});

test('subsonic source: any id survives an audiopath, with and without an account in it', () => {
  for (const id of [SONG_ID, 'al:1/x', '42', 'é b?&']) {
    assert.deepEqual(parseSourceRef(`subsonic:album:${encodeSourceId(id)}`), { kind: 'album', id });
    assert.deepEqual(parseSourceRef(`subsonic:ab12:album:${encodeSourceId(id)}`), { kind: 'album', id });
  }
  assert.equal(parseSourceRef('albums'), null);
});

test('subsonic source: the password is never sent unless the server cannot do without', async () => {
  await withServer({}, async (url, calls) => {
    assert.equal(await checkSubsonicSource(service(url)), null);
    assert.ok(calls.every((call) => !call.searchParams.has('p')));
  });
  await withServer({ plainOnly: true }, async (url) => {
    assert.equal(await checkSubsonicSource(service(url)), null);
  });
  await withServer({}, async (url, calls) => {
    assert.equal(await checkSubsonicSource({ subsonicUrl: url, apiKey: 'key', subsonicUsername: 'rudy' }), null);
    assert.equal(calls[0]!.searchParams.has('u'), false);
  });
});

test('subsonic source: an account that cannot work is refused with the reason', async () => {
  await withServer({}, async (url) => {
    assert.equal((await checkSubsonicSource({ ...service(url), subsonicPassword: 'no' }))?.error, 'subsonic-login-failed');
    assert.equal((await checkSubsonicSource({ subsonicUrl: url }))?.error, 'subsonic-credentials-required');
  });
  await withServer({ type: 'sonn-audio' }, async (url) => {
    assert.equal((await checkSubsonicSource(service(url)))?.error, 'subsonic-source-is-sonn');
  });
  assert.equal((await checkSubsonicSource(service('http://127.0.0.1:1')))?.error, 'subsonic-unreachable');
});

test('subsonic source: browsing pages through sections and opens what they list', async () => {
  await withServer({ albums: 600 }, async (url) => {
    const provider = providerFor(url);
    assert.deepEqual((await provider.getFolder('root', 0, 50))?.items.map((item) => item.id), [
      'newest', 'frequent', 'playlists', 'starred', 'albums', 'artists',
    ]);
    const all = await provider.getFolder('albums', 0, 1000);
    assert.equal(all?.items.length, 600);
    assert.equal(all?.totalKnown, true);
    assert.equal((await provider.getFolder('albums', 590, 50))?.items.length, 10);
    assert.deepEqual((await provider.getFolder('artists', 1, 50))?.items.map((item) => item.name), ['B']);

    const album = await provider.getFolder(`subsonic:album:${encodeSourceId('al:1/x')}`, 0, 50);
    assert.equal(album?.artist, 'Artist');
    const track = album?.items[0];
    assert.equal(track?.audiopath, `subsonic:track:${encodeSourceId(SONG_ID)}`);
    assert.equal(track?.place?.albumId, `subsonic:album:${encodeSourceId('al:1/x')}`);
    assert.equal(track?.coverurl, routes.coverUrl('192.0.2.1', 'bridge-subsonic-ab12', 'mf-1'));
    assert.equal((await provider.getTrack(track!.id))?.title, 'Song');
    assert.equal(await provider.getTrack(`track:${encodeSourceId('gone')}`), null);
  });
});

test('subsonic source: search answers the kinds asked for, playlists by name', async () => {
  await withServer({}, async (url) => {
    const { result } = await providerFor(url).search('morn', { track: 5, playlist: 5 }, 20);
    assert.deepEqual(Object.keys(result).sort(), ['playlists', 'tracks']);
    assert.deepEqual(result.playlists?.map((item) => item.name), ['Morning']);
  });
});

test('subsonic source: a server that is away is not an empty library', async () => {
  await assert.rejects(providerFor('http://127.0.0.1:1').getFolder('artists', 0, 10), { reason: 'unreachable' });
  const errors: string[] = [];
  const stream = streamFor('http://127.0.0.1:1', errors);
  const played = await stream.startStreamForAudiopath(1, `subsonic:track:${encodeSourceId(SONG_ID)}`);
  assert.equal(played.playbackSource, null);
  assert.deepEqual(errors, ['subsonic server unavailable']);
});

test('subsonic source: the native format is only claimed where it is certain', () => {
  assert.deepEqual(nativeFormatOf(SONG), { sampleRate: 96000, channels: 2, bitDepth: 24, lossless: true });
  assert.deepEqual(nativeFormatOf({ ...SONG, suffix: 'mp3', samplingRate: 44100 }), { sampleRate: 44100, channels: 2, lossless: false });
  assert.equal(nativeFormatOf({ ...SONG, suffix: 'm4a' }), undefined);
  assert.equal(nativeFormatOf({ ...SONG, samplingRate: undefined }), undefined);
});

test('subsonic source: playing hands out no credentials, and the route passes ranges on', async () => {
  await withServer({}, async (url) => {
    const stream = streamFor(url);
    const { playbackSource } = await stream.startStreamForAudiopath(1, `subsonic:track:${encodeSourceId(SONG_ID)}`);
    assert.ok(playbackSource?.kind === 'url');
    assert.equal(playbackSource.knownDurationSec, 200);
    const trackUrl = routes.trackUrl('127.0.0.1', 'bridge-subsonic-ab12', SONG_ID);
    assert.equal(new URL(playbackSource.url).searchParams.get('u'), trackUrl);

    const route = stream.getProxyRoute();
    const trackPath = new URL(trackUrl).pathname;
    const coverPath = (id: string) => new URL(routes.coverUrl('h', 'bridge-subsonic-ab12', id)).pathname;
    assert.equal(route.servesLan?.(trackPath), false);
    assert.equal(route.servesLan?.(coverPath('mf-1')), true);

    const gateway = createServer((req: IncomingMessage, res: ServerResponse) => void route.handle(req, res));
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    try {
      const part = await fetch(base + trackPath, { headers: { Range: 'bytes=10-' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), 'bytes 10-15/16');
      assert.equal(await part.text(), 'abcdef');
      const cover = await fetch(base + coverPath('mf-1'));
      assert.equal(cover.headers.get('content-type'), 'image/jpeg');
      assert.equal(await cover.text(), 'jpeg');
      assert.equal((await fetch(base + coverPath('missing'))).status, 404);
      assert.equal((await fetch(`${base}/subsonic-source/other/cover/${encodeSourceId('x')}`)).status, 404);
    } finally {
      gateway.closeAllConnections();
      await new Promise((resolve) => gateway.close(resolve));
    }
  });
});

test('subsonic source: a client per account keeps its own credentials', async () => {
  await withServer({}, async (url) => {
    await assert.rejects(new SubsonicSourceClient({ ...service(url), subsonicPassword: 'x' }).get('getSong', 'song'), { reason: 'auth' });
  });
});
