import type { PlaybackSource } from '@/ports/EngineTypes';

/** Why a track cannot be handed to a listener outside the zones. */
export type OutsideRefusal =
  /** A room is playing on the account, and a room is never cut off for this. */
  | 'room_playing'
  /** Another listener outside the zones is still being sent a track of this account. */
  | 'other_listener'
  /** The account plays on a device that is not ours, and taking over is switched off. */
  | 'elsewhere'
  /** The service is not set up here, or the track would not start. */
  | 'unavailable';

export type OutsideTrack =
  | { ok: true; source: PlaybackSource }
  /** `message` is for the listener: what is in the way, in a sentence. */
  | { ok: false; reason: OutsideRefusal; message: string };

/**
 * A service that has to play a track itself to get its audio, for a listener that is not a zone.
 *
 * Where a stream provider names a source that anyone can read, as often as they like, a track from
 * here holds something while it plays (an account, a process) and arrives at the speed of the music.
 */
export interface OutsidePlayerPort {
  /** Whether a track is one this service plays. */
  playsOutside(audiopath: string): boolean;
  /**
   * Start one track. It is let go of when `signal` aborts, which is how the listener says it has
   * gone: while the track starts, half way, or after its end. `startAtSec` starts it part way in.
   */
  openOutsideTrack(audiopath: string, signal: AbortSignal, startAtSec?: number): Promise<OutsideTrack>;
}
