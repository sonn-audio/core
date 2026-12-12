import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { SoloistTrackRun, type TrackRunEnd } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';
import type { ConfigPort } from '../src/ports/ConfigPort';

// Between two Spotify tracks of a room's own queue, the next run was only started once the zone
// clock had reached the end of the first: its length plus the output's latency. Measured on
// AirPlay, three seconds without sound, of which starting the run took a third. The account is free
// as soon as the run has exited, while the room is still hearing the last of the track, so the next
// run starts there and plays on into the stream the engine is already reading.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SPEC = { format: 's24le', channels: 2, rate: 44100 };

type FakeRun = {
  uri: string;
  accountId: string;
  alive: boolean;
  ending: Promise<TrackRunEnd>;
  gone: Promise<void>;
  exited: () => Promise<void>;
  stop: (reason?: TrackRunEnd['reason']) => Promise<void>;
  /** The engine finishing on its own, the way a played-out track does. */
  end: (reason: TrackRunEnd['reason']) => void;
};

function fakeRun(uri: string, accountId: string, onEnd: (end: TrackRunEnd) => void): FakeRun {
  let settle: (end: TrackRunEnd) => void = () => undefined;
  const run: FakeRun = {
    uri,
    accountId,
    alive: true,
    ending: new Promise<TrackRunEnd>((resolve) => {
      settle = resolve;
    }),
    gone: new Promise<void>(() => undefined),
    exited: async () => undefined,
    stop: async (reason = 'stopped') => run.end(reason),
    end: (reason) => {
      if (!run.alive) return;
      run.alive = false;
      const end = { reason } as TrackRunEnd;
      settle(end);
      onEnd(end);
    },
  };
  return run;
}

function harness(options: { nextSpec?: typeof SPEC; startMs?: number } = {}) {
  const config = { content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 16, name: 'WC' }] };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  const calls: string[] = [];
  const stream = { id: 'the stream the engine reads' };
  service.readiness = async () => ({ ready: true });
  service.controller = { transport: (_zone: number, action: string) => calls.push(`transport:${action}`) };
  service.audio = {
    ensure: async () => true,
    childEnv: async () => ({}),
    forgetSpec: () => undefined,
    discardPending: () => calls.push('discard'),
    holdStream: () => {
      calls.push('hold');
      return stream;
    },
    carryOn: (_zone: number, held: unknown) => {
      calls.push(held === stream ? 'carryOn' : 'carryOn:other');
      return true;
    },
    takeStream: () => {
      calls.push('takeStream');
      return {};
    },
    waitForSpec: async () => options.nextSpec ?? SPEC,
    specFor: () => options.nextSpec ?? SPEC,
  };
  // The track the room is playing: a run of this queue, its stream handed over as SPEC.
  const current = fakeRun('spotify:track:one', 'anna', (end) =>
    service.onTrackEnded(16, 'spotify:track:one', end),
  );
  service.orphanRuns.set(16, current);
  service.streamSpecs.set(16, SPEC);

  const started: string[] = [];
  const runs = new Map<string, FakeRun>();
  const original = SoloistTrackRun.start;
  (SoloistTrackRun as any).start = async (params: any) => {
    started.push(params.uri);
    await sleep(options.startMs ?? 5);
    const run = fakeRun(params.uri, params.accountId, params.onEnd);
    runs.set(params.uri, run);
    return { ok: true, run };
  };
  const restore = () => ((SoloistTrackRun as any).start = original);
  const lineUp = () => service.lineUpNext(16, 'spotify:track:two', 'anna');
  return { service, calls, current, started, runs, restore, lineUp };
}

test('the next spotify track plays on in the stream once the current one has played out', async () => {
  const h = harness();
  try {
    const lined = h.lineUp();
    await sleep(20);
    assert.deepEqual(h.started, [], 'nothing starts while the current track still plays');

    h.current.end('ended');
    const result = await lined;
    assert.ok(result, 'the next track came on');
    assert.ok(result.gapMs >= 0 && result.gapMs < 1000, `the gap is the start of one run, was ${result.gapMs} ms`);
    assert.deepEqual(h.started, ['spotify:track:two']);
    assert.deepEqual(h.calls, ['hold', 'carryOn'], 'the same stream, held and given back; no new one taken');
    assert.equal(h.service.trackRunFor(16)?.uri, 'spotify:track:two', 'and the run is the room’s now');
  } finally {
    h.restore();
  }
});

test('a track that did not play out is not followed on', async () => {
  for (const reason of ['taken', 'released', 'failed'] as const) {
    const h = harness();
    try {
      const lined = h.lineUp();
      h.current.end(reason);
      assert.equal(await lined, null, `after "${reason}"`);
      assert.deepEqual(h.started, [], `nothing started after "${reason}"`);
      assert.ok(!h.calls.includes('hold'), `the stream was left alone after "${reason}"`);
    } finally {
      h.restore();
    }
  }
});

test('a stop while the current track plays cancels the line-up', async () => {
  const h = harness();
  try {
    const lined = h.lineUp();
    await h.service.stopZone(16, 'stop');
    assert.equal(await lined, null);
    assert.deepEqual(h.started, []);
  } finally {
    h.restore();
  }
});

test('a next track in another format is not joined on, and its run is put down', async () => {
  // Read as the stream's format, float would be noise.
  const h = harness({ nextSpec: { format: 'f32le', channels: 2, rate: 44100 } });
  try {
    const lined = h.lineUp();
    h.current.end('ended');
    assert.equal(await lined, null);
    assert.ok(!h.calls.includes('carryOn'), 'none of it went into the stream');
    assert.equal(h.runs.get('spotify:track:two')?.alive, false, 'the run is put down');
    assert.equal(h.service.trackRunFor(16), null, 'and nothing is left on the room');
  } finally {
    h.restore();
  }
});

test('a line-up dropped while its run starts puts that run down', async () => {
  const h = harness({ startMs: 40 });
  try {
    const lined = h.lineUp();
    h.current.end('ended');
    await sleep(10);
    h.service.dropLineUp(16);
    assert.equal(await lined, null);
    assert.equal(h.runs.get('spotify:track:two')?.alive, false);
    assert.ok(!h.calls.includes('carryOn'));
    assert.ok(!h.calls.some((call) => call.startsWith('transport')), 'the room is not told to stop');
  } finally {
    h.restore();
  }
});

test('a line-up does not take the account from another room', async () => {
  const h = harness();
  try {
    // The listener started the same account in another room meanwhile.
    h.service.orphanRuns.set(17, fakeRun('spotify:track:other', 'anna', () => undefined));
    const lined = h.lineUp();
    h.current.end('ended');
    assert.equal(await lined, null);
    assert.deepEqual(h.started, []);
  } finally {
    h.restore();
  }
});
