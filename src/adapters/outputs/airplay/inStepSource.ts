import type { PcmRing } from '@/adapters/outputs/airplay/pcmRing';
import type { MusicClock } from '@/ports/types/musicClock';

const FRAMES_PER_MS = 44.1;
const BYTES_PER_FRAME = 4;
/** How far off the audio may be before it is moved: less is not heard, and moving it is. */
const OFF_FRAMES = Math.round(3 * FRAMES_PER_MS);
/** Without audio in time for this long, it will not come in time by itself either. */
const STARVED_MS = 2000;
/** What is asked for on top of what is short. */
const SPARE_MS = 100;

export type InStep = {
  /** Whether the room is to keep to outputs that do not keep in step with it by themselves. */
  isWanted(): boolean;
  /** What the speaker and all behind it add to the sound. */
  delayMs(): number;
};

/** On its own, as a sender without a room to keep to. */
export const ALONE: InStep = { isWanted: () => false, delayMs: () => 0 };

/**
 * The audio for a speaker whose timeline is fixed once it plays: which part of the music goes into a packet follows
 * from when that packet sounds. The first to play says when the music sounds, and the others put in what goes with
 * that: silence for what is still to come, and nothing of what has been.
 */
export class InStepSource {
  private silentFrames = 0;
  private starvedAt: number | null = null;
  private clock: MusicClock | null = null;

  constructor(
    private readonly ring: PcmRing,
    private readonly step: InStep,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** The next `size` bytes, for a packet that sounds at `soundsAt` on `performance.now()`; null to wait for audio. */
  public take(size: number, soundsAt: number): Buffer | null {
    const place = this.ring.place;
    this.clock = place?.clock ?? null;
    if (!place) return this.ring.take(size);
    const { clock, at } = place;
    const heardAt = soundsAt + this.step.delayMs();
    const wanted = this.step.isWanted();
    const moment = wanted ? clock.momentOf(this, at) : null;
    if (moment === null) {
      this.starvedAt = null;
      this.silentFrames += Math.round(clock.takeLater(this) * FRAMES_PER_MS);
      if (this.silentFrames > 0) {
        this.silentFrames -= size / BYTES_PER_FRAME;
        return Buffer.alloc(size);
      }
      this.silentFrames = 0;
      const pcm = this.ring.take(size);
      if (pcm) clock.lead(this, at, heardAt);
      // The timeline of the speaker goes on, as the others go by it.
      return pcm ?? (wanted ? Buffer.alloc(size) : null);
    }
    this.silentFrames = 0;
    const early = Math.round((moment - heardAt) * FRAMES_PER_MS);
    const quiet = early > OFF_FRAMES ? Math.min(size, early * BYTES_PER_FRAME) : 0;
    if (quiet === size) return Buffer.alloc(size);
    if (early < -OFF_FRAMES) this.ring.drop(-early * BYTES_PER_FRAME);
    const pcm = this.ring.take(size - quiet);
    if (pcm) {
      this.starvedAt = null;
      return quiet ? Buffer.concat([Buffer.alloc(quiet), pcm]) : pcm;
    }
    this.starvedAt ??= this.now();
    if (this.now() - this.starvedAt > STARVED_MS) {
      this.starvedAt = null;
      const next = clock.momentOf(this, this.ring.place?.at ?? at);
      if (next !== null) clock.askLater(this, heardAt - next + SPARE_MS);
    }
    return Buffer.alloc(size);
  }

  /** The speaker pauses or stops; another says when the music sounds. */
  public leave(): void {
    this.clock?.leave(this);
    this.starvedAt = null;
    this.silentFrames = 0;
  }
}
