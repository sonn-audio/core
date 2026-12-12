import assert from 'node:assert/strict';
import { test } from './testHarness';
import { stepQueueAsync } from '../src/application/zones/playback/queueTransitions';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import type { PlaybackSession } from '../src/ports/types/playback';

function stepHarness(count: number, startIndex: number, playable: (audiopath: string) => boolean) {
  const queue = {
    items: Array.from({ length: count }, (_, i) => ({ title: `T${i}`, audiopath: `applemusic:track:${i}`, unique_id: `id-${i}` })) as any[],
    shuffle: false,
    repeat: 0,
    currentIndex: startIndex,
    authority: 'local',
  };
  const ctx = {
    id: 1,
    name: 'Werkkamer',
    state: { title: '' },
    queue,
    queueController: new PlaybackQueueNavigator(queue),
    stopCount: 0,
  } as any;
  const tried: string[] = [];
  const patches: any[] = [];
  const coordinator = {
    getZone: () => ctx,
    isLocalQueueAuthority: () => true,
    startQueuePlayback: async (_ctx: unknown, audiopath: string) => {
      tried.push(audiopath);
      return playable(audiopath) ? ({} as PlaybackSession) : null;
    },
    applyPatch: (_zoneId: number, patch: unknown) => patches.push(patch),
    dispatchOutputs: () => {},
    recentsRecord: async () => {},
    audioHelpers: {
      isRadioAudiopath: () => false,
      getStateAudiotype: () => null,
      resolveSourceName: () => '',
      getStateFileType: () => 0,
    },
  } as any;
  return { ctx, coordinator, tried, patches };
}

test('next steps past a track that will not start (#503)', async () => {
  const { ctx, coordinator, tried, patches } = stepHarness(5, 0, (p) => p !== 'applemusic:track:1');
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.deepEqual(tried, ['applemusic:track:1', 'applemusic:track:2']);
  assert.equal(ctx.queueController.currentIndex(), 2);
  assert.equal(patches.at(-1)?.title, 'T2');
});

test('previous steps back past a track that will not start (#503)', async () => {
  const { ctx, coordinator, tried } = stepHarness(5, 3, (p) => p !== 'applemusic:track:2');
  await stepQueueAsync({ coordinator, zoneId: 1, delta: -1 });
  assert.deepEqual(tried, ['applemusic:track:2', 'applemusic:track:1']);
  assert.equal(ctx.queueController.currentIndex(), 1);
});

test('a step past tracks that will not start gives up after three in a row (#503)', async () => {
  const { coordinator, tried } = stepHarness(8, 0, () => false);
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.equal(tried.length, 3, tried.join(', '));
});

test('a stop while a stepped-to track is starting ends the walk (#503)', async () => {
  const { ctx, coordinator, tried } = stepHarness(5, 0, () => false);
  const start = coordinator.startQueuePlayback;
  coordinator.startQueuePlayback = async (c: unknown, p: string) => {
    ctx.stopCount += 1;
    return start(c, p);
  };
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.deepEqual(tried, ['applemusic:track:1']);
});

test('a step refused because Spotify plays on another device ends at the first track', async () => {
  // Taking over switched off: the next track would be refused for the same reason.
  const { ctx, coordinator, tried } = stepHarness(5, 0, () => false);
  const start = coordinator.startQueuePlayback;
  coordinator.startQueuePlayback = async (c: unknown, p: string) => {
    ctx.lastPlaybackErrorAt = Date.now();
    ctx.lastPlaybackErrorReason = "spotify playing on Anna's iPhone";
    return start(c, p);
  };
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.deepEqual(tried, ['applemusic:track:1']);
});
