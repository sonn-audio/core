import type { PlaybackMetadata, PlaybackSession } from '@/ports/types/playback';
import type { ZoneAudioHelpers } from '@/application/zones/internal/zoneAudioHelpers';
import type { QueueAuthority, ZoneContext } from '@/application/zones/internal/zoneTypes';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { QueueItem } from '@/ports/types/queueTypes';
import type { ZoneOutput } from '@/ports/OutputsTypes';
import { buildQueueItemPlaybackPatch } from '@/application/zones/playback/patchBuilder';
import { refusedForEveryTrack } from '@/application/zones/playback/playbackFailure';

type QueueTransitionCoordinator = {
  getZone: (zoneId: number) => ZoneContext | undefined;
  isLocalQueueAuthority: (authority: QueueAuthority | undefined | null) => boolean;
  startQueuePlayback: (
    ctx: ZoneContext,
    audiopath: string,
    metadata?: PlaybackMetadata,
    options?: { startAtSec?: number },
  ) => Promise<PlaybackSession | null>;
  prefetchPlaybackSource?: (ctx: ZoneContext, audiopath: string) => void;
  applyPatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  dispatchOutputs: (
    ctx: ZoneContext,
    outputs: ZoneOutput[],
    action: 'play' | 'pause' | 'resume' | 'stop',
    payload: PlaybackSession | null | undefined,
  ) => void;
  recentsRecord: (zoneId: number, item: QueueItem) => Promise<void>;
  audioHelpers: ZoneAudioHelpers;
  /** A queue at its end asks whether it is to go on: true once something stands behind the last track. */
  continueQueue?: (ctx: ZoneContext) => Promise<boolean>;
};

/** How many queue items in a row may fail to start before a walk gives up (#483). */
export const MAX_UNPLAYABLE_IN_A_ROW = 3;

export async function stepQueueAsync(args: {
  coordinator: QueueTransitionCoordinator;
  zoneId: number;
  delta: number;
}): Promise<void> {
  const { coordinator, zoneId, delta } = args;
  const ctx = coordinator.getZone(zoneId);
  if (!ctx || ctx.queue.items.length === 0) {
    return;
  }
  if (!coordinator.isLocalQueueAuthority(ctx.queue.authority)) {
    return;
  }
  ctx.queueHeld = false;

  if (ctx.queueController.step(delta) < 0) {
    return;
  }

  // A track that will not start (one Apple has pulled from the storefront) is stepped past in the
  // direction pressed, as the end of a track already does, instead of leaving the zone stopped on
  // it (#503). Bounded like the walk of a fresh pick: three in a row says more about the source.
  const stopsAtStart = ctx.stopCount ?? 0;
  let failedInARow = 0;
  for (;;) {
    const item = ctx.queueController.current();
    if (!item) {
      return;
    }
    coordinator.prefetchPlaybackSource?.(ctx, item.audiopath);
    const attemptedAt = Date.now();
    const session = await coordinator.startQueuePlayback(ctx, item.audiopath, {
      title: item.title,
      artist: item.artist,
      album: item.album,
      coverurl: item.coverurl,
      audiopath: item.audiopath,
      duration: item.duration,
      station: item.station,
      isRadio: coordinator.audioHelpers.isRadioAudiopath(item.audiopath, item.audiotype),
    });
    if (session) {
      const basePatch = buildQueueItemPlaybackPatch(
        ctx,
        item,
        ctx.queueController.currentIndex(),
        coordinator.audioHelpers,
      );
      coordinator.applyPatch(zoneId, {
        ...basePatch,
        mode: 'play',
        clientState: 'on',
        power: 'on',
        duration: typeof item.duration === 'number' ? Math.max(0, Math.round(item.duration)) : undefined,
        queueAuthority: ctx.queue.authority,
        time: 0,
      });
      return;
    }
    // Not when the zone went on to something else while this one was starting, or was stopped.
    if (ctx.queueController.current()?.audiopath !== item.audiopath || (ctx.stopCount ?? 0) !== stopsAtStart) {
      return;
    }
    failedInARow += 1;
    if (
      refusedForEveryTrack(ctx, attemptedAt) ||
      failedInARow >= MAX_UNPLAYABLE_IN_A_ROW ||
      ctx.queueController.step(delta) < 0
    ) {
      return;
    }
  }
}

