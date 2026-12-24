import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import { signInToJellyfin, signOutOfJellyfin } from '../src/adapters/content/providers/jellyfin/jellyfinSourceClient';
import { JellyfinSourceProvider } from '../src/adapters/content/providers/jellyfin/jellyfinSourceProvider';
import { JellyfinSourceStream, nativeFormatOf } from '../src/adapters/content/providers/jellyfin/jellyfinSourceStream';
import { SourceRoutes, encodeSourceId } from '../src/adapters/content/providers/ownServer/sourceIds';
import { detectServiceFromAudiopath } from '../src/domain/zones/audiopath';
import { normalizeSpotifyAudiopath } from '../src/application/zones/helpers/queueHelpers';
import type { ConfigPort } from '../src/ports/ConfigPort';

const SERVICE_ID = 'bridge-jellyfin-ab12';
const TRACK_ID = '0123456789abcdef0123456789abcdef';
const TOKEN = 'session-token';
const AUDIO = Buffer.from('0123456789abcdef');
const routes = new SourceRoutes('jellyfin');

const TRACK = {
  Id: TRACK_ID, Name: 'Song', Type: 'Audio', RunTimeTicks: 2_000_000_000, IndexNumber: 3, ParentIndexNumber: 1,
  Album: 'Album', AlbumId: 'al1', AlbumPrimaryImageTag: 'tag', AlbumArtist: 'Artist',
  Artists: ['Artist', 'Guest'], ArtistItems: [{ Id: 'ar1', Name: 'Artist' }],
  MediaSources: [{ Id: 'm', MediaStreams: [{ Type: 'Audio', Codec: 'flac', SampleRate: 96000, BitDepth: 24, Channels: 2 }] }],
};
const ALBUM = { Id: 'al1', Name: 'Album', Type: 'MusicAlbum', AlbumArtist: 'Artist', ChildCount: 1, ImageTags: { Primary: 'tag' } };
const FILM = { Id: 'f1', Name: 'Film', Type: 'Movie' };

type Call = { method: string; url: URL; authorization: string };

