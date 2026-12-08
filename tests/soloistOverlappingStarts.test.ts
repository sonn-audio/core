import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';
import type { ConfigPort } from '../src/ports/ConfigPort';

// A presence start sends a play and a room favorite 2 ms apart. The play resumed the zone's queue
// and the favorite started its own, both on the account's store at once: the second engine was
// refused the store, and the room showed "could not be played" over music that played (#466).

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness() {
  const config = { content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 16, name: 'WC' }] };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  service.readiness = async () => ({ ready: true });
  service.releaseAccount = async () => undefined;
  service.controller = { transport: () => undefined };
  service.audio = {
    ensure: async () => true,
    forgetSpec: () => undefined,
    discardPending: () => undefined,
    childEnv: async () => ({}),
    waitForSpec: () => sleep(40),
  };
  service.openAudio = () => ({ stream: {}, source: { kind: 'pipe' } });
  let starting = 0;
  let mostAtOnce = 0;
  const startedAt: number[] = [];
  const stopped: string[] = [];
  const original = SoloistTrackRun.start;
  (SoloistTrackRun as any).start = async (params: any) => {
    startedAt.push(Date.now());
    starting += 1;
    mostAtOnce = Math.max(mostAtOnce, starting);
    await sleep(20);
    starting -= 1;
    return {
      ok: true,
      run: {
        uri: params.uri,
        gone: new Promise(() => undefined),
        stop: async () => {
          stopped.push(params.uri);
        },
      },
    };
  };
  const restore = () => ((SoloistTrackRun as any).start = original);
  const play = (uri: string) => service.getPlaybackSource(16, uri, 0, 'anna');
  return { service, play, mostAtOnce: () => mostAtOnce, startedAt, stopped, restore };
}

test('two starts on one account take turns, and the later one is what plays (#466)', async () => {
  const h = harness();
  try {
    const resumed = h.play('spotify:track:one');
    const favorite = h.play('spotify:track:one');
    const [first, second] = await Promise.all([resumed, favorite]);
    assert.equal(h.mostAtOnce(), 1, 'one engine starts on the store at a time');
    assert.equal(first, null, 'the earlier start was put down by the later one');
    assert.ok(second, 'the later start plays');
  } finally {
    h.restore();
  }
});

test('a start after one that has finished starting does not wait for its stream', async () => {
  const h = harness();
  try {
    const firstTrack = h.play('spotify:track:one');
    await sleep(25);
    const asked = Date.now();
    assert.ok(await h.play('spotify:track:two'));
    assert.ok(h.startedAt[1]! - asked < 15, 'the second engine started without sitting out the first stream wait');
    assert.equal(await firstTrack, null);
  } finally {
    h.restore();
  }
});

test('a room stopped while its track is starting does not get that run afterwards (#479)', async () => {
  const h = harness();
  try {
    const starting = h.play('spotify:track:one');
    await sleep(5);
    // The room goes to a radio station: the Spotify session is stopped while the engine starts.
    await h.service.stopZone(16, 'switch_to_queue');
    assert.equal(await starting, null, 'the start gives up');
    assert.deepEqual(h.stopped, ['spotify:track:one'], 'and its run is put down');
    assert.equal(h.service.trackRunFor(16), null, 'nothing is left registered on the room');
  } finally {
    h.restore();
  }
});

test('starts that a later one overtook while waiting their turn start no engine (#457)', async () => {
  const h = harness();
  try {
    const first = h.play('spotify:track:one');
    await sleep(5);
    const later = ['two', 'three', 'four'].map((uri) => h.play(`spotify:track:${uri}`));
    const results = await Promise.all([first, ...later]);
    assert.equal(h.startedAt.length, 2, 'the one under way and the latest; the two between are skipped');
    assert.deepEqual(
      results.map((r) => Boolean(r)),
      [false, false, false, true],
      'only the latest plays',
    );
  } finally {
    h.restore();
  }
});