export async function handleEndOfTrack(args: {
  coordinator: QueueTransitionCoordinator;
  ctx: ZoneContext;
}): Promise<void> {
  const { coordinator, ctx } = args;
  // Starting the next track can take a while (a Spotify start waits on its engine), and the zone
  // does not wait with it: whatever starts playing meanwhile, a seek or a track picked in the app,
  // is newer than this advance (#467).
  const advanceStartedAt = Date.now();
  const newerPlayback = (): boolean => {
    const current = ctx.player.getSession();
    return Boolean(current && current.state !== 'stopped' && (current.playbackStartedAt ?? 0) >= advanceStartedAt);
  };

  // Stop at a real end-of-track (nothing more to play), keeping the just-ended
  // track's duration in the stopped state. buildStoppedPatch zeroes duration,
  // and the Loxone app renders a stopped zone with duration 0 as a "LIVE" bar.
  // Capture the duration before stop() (which resets it via buildStoppedPatch).
  const stopAtEnd = (reason: string): void => {
    const endedDuration = Math.max(0, Math.round(ctx.state.duration ?? 0));
    const stopped = ctx.player.stop(reason);
    coordinator.dispatchOutputs(ctx, ctx.outputs, 'stop', stopped);
    if (endedDuration > 0) {
      coordinator.applyPatch(ctx.id, { duration: endedDuration });
    }
  };

  const queueSize = ctx.queue.items.length;
  if (queueSize === 0) {
    stopAtEnd('queue_empty');
    return;
  }

  if (!coordinator.isLocalQueueAuthority(ctx.queue.authority)) {
    return;
  }

  let nextIndex = ctx.queueController.nextIndex();
  if (nextIndex < 0 && (await coordinator.continueQueue?.(ctx))) {
    if (newerPlayback()) {
      return;
    }
    nextIndex = ctx.queueController.nextIndex();
  }
  if (nextIndex < 0) {
    stopAtEnd('queue_end');
    return;
  }

  // Walk forward until a track actually starts, skipping past unplayable ones (e.g. a track Apple
  // pulled from the storefront) instead of stopping the zone dead. `visited` bounds the walk so
  // repeat-one/repeat-all can't loop forever, and we dispatch a single stop only once exhausted.
  const visited = new Set<number>();
  let attemptedStart = false;
  while (nextIndex >= 0 && !visited.has(nextIndex)) {
    visited.add(nextIndex);
    ctx.queueController.setCurrentIndex(nextIndex);
    const next = ctx.queueController.current();
    if (!next) {
      stopAtEnd('queue_invalid_next');
      return;
    }
    const session = await coordinator.startQueuePlayback(ctx, next.audiopath, {
      title: next.title,
      artist: next.artist,
      album: next.album,
      coverurl: next.coverurl,
      audiopath: next.audiopath,
      duration: next.duration,
      station: next.station,
    });
    attemptedStart = true;
    if (session) {
      const basePatch = buildQueueItemPlaybackPatch(
        ctx,
        next,
        ctx.queueController.currentIndex(),
        coordinator.audioHelpers,
      );
      coordinator.applyPatch(ctx.id, {
        ...basePatch,
        mode: 'play',
        clientState: 'on',
        power: 'on',
        time: 0,
      });
      void coordinator.recentsRecord(ctx.id, next);
      return;
    }
    if (newerPlayback()) {
      // Stopping now would stop that newer playback, not the track that ended: the zone heard a
      // track it had just picked cut off by "Couldn't play next track", a minute later (#467).
      return;
    }
    nextIndex = ctx.queueController.nextIndex();
  }

  // No track in the queue could be started. Preserve the distinct stop reason: a genuine start
  // attempt that failed is queue_next_failed, otherwise we simply ran off the end.
  stopAtEnd(attemptedStart ? 'queue_next_failed' : 'queue_end');
}
