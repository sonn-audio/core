import { Transform, type TransformCallback } from 'node:stream';

export type PcmFormat = { sampleRate: number; channels: number; pcmBitDepth: number };

/** What the filter lets through, as a part of what the lower of the two rates can hold. */
const PASS = 0.95;
/** Input samples the filter spans at equal rates. Going down it spans more, by as much. */
const SPAN = 96;
/** Shape of the window: what the filter keeps out is 90 dB down. */
const BETA = 9;

/**
 * PCM of any rate and depth as 16 bit stereo at one rate, for a protocol that knows only that. A frame that goes in
 * comes out at the same moment of the music: the filter adds no delay.
 */
export class PcmResampler extends Transform {
  private readonly up: number;
  private readonly down: number;
  private readonly span: number;
  private readonly phases: Float64Array[];
  private readonly bytes: number;
  private rest: Buffer = Buffer.alloc(0);
  private left: Float64Array;
  private right: Float64Array;
  /** The place of the next output frame, in input frames: whole ones into `left` and `right`, and `phase` / `up`. */
  private at = 0;
  private phase = 0;

  constructor(private readonly from: PcmFormat, sampleRate: number) {
    super();
    const common = gcd(from.sampleRate, sampleRate);
    this.up = sampleRate / common;
    this.down = from.sampleRate / common;
    this.bytes = from.pcmBitDepth / 8;
    const ratio = Math.min(1, sampleRate / from.sampleRate);
    this.span = 2 * Math.ceil(SPAN / ratio / 2);
    this.phases = Array.from({ length: this.up }, (_, phase) => filter(this.span, phase / this.up, ratio * PASS));
    // The first frame has silence before it.
    this.left = new Float64Array(this.span / 2 - 1);
    this.right = new Float64Array(this.span / 2 - 1);
  }

  public override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.add(chunk);
    done(null, this.convert());
  }

  public override _flush(done: TransformCallback): void {
    this.add(Buffer.alloc((this.span / 2) * this.from.channels * this.bytes));
    done(null, this.convert());
  }

  private add(chunk: Buffer): void {
    const { bytes, from } = this;
    const frame = bytes * from.channels;
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const frames = Math.floor(data.length / frame);
    this.rest = Buffer.from(data.subarray(frames * frame));
    const scale = 2 ** (from.pcmBitDepth - 16);
    const read = (channel: number, before: Float64Array): Float64Array => {
      const all = new Float64Array(before.length + frames);
      all.set(before);
      for (let i = 0; i < frames; i++) all[before.length + i] = data.readIntLE(i * frame + channel * bytes, bytes) / scale;
      return all;
    };
    this.left = read(0, this.left);
    this.right = read(from.channels > 1 ? 1 : 0, this.right);
  }

  private convert(): Buffer {
    const { left, right, span, up, down } = this;
    const room = left.length - span - this.at;
    const count = room < 0 ? 0 : Math.floor((room * up + up - 1 - this.phase) / down) + 1;
    const out = Buffer.allocUnsafe(count * 4);
    for (let n = 0; n < count; n++) {
      const taps = this.phases[this.phase]!;
      let l = 0;
      let r = 0;
      for (let i = 0; i < span; i++) {
        l += left[this.at + i]! * taps[i]!;
        r += right[this.at + i]! * taps[i]!;
      }
      out.writeInt16LE(clip(l), n * 4);
      out.writeInt16LE(clip(r), n * 4 + 2);
      this.phase += down;
      this.at += Math.floor(this.phase / up);
      this.phase %= up;
    }
    const used = Math.min(this.at, left.length);
    this.left = left.slice(used);
    this.right = right.slice(used);
    this.at -= used;
    return out;
  }
}

/** A windowed sinc for an output frame that lies `offset` after the middle input frame. */
function filter(span: number, offset: number, cutoff: number): Float64Array {
  const taps = new Float64Array(span);
  let sum = 0;
  for (let i = 0; i < span; i++) {
    const x = i - (span / 2 - 1) - offset;
    const angle = Math.PI * cutoff * x;
    const window = bessel(BETA * Math.sqrt(Math.max(0, 1 - (x / (span / 2)) ** 2)));
    sum += taps[i] = (x === 0 ? 1 : Math.sin(angle) / angle) * window;
  }
  return taps.map((tap) => tap / sum);
}

function bessel(x: number): number {
  let sum = 1;
  for (let k = 1, term = 1; term > 1e-12 * sum; k++) sum += term *= (x / (2 * k)) ** 2;
  return sum;
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const clip = (value: number): number => Math.max(-32_768, Math.min(32_767, Math.round(value)));