async function withServer(run: (url: string, calls: Call[]) => Promise<void>): Promise<void> {
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const authorization = req.headers.authorization ?? '';
    calls.push({ method: req.method ?? '', url, authorization });
    const answer = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const list = (Items: object[], total = Items.length) => answer({ Items, TotalRecordCount: total, StartIndex: 0 });
    const path = url.pathname;
    if (path === '/System/Info/Public') return answer({ Id: 's', ServerName: 'nas', Version: '12.4.0' });
    if (path === '/Users/AuthenticateByName') {
      let text = '';
      req.on('data', (chunk) => (text += chunk));
      req.on('end', () =>
        (JSON.parse(text) as { Pw: string }).Pw === 'geheim'
          ? answer({ AccessToken: TOKEN, ServerId: 's', User: { Id: 'u1', Name: 'rudy' } })
          : answer(undefined, 401));
      return;
    }
    if (!authorization.includes(`Token="${TOKEN}"`)) return answer(undefined, 401);
    switch (path) {
      case '/Sessions/Logout': return answer(undefined, 204);
      case `/Items/${TRACK_ID}`: return answer(TRACK);
      case '/Items/al1': return answer(ALBUM);
      case '/Items/f1': return answer(FILM);
      case '/Items/p1': return answer({ Id: 'p1', Name: 'Mixed', Type: 'Playlist' });
      case '/Playlists/p1/Items': return list([TRACK, FILM]);
      case '/Artists/AlbumArtists': return list([{ Id: 'ar1', Name: 'Artist', Type: 'MusicArtist' }], 700);
      case '/Items/al1/Images/Primary':
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end('jpeg');
      case `/Audio/${TRACK_ID}/stream`: {
        const start = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
        res.writeHead(req.headers.range ? 206 : 200, {
          'Content-Type': 'audio/flac',
          'Content-Length': AUDIO.length - start,
          ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${AUDIO.length - 1}/${AUDIO.length}` } : {}),
        });
        return res.end(AUDIO.subarray(start));
      }
      case '/Items':
        return list(url.searchParams.get('includeItemTypes') === 'Audio' ? [TRACK] : [ALBUM], 1);
      default: return answer(undefined, 404);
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

const service = (url: string, token = TOKEN) => ({
  id: SERVICE_ID, label: 'Jellyfin', provider: 'jellyfin', jellyfinUrl: url, jellyfinUserId: 'u1', jellyfinToken: token,
});

const providerFor = (url: string, token = TOKEN) =>
  new JellyfinSourceProvider({
    providerId: `spotify@${SERVICE_ID}`, serviceNativePrefix: 'jellyfin', label: 'Jellyfin',
    bridge: service(url, token), coverHost: '192.0.2.1',
  });

function streamFor(url: string, errors: string[] = [], token = TOKEN): JellyfinSourceStream {
  const config = { getConfig: () => ({ content: { streamingServices: [service(url, token)] } }) } as unknown as ConfigPort;
  const stream = new JellyfinSourceStream((_zone, reason) => errors.push(reason ?? ''), config);
  stream.configure();
  return stream;
}

test('jellyfin source: signing in keeps the session and not the password', async () => {
  await withServer(async (url, calls) => {
    const signedIn = await signInToJellyfin(SERVICE_ID, { url: `${url}/web/`, username: 'rudy', password: 'geheim' });
    assert.deepEqual(signedIn, {
      account: { jellyfinUrl: url, jellyfinUsername: 'rudy', jellyfinUserId: 'u1', jellyfinToken: TOKEN },
    });
    assert.ok(calls.every((call) => call.authorization.includes(`DeviceId="sonn-${SERVICE_ID}"`)));
    await signOutOfJellyfin(service(url));
    assert.equal(calls.at(-1)?.url.pathname, '/Sessions/Logout');
  });
});

test('jellyfin source: an account that cannot work is refused with the reason', async () => {
  const errorOf = async (url: string, username = 'rudy') => {
    const result = await signInToJellyfin(SERVICE_ID, { url, username, password: 'no' });
    return 'problem' in result ? result.problem.error : null;
  };
  await withServer(async (url) => {
    assert.equal(await errorOf(url), 'jellyfin-login-failed');
    assert.equal(await errorOf(url, ''), 'jellyfin-credentials-required');
    assert.equal(await errorOf(`${url}/elsewhere`), 'jellyfin-connection-failed');
  });
  assert.equal(await errorOf(''), 'invalid-jellyfin-url');
  assert.equal(await errorOf('http://127.0.0.1:1'), 'jellyfin-unreachable');
  await signOutOfJellyfin(service('http://127.0.0.1:1'));
});

test('jellyfin source: its audiopaths are recognised as its own', () => {
  const path = `jellyfin:track:${encodeSourceId(TRACK_ID)}`;
  assert.equal(normalizeSpotifyAudiopath(path), path);
  assert.equal(detectServiceFromAudiopath(path), 'jellyfin');
  assert.equal(detectServiceFromAudiopath(`spotify@${SERVICE_ID}:track:x`), 'jellyfin');
  assert.equal(detectServiceFromAudiopath('library:local:track:jellyfin/tidy.flac'), 'library');
});

test('jellyfin source: browsing pages at the server and opens what it lists', async () => {
  await withServer(async (url, calls) => {
    const provider = providerFor(url);
    assert.deepEqual((await provider.getFolder('root', 0, 50))?.items.map((item) => item.id), [
      'newest', 'playlists', 'favorites', 'albums', 'artists', 'tracks',
    ]);
    const artists = await provider.getFolder('artists', 100, 50);
    assert.equal(artists?.totalitems, 700);
    assert.equal(calls.at(-1)?.url.searchParams.get('startIndex'), '100');
    assert.equal(calls.at(-1)?.url.searchParams.get('limit'), '50');
    await provider.getFolder('favorites', 0, 50);
    assert.equal(calls.at(-1)?.url.searchParams.get('isFavorite'), 'true');

    const album = await provider.getFolder((await provider.getFolder('albums', 0, 50))!.items[0]!.id, 0, 50);
    assert.equal(album?.artist, 'Artist');
    const track = album?.items[0];
    assert.equal(track?.audiopath, `jellyfin:track:${encodeSourceId(TRACK_ID)}`);
    assert.equal(track?.artist, 'Artist, Guest');
    assert.equal(track?.duration, 200);
    assert.equal(track?.place?.albumId, `jellyfin:album:${encodeSourceId('al1')}`);
    assert.equal(track?.coverurl, routes.coverUrl('192.0.2.1', SERVICE_ID, 'al1/tag'));
    assert.equal((await provider.getTrack(track!.id))?.title, 'Song');
    assert.equal(await provider.getTrack(`track:${encodeSourceId('gone')}`), null);
    assert.equal(await provider.getFolder(`jellyfin:playlist:${encodeSourceId('gone')}`, 0, 50), null);
  });
});

test('jellyfin source: a film in a playlist is neither listed nor played', async () => {
  await withServer(async (url) => {
    const playlist = await providerFor(url).getFolder(`jellyfin:playlist:${encodeSourceId('p1')}`, 0, 50);
    assert.deepEqual(playlist?.items.map((item) => item.name), ['Song']);
    const errors: string[] = [];
    await streamFor(url, errors).startStreamForAudiopath(1, `jellyfin:track:${encodeSourceId('f1')}`);
    assert.deepEqual(errors, ['jellyfin track not found']);
  });
});

test('jellyfin source: search answers the kinds asked for', async () => {
  await withServer(async (url) => {
    const { result } = await providerFor(url).search('so', { track: 5, album: 5 }, 20);
    assert.deepEqual(Object.keys(result).sort(), ['albums', 'tracks']);
    assert.deepEqual(result.tracks?.map((item) => item.name), ['Song']);
  });
});

test('jellyfin source: a server that is away or turns us down is not an empty library', async () => {
  const path = `jellyfin:track:${encodeSourceId(TRACK_ID)}`;
  const errors: string[] = [];
  await assert.rejects(providerFor('http://127.0.0.1:1').getFolder('artists', 0, 10), { reason: 'unreachable' });
  await streamFor('http://127.0.0.1:1', errors).startStreamForAudiopath(1, path);
  await withServer(async (url) => {
    await assert.rejects(providerFor(url, 'old').getFolder('artists', 0, 10), { reason: 'auth' });
    await streamFor(url, errors, 'old').startStreamForAudiopath(1, path);
  });
  assert.deepEqual(errors, ['jellyfin server unavailable', 'jellyfin sign-in refused']);
});

test('jellyfin source: the native format is only claimed where it is certain', () => {
  const withCodec = (Codec: string, rest: object = {}) => ({
    ...TRACK, MediaSources: [{ Id: 'm', MediaStreams: [{ Type: 'Audio', Codec, SampleRate: 44100, BitDepth: 16, Channels: 2, ...rest }] }],
  });
  assert.deepEqual(nativeFormatOf(TRACK), { sampleRate: 96000, channels: 2, bitDepth: 24, lossless: true });
  assert.equal(nativeFormatOf(withCodec('alac'))?.lossless, true);
  assert.equal(nativeFormatOf(withCodec('mp3'))?.lossless, false);
  assert.equal(nativeFormatOf(withCodec('aac')), undefined);
  assert.equal(nativeFormatOf(withCodec('flac', { SampleRate: undefined })), undefined);
});

test('jellyfin source: playing hands out no token, and the route passes ranges on', async () => {
  await withServer(async (url) => {
    const stream = streamFor(url);
    const { playbackSource } = await stream.startStreamForAudiopath(1, `jellyfin:track:${encodeSourceId(TRACK_ID)}`);
    assert.ok(playbackSource?.kind === 'url');
    assert.equal(playbackSource.knownDurationSec, 200);
    assert.equal(playbackSource.url.includes(TOKEN), false);

    const route = stream.getProxyRoute();
    const trackPath = new URL(routes.trackUrl('h', SERVICE_ID, TRACK_ID)).pathname;
    const coverPath = (id: string) => new URL(routes.coverUrl('h', SERVICE_ID, id)).pathname;
    assert.equal(route.servesLan?.(trackPath), false);
    assert.equal(route.servesLan?.(coverPath('al1/tag')), true);

    const gateway = createServer((req: IncomingMessage, res: ServerResponse) => void route.handle(req, res));
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    try {
      const part = await fetch(base + trackPath, { headers: { Range: 'bytes=10-' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), 'bytes 10-15/16');
      assert.equal(await part.text(), 'abcdef');
      assert.equal(await (await fetch(base + coverPath('al1/tag'))).text(), 'jpeg');
      assert.equal((await fetch(base + coverPath('gone/tag'))).status, 404);
    } finally {
      gateway.closeAllConnections();
      await new Promise((resolve) => gateway.close(resolve));
    }
  });
});
