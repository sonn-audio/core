import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';

const FRAME_BYTES = 4;
/** More than this out of place is a gap or a repeat; less is the clocks drifting apart. */
const GAP_MS = 10;
const DRIFT_FRAMES = 4;

/**
 * Audio with moments on it, as one unbroken stream: a frame's place in it is the moment it sounds. What went
 * missing becomes silence, and a frame more or less now and then keeps it to the clock of the products.
 */
export class TimedPcm {
  public readonly stream = new PassThrough({ highWaterMark: 1 << 20 });
  private start: number | null = null;
  private frames = 0;

  constructor(public readonly sampleRate: number) {}

  /** When the first frame nobody has read yet sounds, on `performance.now()`. */
  public nextAt(): number {
    const read = this.frames - (this.stream.readableLength + this.stream.writableLength) / FRAME_BYTES;
    return (this.start ?? performance.now()) + (read * 1000) / this.sampleRate;
  }

  public push(pcm: Buffer, at: number): void {
    const gap = (GAP_MS * this.sampleRate) / 1000;
    this.start ??= at;
    const off = Math.round(((at - this.start) * this.sampleRate) / 1000) - this.frames;
    if (off >= gap) this.silence(off);
    else if (off <= -gap) pcm = pcm.subarray(-off * FRAME_BYTES);
    else if (off > DRIFT_FRAMES) this.write(pcm.subarray(0, FRAME_BYTES));
    else if (off < -DRIFT_FRAMES) pcm = pcm.subarray(FRAME_BYTES);
    if (pcm.length) this.write(pcm);
  }

  /** Has the stream go on, silent, up to a moment that no audio came for. */
  public fill(until: number): void {
    if (this.start === null) return;
    const short = Math.round(((until - this.start) * this.sampleRate) / 1000) - this.frames;
    if (short > 0) this.silence(short);
  }

  private silence(frames: number): void {
    this.write(Buffer.alloc(frames * FRAME_BYTES));
  }

  private write(pcm: Buffer): void {
    this.frames += pcm.length / FRAME_BYTES;
    this.stream.write(pcm);
  }
}
