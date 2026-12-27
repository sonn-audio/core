import type { ComponentLogger } from '@/shared/logging/logger';
import type { PlaybackService } from '@/application/playback/PlaybackService';
import type { PlaybackSession } from '@/ports/types/playback';
import type { SessionKey } from '@/ports/types/SessionKey';

export type EqualizerRestartSchedulerDeps = {
  getSession: (key: SessionKey) => PlaybackSession | undefined;
  playbackService: Pick<PlaybackService, 'hasSession' | 'restartZoneForEqualizer'>;
  getEqualizerBands: (key: SessionKey) => ReadonlyArray<number> | null;
  log: ComponentLogger;
};

const DEFAULT_DEBOUNCE_MS = 350;

/**
 * Debounces equalizer-driven engine restarts. Loxone App EQ slider drags
 * fire many band-change events in quick succession; without coalescing
 * we would tear down and respawn ffmpeg on every tick.
 */
export class EqualizerRestartScheduler {
  private readonly deps: EqualizerRestartSchedulerDeps;
  private readonly debounceMs: number;
  private readonly timers = new Map<number, NodeJS.Timeout>();

  constructor(deps: EqualizerRestartSchedulerDeps, debounceMs: number = DEFAULT_DEBOUNCE_MS) {
    this.deps = deps;
    this.debounceMs = debounceMs;
  }

  public schedule(key: SessionKey): void {
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.apply(key);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  private apply(key: SessionKey): void {
    const session = this.deps.getSession(key);
    if (!session || !session.playbackSource) {
      return;
    }
    if (!this.deps.playbackService.hasSession(key)) {
      return;
    }
    if (session.state !== 'playing') {
      return;
    }
    // Swap ffmpeg in-place so output subscribers (Squeezelite, Snapcast,
    // Cast, ...) stay attached. The standard PlaybackService.start path
    // calls stop({ discardSubscribers: true }) which destroys their
    // PassThrough streams and forces the user to press Play again.
    const bands = this.deps.getEqualizerBands(key);
    const resumeAtSec = resumePosition(session);
    this.deps.log.info('restarting audio engine to apply equalizer change', { zoneId: key, resumeAtSec });
    this.deps.playbackService.restartZoneForEqualizer(key, bands, resumeAtSec);
  }
}

/**
 * Where the respawned ffmpeg should pick the track up.
 *
 * A respawn re-runs the original command line, so without a position a track restarts from its
 * beginning — moving one EQ band would rewind the song. Only finite content qualifies: live radio has
 * no duration and an elapsed counter that only says how long it has been listened to, and seeking a
 * live URL to that offset is meaningless.
 */
function resumePosition(session: PlaybackSession): number | undefined {
  const kind = session.playbackSource?.kind;
  if (kind !== 'file' && kind !== 'url') {
    return undefined;
  }
  if (!(session.duration > 0)) {
    return undefined;
  }
  const elapsed = Math.floor(session.elapsed);
  if (!Number.isFinite(elapsed) || elapsed <= 0 || elapsed >= session.duration) {
    return undefined;
  }
  return elapsed;
}
