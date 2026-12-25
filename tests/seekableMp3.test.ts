import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { mp3BitrateAtMost, mp3Shape, SeekableMp3 } from '../src/application/playback/seekableMp3';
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

// ── The next track of a service that plays one at a time ────────────────────

const liveShape = mp3Shape(DURATION, audioOutputSettings, true)!;
const LEAD = liveShape.lead.length;

/** Played tracks whose audio arrives when the test says so. */
function playedOneAtATime(idle = { ms: 60, wholeMs: 60, giveWayMs: 30 }) {
  const started: string[] = [];
  const streams = new Map<string, PassThrough>();
  const player: OutsidePlayerPort = {
    playsOutside: () => true,
    openOutsideTrack: async (audiopath, signal, startAtSec = 0) => {
      const name = `${audiopath}@${Math.round(startAtSec)}`;
      started.push(name);
      signal.addEventListener('abort', () => started.push(`end ${name}`));
      return { ok: true, source: { kind: 'url', url: name } };
    },
  };
  const engine = {
    createLocalSession: (_key: unknown, source: { url: string }) => ({
      start: () => undefined,
      stop: () => undefined,
      createSubscriber: () => {
        const stream = new PassThrough();
        streams.set(source.url, stream);
        return stream;
      },
    }),
  } as unknown as EnginePort;
  const seekable = new SeekableMp3(engine, new OutsideTracks({} as ContentPort, [player]), idle, 5);
  const ask = (audiopath: string, start = 0, listener = 'phone') => {
    const gone = new AbortController();
    const range = seekable.open(
      audiopath,
      audioOutputSettings,
      liveShape,
      { start, end: liveShape.totalBytes - 1 },
      gone.signal,
      listener,
    );
    return { range, leave: () => gone.abort() };
  };
  const wholeTrack = Buffer.alloc(liveShape.totalBytes - LEAD, 7);
  return { ask, started, streams, wholeTrack };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('seekable mp3: the silence in front is whole frames, and only for a played track', () => {
  assert.equal(shape.lead.length, 0);
  assert.equal(liveShape.totalBytes, shape.totalBytes + LEAD);
  assert.equal(LEAD, Math.floor(12 * liveShape.frameBytes));
  assert.deepEqual([...liveShape.lead.subarray(0, 2)], [0xff, 0xfb]);
});

test('seekable mp3: the next track waits with silence until the one playing is over', async () => {
  const { ask, started, streams, wholeTrack } = playedOneAtATime();
  const first = ask('a');
  await pause(5);
  streams.get('a@0')!.write(wholeTrack.subarray(0, 5000));
  assert.ok((await first.range).ok);
  const next = await ask('b').range;
  assert.ok(next.ok, 'answered before it has any audio');
  const got: Buffer[] = [];
  const reading = (async () => {
    for await (const piece of next.read()) got.push(Buffer.from(piece));
  })();
  await pause(40);
  const early = Buffer.concat(got);
  assert.ok(early.length > LEAD / 2 && early.length < LEAD, `${early.length} bytes, and still coming`);
  assert.deepEqual(started, ['a@0']);
  streams.get('a@0')!.end(wholeTrack.subarray(5000));
  await pause(20);
  assert.deepEqual(started, ['a@0', 'end a@0', 'b@0']);
  streams.get('b@0')!.end(wholeTrack);
  await reading;
  const all = Buffer.concat(got);
  assert.equal(all.length, liveShape.totalBytes);
  assert.deepEqual(all.subarray(0, LEAD), liveShape.lead);
  assert.equal(all[LEAD], 7);
  first.leave();
});

test('seekable mp3: a skipped track gives way to the one that waits, though its audio keeps coming', async () => {
  const { ask, started, streams, wholeTrack } = playedOneAtATime({ ms: 5000, wholeMs: 5000, giveWayMs: 30 });
  const first = ask('a');
  await pause(5);
  const next = ask('b');
  await next.range;
  const more = setInterval(() => streams.get('a@0')!.write(wholeTrack.subarray(0, 100)), 5);
  first.leave();
  await pause(80);
  clearInterval(more);
  assert.deepEqual(started, ['a@0', 'end a@0', 'b@0']);
  next.leave();
});

test('seekable mp3: a track nobody listens to any more is let go of', async () => {
  const { ask, started, streams, wholeTrack } = playedOneAtATime();
  const only = ask('a');
  await pause(5);
  const more = setInterval(() => streams.get('a@0')!.write(wholeTrack.subarray(0, 100)), 5);
  only.leave();
  await pause(120);
  clearInterval(more);
  assert.deepEqual(started, ['a@0', 'end a@0']);
});

test('seekable mp3: a jump within the playing track goes before the one that waits', async () => {
  const { ask, started, streams, wholeTrack } = playedOneAtATime();
  const first = ask('a');
  await pause(5);
  const next = ask('b');
  await next.range;
  first.leave();
  const jumped = ask('a', LEAD + Math.round((40 / shape.frameSec) * shape.frameBytes));
  await pause(60);
  assert.deepEqual([...started].sort(), ['a@0', 'a@40', 'end a@0']);
  streams.get('a@40')!.end(wholeTrack);
  await pause(20);
  assert.equal(started.at(-1), 'b@0');
  jumped.leave();
  next.leave();
});

test('seekable mp3: someone else is not kept waiting, but told by the service', async () => {
  const { ask, started } = playedOneAtATime();
  const first = ask('a');
  await pause(5);
  const other = ask('b', 0, 'tablet');
  await pause(5);
  assert.deepEqual(started, ['a@0', 'b@0'], 'the service itself refuses it when the account is the same');
  first.leave();
  other.leave();
});
