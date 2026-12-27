import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import type { ConfigPort } from '../src/ports/ConfigPort';

// A build switch, a rename and a quality change all stop a room's daemon and start it again. A
// daemon that had signed in took about 2 s to let go of its store, its replacement was started
// within milliseconds, was refused the store and exited, and the room dropped out of the Spotify
// app while the log said every room had restarted (#517).

function harness(exitAfterMs: number, starts: (zoneId: number) => boolean) {
  const config = { content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [] };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  service.watchForBuilds = () => undefined;
  service.audio = { discardPending: () => undefined };
  const exited = new Set<number>();
  const startedWhileOldRan: number[] = [];
  const started: number[] = [];
  for (const zoneId of [1, 2]) {
    let resolveDone: (code: number) => void = () => undefined;
    const done = new Promise<number>((resolve) => {
      resolveDone = resolve;
    });
    service.runners.set(zoneId, {
      owner: 'idle',
      track: null,
      stream: null,
      ws: { close: () => undefined },
      handle: {
        done,
        stop: () => {
          setTimeout(() => {
            exited.add(zoneId);
            resolveDone(0);
          }, exitAfterMs);
        },
      },
    });
  }
  service.startRunner = async (zoneId: number) => {
    started.push(zoneId);
    if (!exited.has(zoneId)) {
      startedWhileOldRan.push(zoneId);
    }
    const runner = starts(zoneId) ? { zoneId } : null;
    if (runner) {
      service.runners.set(zoneId, runner);
    }
    return runner;
  };
  const infos: string[] = [];
  const warns: Array<{ message: string; meta: any }> = [];
  service.log = {
    info: (message: string) => infos.push(message),
    warn: (message: string, meta: unknown) => warns.push({ message, meta }),
    debug: () => undefined,
    error: () => undefined,
  };
  return { service, started, startedWhileOldRan, infos, warns };
}

test('a build switch starts a room\'s new daemon only once its old one has exited (#517)', async () => {
  const h = harness(60, () => true);
  await h.service.adoptNewBuild();
  assert.deepEqual(h.started, [1, 2]);
  assert.deepEqual(h.startedWhileOldRan, [], 'no replacement raced the process holding its store');
  assert.ok(h.infos.includes('rooms restarted on the new soloist build'));
  assert.deepEqual(h.warns, []);
});

test('a room that did not come back on the new build is a warning, not a success (#517)', async () => {
  const h = harness(0, (zoneId) => zoneId !== 2);
  await h.service.adoptNewBuild();
  assert.ok(!h.infos.includes('rooms restarted on the new soloist build'));
  const warning = h.warns.find((w) => w.message === 'not every room came back on the new soloist build');
  assert.ok(warning, 'the failed room is reported');
  assert.deepEqual(warning.meta.failed, [2]);
});

test('a renamed room starts again only once its old daemon has exited (#517)', async () => {
  const h = harness(60, () => true);
  await h.service.renameZone(1, 'Kitchen');
  assert.deepEqual(h.started, [1]);
  assert.deepEqual(h.startedWhileOldRan, []);
  assert.deepEqual(h.warns, []);
});

test('a renamed room that did not come back is a warning (#517)', async () => {
  const h = harness(0, () => false);
  await h.service.renameZone(1, 'Kitchen');
  const warning = h.warns.find((w) => w.message === 'a renamed room did not come back in the spotify app');
  assert.ok(warning);
  assert.equal(warning.meta.zoneId, 1);
});

test('the rooms a quality change dropped start again only once their daemons have exited (#517)', async () => {
  const h = harness(60, () => true);
  h.service.dropForSettingsChange();
  await h.service.syncZones([1, 2]);
  assert.deepEqual(h.started, [1, 2]);
  assert.deepEqual(h.startedWhileOldRan, []);
});

test('an old daemon that does not exit holds its room back only for a while (#517)', async () => {
  const h = harness(0, () => true);
  h.service.runners.get(1).handle = { done: new Promise(() => undefined), stop: () => undefined };
  const timers: Array<() => void> = [];
  const realSetTimeout = global.setTimeout;
  // The exit wait is the one timer longer than a few seconds; fire it at once.
  (global as any).setTimeout = (fn: () => void, ms: number) =>
    ms >= 5000 ? (timers.push(fn), realSetTimeout(() => undefined, 0)) : realSetTimeout(fn, ms);
  try {
    const renamed = h.service.renameZone(1, 'Kitchen');
    for (const fire of timers) {
      fire();
    }
    await renamed;
  } finally {
    (global as any).setTimeout = realSetTimeout;
  }
  assert.deepEqual(h.started, [1], 'the room was started anyway');
  assert.ok(h.warns.some((w) => w.message === 'a room\'s old soloist did not exit in time; starting the new one anyway'));
});
