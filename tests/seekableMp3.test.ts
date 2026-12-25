import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { mp3BitrateAtMost, mp3Shape } from '../src/application/playback/seekableMp3';
import { OutsideTracks } from '../src/application/playback/outsideTracks';
import { SubsonicStreamHandler } from '../src/adapters/subsonic/subsonicStreamHandler';
import { audioOutputSettings } from '../src/ports/types/audioFormat';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';
import type { PlaybackSource } from '../src/ports/EngineTypes';
import type { OutsidePlayerPort } from '../src/ports/OutsidePlayerPort';

// A transcode a player can seek in. Run over real connections, since a player that seeks closes
// one and opens the next.

const DURATION = 60.5;
const shape = mp3Shape(DURATION, audioOutputSettings)!;
const ID3 = Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\x02', 'latin1'), Buffer.alloc(2, 0xee)]);

/** What the encoder makes at a byte position: the number of the second it belongs to, plus one. */
function audioAt(position: number): number {
  return 1 + Math.floor((position / shape.frameBytes) * shape.frameSec);
}

function setup(options: { live?: boolean; pipe?: boolean; stopsAtSec?: number } = {}) {
  const starts: number[] = [];
  let running = 0;
  let released = 0;
  const player: OutsidePlayerPort = {
    playsOutside: () => options.live === true,
    openOutsideTrack: async (_audiopath, signal, startAtSec = 0) => {
      signal.addEventListener('abort', () => (released += 1));
      return { ok: true, source: { kind: 'url', url: 'http://x', startAtSec } };
    },
  };
  const content = {
    resolveMetadata: async () => ({ duration: DURATION }),
    resolvePlaybackSource: async () => ({
      playbackSource: options.pipe ? { kind: 'pipe', path: 'x' } : { kind: 'url', url: 'http://x' },
    }),
  } as unknown as ContentPort;
  const engine = {
    createLocalSession: (_key: unknown, source: PlaybackSource) => {
      const startAt = (source as { startAtSec?: number }).startAtSec ?? 0;
      starts.push(Math.round(startAt * 10) / 10);
      running += 1;
      const stream = new PassThrough();
      let stopped = false;
      return {
        start: () => undefined,
        stop: () => {
          if (!stopped) running -= 1;
          stopped = true;
        },
        createSubscriber: () => {
          void (async () => {
            stream.write(ID3.subarray(0, 5));
            stream.write(ID3.subarray(5));
            const frame = Math.round(startAt / shape.frameSec);
            const until = ((options.stopsAtSec ?? DURATION) / shape.frameSec) * shape.frameBytes;
            for (let at = Math.round(frame * shape.frameBytes); at < until && !stopped; at += 8000) {
              const chunk = Buffer.from(Array.from({ length: Math.min(8000, Math.ceil(until - at)) }, (_, i) => audioAt(at + i)));
              if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve));
            }
            stream.end();
          })();
          return stream;
        },
      };
    },
  } as unknown as EnginePort;
  const handler = new SubsonicStreamHandler(engine, content, new OutsideTracks(content, [player]));
  return { handler, starts, running: () => running, released: () => released };
}

async function withServer(
  handler: SubsonicStreamHandler,
  run: (get: (range?: string, method?: string, path?: string) => Promise<{ status: number; headers: Headers; body: Buffer }>) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    handler.serve(req, res, `tidal:track:${req.url}`, { estimateLength: true }).catch(() => {
      res.writeHead(503).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(async (range, method = 'GET', path = '/1') => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: range ? { range } : {} });
      return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('seekable mp3: a player that probes and then plays starts the track once', async () => {
  const { handler, starts, running } = setup();
  await withServer(handler, async (get) => {
    const probe = await get('bytes=0-1');
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get('content-range'), `bytes 0-1/${shape.totalBytes}`);
    assert.deepEqual([...probe.body], [1, 1], 'the tag in front of the stream is not part of it');
    const whole = await get();
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
    assert.equal(whole.body.length, shape.totalBytes, 'exactly what was promised');
    assert.equal(whole.body.at(-1), 0);
    const middle = await get('bytes=100000-200000');
    assert.deepEqual(middle.body, whole.body.subarray(100_000, 200_001));
    assert.deepEqual(starts, [0]);
    assert.equal(running(), 0, 'the engine is given back once the track is whole');
  });
});

test('seekable mp3: a jump ahead starts the track at that moment', async () => {
  // A minute of music that is never finished, so the jump lands on what is not there yet.
  const { handler, starts } = setup();
  await withServer(handler, async (get) => {
    const start = Math.round((40 / shape.frameSec) * shape.frameBytes);
    const jumped = await get(`bytes=${start}-`);
    assert.equal(jumped.status, 206);
    assert.equal(jumped.body.length, shape.totalBytes - start);
    assert.equal(jumped.body[2000], 41);
    assert.equal(starts.length, 1);
    assert.ok(Math.abs(starts[0]! - 40) < 0.2, `started at ${starts[0]}`);
  });
});

test('seekable mp3: a probe and a look at the end start nothing', async () => {
  const { handler, starts } = setup();
  await withServer(handler, async (get) => {
    const head = await get(undefined, 'HEAD');
    assert.equal(head.headers.get('content-length'), String(shape.totalBytes));
    const tail = await get('bytes=-128');
    assert.equal(tail.status, 206);
    assert.deepEqual(tail.body, Buffer.alloc(128));
    assert.equal((await get(`bytes=${shape.totalBytes}-`)).status, 416);
    assert.deepEqual(starts, []);
  });
});

test('seekable mp3: a track that breaks off closes the connection short', async () => {
  const { handler } = setup({ stopsAtSec: 20 });
  await withServer(handler, async (get) => {
    await assert.rejects(get());
  });
});

test('seekable mp3: a source that only plays from its start is refused further in', async () => {
  const { handler, starts } = setup({ pipe: true });
  await withServer(handler, async (get) => {
    assert.equal((await get('bytes=1000000-')).status, 503);
    assert.equal((await get('bytes=0-1')).status, 206);
    assert.deepEqual(starts, [0]);
  });
});

test('seekable mp3: the next track of a played service gets the account at once', async () => {
  const { handler, released } = setup({ live: true, stopsAtSec: 59 });
  await withServer(handler, async (get) => {
    await get('bytes=0-1');
    await get('bytes=0-1', 'GET', '/2');
    assert.ok(released() >= 1);
  });
});

test('seekable mp3: only bitrates that exist are asked for', () => {
  assert.equal(mp3BitrateAtMost(200), 192);
  assert.equal(mp3BitrateAtMost(320), 320);
  assert.equal(mp3BitrateAtMost(8), 32);
});
