import { biquad, highPassBiquad, shelfBiquad } from '@/application/audio/audioMeter';
import type { PcmFormat } from '@/application/audio/platterSpeed';

/** What a passage sounded like, in a form that can be added to that of another one. */
export type Passage = {
  seconds: number;
  /** The energy of each side, as the ear weighs it. */
  left: number;
  right: number;
  /** How many seconds were how loud: by LUFS, in steps of half a unit. */
  loudness: Record<string, number>;
};

/** A reading is over three seconds, as EBU Tech 3342 has it. */
const READING_S = 3;
const LUFS_OFFSET = -0.691;
const SILENCE_LUFS = -70;
const RELATIVE_LU = -20;

export const nothingHeard = (): Passage => ({ seconds: 0, left: 0, right: 0, loudness: {} });

export function addPassage(to: Passage, more: Passage): void {
  to.seconds += more.seconds;
  to.left += more.left;
  to.right += more.right;
  for (const [step, count] of Object.entries(more.loudness)) to.loudness[step] = (to.loudness[step] ?? 0) + count;
}

/** Between the quiet and the loud passages, in LU. The quietest tenth and what is far below the rest are left out. */
export function loudnessRange({ loudness }: Passage): number | null {
  const steps = Object.entries(loudness).map(([step, count]) => ({ lufs: Number(step), count }));
  const all = steps.reduce((sum, { count }) => sum + count, 0);
  if (!all) return null;
  const mean = 10 * Math.log10(steps.reduce((sum, { lufs, count }) => sum + count * 10 ** (lufs / 10), 0) / all);
  const kept = steps.filter(({ lufs }) => lufs >= mean + RELATIVE_LU).sort((a, b) => a.lufs - b.lufs);
  const total = kept.reduce((sum, { count }) => sum + count, 0);
  const at = (part: number): number => {
    let passed = 0;
    return kept.find(({ count }) => (passed += count) >= part * total)!.lufs;
  };
  return at(0.95) - at(0.1);
}

/** How much louder the right side is than the left, in dB. */
export function balanceOf({ left, right }: Pick<Passage, 'left' | 'right'>): number | null {
  return left > 0 && right > 0 ? 10 * Math.log10(right / left) : null;
}

/** Hears how loud a sound is, second by second and side by side. */
export class PassageMeter {
  private readonly bytes: number;
  private readonly frameBytes: number;
  private readonly weigh: [(sample: number) => number, (sample: number) => number];
  private rest: Buffer = Buffer.alloc(0);
  private sums: [number, number] = [0, 0];
  private frames = 0;
  /** The energy of the last seconds. */
  private last: number[] = [];
  private passage = nothingHeard();

  constructor(private readonly format: PcmFormat) {
    this.bytes = format.bitDepth / 8;
    this.frameBytes = this.bytes * format.channels;
    const side = (): ((sample: number) => number) => {
      const [shelf, highPass] = [shelfBiquad(format.sampleRate), highPassBiquad(format.sampleRate)];
      return (sample) => biquad(highPass, biquad(shelf, sample));
    };
    this.weigh = [side(), side()];
  }

  public feed(chunk: Buffer): void {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const { bytes, frameBytes } = this;
    const end = data.length - (data.length % frameBytes);
    const scale = 2 ** (bytes * 8 - 1);
    const second = this.format.channels > 1 ? bytes : 0;
    for (let at = 0; at < end; at += frameBytes) {
      this.sums[0] += this.weigh[0](data.readIntLE(at, bytes) / scale) ** 2;
      this.sums[1] += this.weigh[1](data.readIntLE(at + second, bytes) / scale) ** 2;
      this.frames += 1;
      if (this.frames === this.format.sampleRate) this.closeSecond();
    }
    this.rest = end < data.length ? Buffer.from(data.subarray(end)) : Buffer.alloc(0);
  }

  /** What was heard since it was last taken. */
  public take(): Passage {
    const { passage } = this;
    this.passage = nothingHeard();
    return passage;
  }

  private closeSecond(): void {
    const [left, right] = this.sums.map((sum) => sum / this.frames) as [number, number];
    this.sums = [0, 0];
    this.frames = 0;
    this.last = [...this.last, left + right].slice(-READING_S);
    this.passage.seconds += 1;
    this.passage.left += left;
    this.passage.right += right;
    if (this.last.length < READING_S) return;
    const lufs = LUFS_OFFSET + 10 * Math.log10(this.last.reduce((sum, energy) => sum + energy, 0) / READING_S);
    if (!(lufs > SILENCE_LUFS)) return;
    const step = String(Math.round(lufs * 2) / 2);
    this.passage.loudness[step] = (this.passage.loudness[step] ?? 0) + 1;
  }
}
