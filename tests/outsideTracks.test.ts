import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { OutsideTracks } from '../src/application/playback/outsideTracks';
import { SpotifyInputService } from '../src/adapters/inputs/spotify/spotifyInputService';
import { SubsonicStreamHandler } from '../src/adapters/subsonic/subsonicStreamHandler';
import { TrackStreamHandler } from '../src/adapters/mediaserver/trackStreamHandler';
import { encodeItemId } from '../src/adapters/mediaserver/objectId';
import { SubsonicError } from '../src/adapters/subsonic/subsonicResponse';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';
import type { OutsidePlayerPort, OutsideTrack } from '../src/ports/OutsidePlayerPort';

// One way to a track's audio for everything that is not a zone. Run over real connections, since a
// track that has to be played is let go of when its connection closes.

const SONG = 'spotify@anna:track:1';

function setup(answer?: OutsideTrack) {
  const opened: string[] = [];
  let letGo = 0;
  const player: OutsidePlayerPort = {
    playsOutside: (audiopath) => audiopath.startsWith('spotify'),
    openOutsideTrack: async (audiopath, signal) => {
      opened.push(audiopath);
      signal.addEventListener('abort', () => (letGo += 1));
      return answer ?? { ok: true, source: { kind: 'pipe', path: 'x', stream: new PassThrough() } };
    },
  };
  const content = {
    providerForAudiopath: () => null,
    resolveMetadata: async () => null,
    resolvePlaybackSource: async ({ audiopath }: { audiopath: string }) => ({
      playbackSource: audiopath.startsWith('tidal') ? { kind: 'url', url: 'http://x' } : null,
    }),
  } as unknown as ContentPort;
  const engine = {
    createLocalSession: () => ({
      start: () => undefined,
      stop: () => undefined,
      createSubscriber: () => {
        const stream = new PassThrough();
        stream.end('audio');
        return stream;
      },
    }),
  } as unknown as EnginePort;
  const tracks = new OutsideTracks(content, [player]);
  const subsonic = new SubsonicStreamHandler(engine, content, tracks);
  const dlna = new TrackStreamHandler(engine, content, undefined, tracks);
  return { opened, letGo: () => letGo, tracks, subsonic, dlna };
}

async function request(
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      res.writeHead(200);
      res.end(error instanceof SubsonicError ? `fault: ${error.message}` : 'crash');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      method,
      headers: { connection: 'close' },
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.text();
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { status: res.status, body };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const dlnaPath = `/dlna/track/${encodeURIComponent(encodeItemId(SONG))}.mp3`;

test('outside tracks: subsonic and dlna both play a track its service has to play, and let it go', async () => {
  const s = setup();
  const viaSubsonic = await request((req, res) => s.subsonic.serve(req, res, SONG));
  assert.equal(viaSubsonic.body, 'audio');
  assert.equal(s.letGo(), 1);
  const viaDlna = await request((req, res) => s.dlna.handle(req, res, dlnaPath));
  assert.equal(viaDlna.status, 200);
  assert.ok(viaDlna.body.endsWith('audio'));
  assert.equal(s.letGo(), 2);
  assert.deepEqual(s.opened, [SONG, SONG]);
});

test('outside tracks: a probe or a download starts no track', async () => {
  const s = setup();
  assert.equal((await request((req, res) => s.subsonic.serve(req, res, SONG), 'HEAD')).status, 200);
  assert.equal((await request((req, res) => s.dlna.handle(req, res, dlnaPath), 'HEAD')).status, 200);
  const copy = await request((req, res) => s.subsonic.serve(req, res, SONG, { download: true }));
  assert.match(copy.body, /fault: .*downloads/);
  assert.deepEqual(s.opened, []);
});

test('outside tracks: a listener is told what is in the way', async () => {
  const s = setup({ ok: false, reason: 'room_playing', message: 'Spotify is playing in Kitchen' });
  const viaSubsonic = await request((req, res) => s.subsonic.serve(req, res, SONG));
  assert.equal(viaSubsonic.body, 'fault: Spotify is playing in Kitchen');
  const viaDlna = await request((req, res) => s.dlna.handle(req, res, dlnaPath));
  assert.deepEqual(viaDlna, { status: 503, body: 'Spotify is playing in Kitchen' });
});

test('outside tracks: other services are resolved as before', async () => {
  const { tracks, opened } = setup();
  const { signal } = new AbortController();
  assert.equal((await tracks.open('tidal:track:1', signal)).ok, true);
  assert.equal((await tracks.open('nothing:track:1', signal)).ok, false);
  assert.deepEqual(opened, []);
});

test('outside tracks: spotify claims its own tracks and names the account to play from', async () => {
  const service = new SpotifyInputService({ getConfig: () => ({}) } as unknown as ConfigPort);
  for (const path of ['spotify:track:1', 'spotify@anna:track:1']) {
    assert.equal(service.playsOutside(path), true, path);
  }
  for (const path of ['spotify@bridge-applemusic-x:track:1', 'applemusic:track:1', 'library://spotify.mp3']) {
    assert.equal(service.playsOutside(path), false, path);
  }
  const asked: unknown[] = [];
  (service.soloist as any).openOutsideTrack = async (uri: string, account?: string) => void asked.push([uri, account]);
  await service.openOutsideTrack(SONG, new AbortController().signal);
  assert.deepEqual(asked, [['spotify:track:1', 'anna']]);
});
