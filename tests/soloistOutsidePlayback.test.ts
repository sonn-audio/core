import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { SoloistOutsidePlayback } from '../src/adapters/inputs/spotify/soloist/soloistOutsidePlayback';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';
import type { ConfigPort } from '../src/ports/ConfigPort';

// Spotify for an app or a renderer: a run of its own, which never stops a room and gives way to one.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(options: { takeOver?: boolean; startMs?: number } = {}) {
  const config = {
    content: { spotify: { soloist: { apiKey: 'spak_test', takeOver: options.takeOver } } },
    zones: [{ id: 5, name: 'Kitchen' }],
  };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  service.readiness = async () => ({ ready: true });
  service.markPlayed = () => undefined;
  service.deviceIdIn = async () => null;
  const told: string[] = [];
  service.controller = { transport: (zoneId: number, command: string) => told.push(`${zoneId}:${command}`) };
  const streams = new Map<number, PassThrough>();
  const removed: number[] = [];
  // Set on the card itself: what plays outside the rooms holds the same one.
  Object.assign(service.audio, {
    ensure: async () => true,
    forgetSpec: () => undefined,
    discardPending: () => undefined,
    childEnv: async () => ({}),
    waitForSpec: () => sleep(5),
    specFor: () => ({ format: 's24le', rate: 44100, channels: 2 }),
    takeStream: (id: number) => {
      const stream = new PassThrough();
      streams.set(id, stream);
      return stream;
    },
    endStream: (id: number) => streams.get(id)?.end(),
    remove: async (id: number) => void removed.push(id),
  });
  service.outside.handoverWaitMs = 60;

  const runs: Array<{ uri: string; id: number; end(reason: string): void; stopped: boolean }> = [];
  const original = SoloistTrackRun.start;
  (SoloistTrackRun as any).start = async (params: any) => {
    await sleep(options.startMs ?? 1);
    const run = {
      uri: params.uri,
      id: params.zoneId,
      accountId: params.accountId,
      stopped: false,
      gone: new Promise(() => undefined),
      stop: async () => {
        run.stopped = true;
      },
      end: (reason: string) => params.onEnd({ reason }),
    };
    runs.push(run);
    return { ok: true, run };
  };
  return {
    service,
    streams,
    removed,
    runs,
    told,
    restore: () => ((SoloistTrackRun as any).start = original),
    room: (uri = 'spotify:track:room', account = 'anna') => service.getPlaybackSource(5, uri, 0, account),
    outside: (gone = new AbortController(), uri = 'spotify:track:app', account = 'anna') =>
      service.openOutsideTrack(uri, account, gone.signal),
  };
}

async function withHarness(
  options: Parameters<typeof harness>[0],
  body: (h: ReturnType<typeof harness>) => Promise<void>,
): Promise<void> {
  const h = harness(options);
  try {
    await body(h);
  } finally {
    h.restore();
  }
}

test('spotify outside the rooms: a track plays on a card that is no zone, and is let go with the listener', async () => {
  await withHarness({}, async (h) => {
    const gone = new AbortController();
    const track = await h.outside(gone);
    assert.equal(track.ok, true);
    assert.equal(track.source.kind, 'pipe');
    assert.ok(h.runs[0]!.id < 0);
    gone.abort();
    await sleep(1);
    assert.equal(h.runs[0]!.stopped, true);
    assert.deepEqual(h.removed, [h.runs[0]!.id]);
    assert.equal(h.service.outside.holds('anna'), false);
  });
});

test('spotify outside the rooms: the stream ends when the track does', async () => {
  await withHarness({}, async (h) => {
    await h.outside();
    const run = h.runs[0]!;
    run.end('ended');
    assert.equal(h.streams.get(run.id)!.writableEnded, true);
    assert.equal((await h.outside()).ok, true, 'and the next track starts');
  });
});

test('spotify outside the rooms: refused while a room plays on the account, which plays on', async () => {
  await withHarness({}, async (h) => {
    assert.ok(await h.room());
    const refused = await h.outside();
    assert.equal(refused.reason, 'room_playing');
    assert.match(refused.message, /Kitchen/);
    assert.equal(h.runs.length, 1, 'nothing was started');
    assert.equal(h.runs[0]!.stopped, false);
    assert.deepEqual(h.told, []);
    assert.equal((await h.outside(undefined, undefined, 'bert')).ok, true, 'another account is free');
  });
});

