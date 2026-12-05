import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';
import type { ConfigPort } from '../src/ports/ConfigPort';

// A track the account could not play was refused by the engine ("player error (22)"), and the run
// started straight after for the next track failed too ("player error (24)"), on a track that played
// when picked on its own. The queue lost the refused track and the good one behind it (#468).

type Outcome = 'plays' | 'refused' | 'no_start' | 'fails_later' | 'lets_go';

function harness(outcomes: Outcome[]) {
  const config = { content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 5, name: 'Kitchen' }] };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  const stops: number[] = [];
  service.readiness = async () => ({ ready: true });
  service.releaseAccount = async () => undefined;
  service.controller = { transport: (zoneId: number, action: string) => action === 'stop' && stops.push(zoneId) };
  service.audio = {
    ensure: async () => true,
    forgetSpec: () => undefined,
    discardPending: () => undefined,
    childEnv: async () => ({}),
    waitForSpec: () => new Promise((resolve) => setTimeout(resolve, 5)),
  };
  service.openAudio = () => ({ stream: {}, source: { kind: 'pipe' } });
  const tried: string[] = [];
  const original = SoloistTrackRun.start;
  (SoloistTrackRun as any).start = async (params: any) => {
    tried.push(params.uri);
    const outcome = outcomes.shift() ?? 'plays';
    if (outcome === 'no_start') return { ok: false, failure: 'no_start' };
    const run = { uri: params.uri, gone: new Promise(() => undefined), stop: () => undefined, alive: true };
    if (outcome === 'refused') setTimeout(() => params.onEnd({ reason: 'failed', detail: 'exit 1' }), 1);
    if (outcome === 'lets_go') {
      setTimeout(() => {
        run.alive = false;
        params.onEnd({ reason: 'released' });
      }, 30);
    }
    return { ok: true, run };
  };
  const restore = () => ((SoloistTrackRun as any).start = original);
  const play = (uri: string) => service.getPlaybackSource(5, uri, 0, 'anna');
  return { play, tried, stops, restore, service };
}

test('a track refused right after a refused track gets a second go, and plays (#468)', async () => {
  const h = harness(['refused', 'refused', 'plays']);
  try {
    assert.equal(await h.play('spotify:track:one'), null, 'the unavailable track is skipped');
    assert.ok(await h.play('spotify:track:two'), 'the next one plays on its second go');
    assert.deepEqual(h.tried, ['spotify:track:one', 'spotify:track:two', 'spotify:track:two']);
    assert.deepEqual(h.stops, [5], 'only the first refusal stopped the zone, not the go that was retried');
  } finally {
    h.restore();
  }
});

test('a refusal after a track that played gets no second go, and a second go is all a track gets', async () => {
  const h = harness(['plays', 'refused', 'refused', 'refused']);
  try {
    assert.ok(await h.play('spotify:track:one'));
    assert.equal(await h.play('spotify:track:two'), null);
    assert.equal(await h.play('spotify:track:three'), null);
    assert.deepEqual(h.tried, ['spotify:track:one', 'spotify:track:two', 'spotify:track:three', 'spotify:track:three']);
  } finally {
    h.restore();
  }
});

test('an engine that exits before it plays counts as refusing the track', async () => {
  const h = harness(['no_start', 'refused', 'plays']);
  try {
    assert.equal(await h.play('spotify:track:one'), null);
    assert.ok(await h.play('spotify:track:two'));
    assert.deepEqual(h.tried, ['spotify:track:one', 'spotify:track:two', 'spotify:track:two']);
  } finally {
    h.restore();
  }
});

test('a paused track whose run lets go leaves the zone paused, with nothing holding it (#479)', async () => {
  const h = harness(['lets_go']);
  try {
    assert.ok(await h.play('spotify:track:one'));
    assert.equal(h.service.holdsTrack(5), true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(h.stops, [], 'the zone is not stopped');
    assert.equal(h.service.holdsTrack(5), false, 'play starts the track again instead of resuming');
  } finally {
    h.restore();
  }
});
