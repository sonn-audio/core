import type { PlaybackSource } from '@/ports/EngineTypes';

/** The sound of what a speaker plays from a source of its own, for the other rooms of its group. */
export type HeardSource = {
  readonly playbackSource: PlaybackSource;
  stop(): Promise<void>;
};