test('spotify outside the rooms: refused between two tracks of a room, free once the room stops', async () => {
  await withHarness({}, async (h) => {
    await h.room();
    h.runs[0]!.end('ended');
    assert.equal((await h.outside()).reason, 'room_playing', 'the room still hears the end of its track');
    await h.service.stopZone(5);
    assert.equal((await h.outside()).ok, true);
  });
});

test('spotify outside the rooms: a room starting at the same moment is not overtaken', async () => {
  await withHarness({ startMs: 20 }, async (h) => {
    const [room, outside] = await Promise.all([h.room(), h.outside()]);
    assert.ok(room);
    assert.equal(outside.reason, 'room_playing');
    assert.equal(h.runs[0]!.stopped, false);
  });
});

test('spotify outside the rooms: a room takes the account, with or without taking over', async () => {
  for (const takeOver of [true, false]) {
    await withHarness({ takeOver }, async (h) => {
      h.service.setPlaybackLookup(async () => ({ isPlaying: false, deviceId: 'x', deviceName: 'x' }));
      await h.outside();
      h.service.setPlaybackLookup(async () => ({ isPlaying: true, deviceId: 'x', deviceName: 'Sonn Outside' }));
      assert.ok(await h.room());
      assert.equal(h.runs[0]!.stopped, true);
      assert.equal(h.streams.get(h.runs[0]!.id)!.writableEnded, true, 'its request ends');
      assert.equal(h.runs[1]!.stopped, false);
    });
  }
});

test('spotify outside the rooms: a room driven from the spotify app is left alone', async () => {
  await withHarness({}, async (h) => {
    h.service.runners.set(5, { owner: 'connect', paused: false, track: null });
    const playing = (deviceName: string, isPlaying = true) =>
      h.service.setPlaybackLookup(async () => ({ isPlaying, deviceId: 'x', deviceName }));
    playing('kitchen');
    assert.equal((await h.outside()).reason, 'room_playing');
    h.service.setPlaybackLookup(async () => {
      throw new Error('no answer');
    });
    assert.equal((await h.outside()).reason, 'room_playing', 'no answer counts as playing there');
    playing('kitchen', false);
    const gone = new AbortController();
    assert.equal((await h.outside(gone)).ok, true, 'paused in the app');
    gone.abort();
    playing('Some phone');
    assert.equal((await h.outside()).ok, true, 'the room is on another account');
  });
});

test('spotify outside the rooms: with taking over off, a phone is left alone too', async () => {
  await withHarness({ takeOver: false }, async (h) => {
    h.service.setPlaybackLookup(async () => ({ isPlaying: true, deviceId: 'x', deviceName: 'Phone' }));
    const refused = await h.outside();
    assert.equal(refused.reason, 'elsewhere');
    assert.match(refused.message, /Phone/);
  });
});

test('spotify outside the rooms: asking ahead does not cut off what plays; a skip gets its track', async () => {
  await withHarness({}, async (h) => {
    const first = new AbortController();
    await h.outside(first);
    assert.equal((await h.outside()).reason, 'other_listener');
    assert.equal(h.runs[0]!.stopped, false);
    const next = h.outside();
    await sleep(10);
    first.abort();
    assert.equal((await next).ok, true);
  });
});

test('spotify outside the rooms: a listener that leaves during the start leaves nothing behind', async () => {
  await withHarness({ startMs: 20 }, async (h) => {
    const gone = new AbortController();
    const opening = h.outside(gone);
    await sleep(5);
    gone.abort();
    assert.equal((await opening).ok, false);
    await sleep(1);
    assert.equal(h.runs[0]!.stopped, true);
    assert.equal(h.service.outside.holds('anna'), false);
    assert.equal(h.service.outside.ids.size, 0);
  });
});

test('spotify outside the rooms: switching spotify off ends the track', async () => {
  await withHarness({}, async (h) => {
    await h.outside();
    h.service.outside.releaseAll();
    assert.equal(h.runs[0]!.stopped, true);
    assert.ok(h.service.outside instanceof SoloistOutsidePlayback);
  });
});
