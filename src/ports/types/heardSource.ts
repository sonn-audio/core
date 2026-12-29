import type { PlaybackSource } from '@/ports/EngineTypes';

/** The sound of what a speaker plays from a source of its own, for the other rooms of its group. */
export type HeardSource = {
  readonly playbackSource: PlaybackSource;
  /** The room the speaker names as the one that listens, when it is known by its own name there. */
  readonly listener?: number;
  stop(): Promise<void>;
};

/**
 * It ended by itself. `dismissed` when someone took the listener out at the speaker or in its app, while it plays on.
 * `isOtherFormat` when the speaker goes on in another format, such as with another station: it can be heard anew at once.
 */
export type HeardEnd = (dismissed: boolean, isOtherFormat?: boolean) => void;
