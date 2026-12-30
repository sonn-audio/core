import { fft } from '@/application/audio/audioMeter';
import type { ApiPlatterSpeed as PlatterSpeed } from '@/domain/zones/apiTypes';

export type PcmFormat = { sampleRate: number; channels: number; bitDepth: number };

const SPEEDS = [
  { nominal: 33.33, rpm: 100 / 3 },
  { nominal: 45, rpm: 45 },
  { nominal: 78, rpm: 78.26 },
] as const;
/** What a platter can be off, as a part of its speed. */
const SPAN = 0.06;
/** The rate the lows are kept at: first to about 1 kHz by averaging, then twenty times less. */
const MIDDLE_RATE = 1000;
const LAST_STEP = 20;
/** Music starts well above this, and below it is where a record tells of its turns. */
const TOP_HZ = 14;
/** Slower than this only the arm sways. */
const BOTTOM_HZ = 1;
const WINDOW_S = 60;
const LEAST_S = 40;
const FFT_SIZE = 32_768;
/** How far the best speed has to stand out from the others, in standard deviations. Chance gets to some 4. */
const CERTAIN = 12;

/**
 * Hears from the sound of a record how fast it turns, with no need to know what is on it: a warp, a hole that is not in
 * the middle and the rumble of the bearing come back with every turn. That is a line of overtones of the turn below the
 * music, and the speed whose overtones are all there is the one it turns at.
 */
export class PlatterSpeedMeter {
  private readonly bytes: number;
  private readonly frameBytes: number;
  private readonly block: number;
  private readonly rate: number;
  private readonly filters: Array<[LowPass, LowPass]>;
  private readonly kept: [Float64Array, Float64Array];
  private count = 0;
  private rest: Buffer = Buffer.alloc(0);
  private sums: [number, number] = [0, 0];
  private inBlock = 0;
  private inStep = 0;

  constructor(private readonly format: PcmFormat) {
    this.bytes = format.bitDepth / 8;
    this.frameBytes = this.bytes * format.channels;
    this.block = Math.max(1, Math.round(format.sampleRate / MIDDLE_RATE));
    const middle = format.sampleRate / this.block;
    this.rate = middle / LAST_STEP;
    const pair = (): [LowPass, LowPass] => [new LowPass(18, middle, 0.541), new LowPass(18, middle, 1.307)];
    this.filters = [pair(), pair()];
    const size = Math.ceil(WINDOW_S * this.rate);
    this.kept = [new Float64Array(size), new Float64Array(size)];
  }

  public feed(chunk: Buffer): void {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const { bytes, frameBytes } = this;
    const end = data.length - (data.length % frameBytes);
    const scale = 2 ** (bytes * 8 - 1);
    const second = this.format.channels > 1 ? bytes : 0;
    for (let at = 0; at < end; at += frameBytes) {
      const left = data.readIntLE(at, bytes);
      const right = data.readIntLE(at + second, bytes);
      // Up and down is what the two channels differ in, sideways what they share.
      this.sums[0] += left + right;
      this.sums[1] += left - right;
      this.inBlock += 1;
      if (this.inBlock === this.block) this.closeBlock(scale);
    }
    this.rest = end < data.length ? Buffer.from(data.subarray(end)) : Buffer.alloc(0);
  }

  /** Null while it has not heard enough, and for a sound without turns in it, such as that of a CD. */
  public measure(): PlatterSpeed | null {
    const size = this.kept[0].length;
    const length = Math.min(this.count, size);
    if (length < LEAST_S * this.rate) return null;
    const power = this.spectrum(length, this.count > size ? this.count % size : 0);

    let best: { nominal: PlatterSpeed['nominal']; asked: number; rpm: number; clear: number } | null = null;
    for (const { nominal, rpm } of SPEEDS) {
      const found = this.search(power, rpm);
      if (!best || found.clear > best.clear) best = { nominal, asked: rpm, ...found };
    }
    if (!best || best.clear < CERTAIN) return null;
    return {
      rpm: Math.round(best.rpm * 100) / 100,
      nominal: best.nominal,
      deviation: Math.round((best.rpm / best.asked - 1) * 10_000) / 100,
    };
  }

  private closeBlock(scale: number): void {
    this.inBlock = 0;
    this.inStep = (this.inStep + 1) % LAST_STEP;
    for (const side of [0, 1] as const) {
      const [first, last] = this.filters[side]!;
      const value = last.next(first.next(this.sums[side] / this.block / scale));
      this.sums[side] = 0;
      if (this.inStep === 0) this.kept[side][this.count % this.kept[side].length] = value;
    }
    if (this.inStep === 0) this.count += 1;
  }

  /** The power of both signals together per frequency, against what is usual around it. */
  private spectrum(length: number, first: number): Float64Array {
    const parts = this.kept.map((kept) => {
      const out = new Float64Array(FFT_SIZE);
      let mean = 0;
      for (let i = 0; i < length; i += 1) mean += kept[i]! / length;
      let energy = 0;
      for (let i = 0; i < length; i += 1) {
        const value = (kept[(first + i) % length]! - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1)));
        out[i] = value;
        energy += value * value;
      }
      // Each counts the same, however much louder the other is.
      const gain = energy > 0 ? 1 / Math.sqrt(energy) : 0;
      return out.map((value) => value * gain);
    });
    const [re, im] = [parts[0]!, parts[1]!];
    fft(re, im);
    const bins = Math.ceil(((TOP_HZ + 1) / this.rate) * FFT_SIZE);
    const power = new Float64Array(bins);
    // One transform for the two real signals: what they have together is in a frequency and its mirror.
    for (let k = 1; k < bins; k += 1) power[k] = re[k]! ** 2 + im[k]! ** 2 + re[FFT_SIZE - k]! ** 2 + im[FFT_SIZE - k]! ** 2;

    const around = Math.round((0.4 / this.rate) * FFT_SIZE);
    const usual: number[] = [];
    for (let from = 0; from < bins; from += around) {
      const near = Array.from(power.subarray(Math.max(0, from - around), from + around)).sort((a, b) => a - b);
      usual.push(near[near.length >> 1] || Number.MIN_VALUE);
    }
    return power.map((value, k) => {
      const at = k / around;
      const low = usual[Math.floor(at)]!;
      const high = usual[Math.floor(at) + 1] ?? low;
      return Math.log1p(value / (low + (high - low) * (at % 1)));
    });
  }

  private search(power: Float64Array, asked: number): { rpm: number; clear: number } {
    const step = 0.00005;
    const scores: number[] = [];
    const overtones = Math.floor((TOP_HZ * 60) / (asked * (1 + SPAN)));
    for (let off = -SPAN; off <= SPAN; off += step) {
      const turn = (asked * (1 + off)) / 60;
      let score = 0;
      for (let n = Math.ceil(BOTTOM_HZ / (asked / 60)); n <= overtones; n += 1) {
        const at = ((n * turn) / this.rate) * FFT_SIZE;
        const k = Math.floor(at);
        score += power[k]! + (power[k + 1]! - power[k]!) * (at - k);
      }
      scores.push(score);
    }
    let top = 0;
    for (let i = 1; i < scores.length; i += 1) if (scores[i]! > scores[top]!) top = i;
    const others = scores.filter((_, i) => Math.abs(i - top) * step > 0.018);
    const mean = others.reduce((sum, score) => sum + score, 0) / others.length;
    const spread = Math.sqrt(others.reduce((sum, score) => sum + (score - mean) ** 2, 0) / others.length);
    return { rpm: asked * (1 - SPAN + top * step), clear: spread > 0 ? (scores[top]! - mean) / spread : 0 };
  }
}

/** A second-order low-pass; two of them in a row make a Butterworth of the fourth. */
class LowPass {
  private readonly b: number;
  private readonly a1: number;
  private readonly a2: number;
  private z1 = 0;
  private z2 = 0;

  constructor(hz: number, rate: number, q: number) {
    const w = (2 * Math.PI * hz) / rate;
    const alpha = Math.sin(w) / (2 * q);
    this.b = (1 - Math.cos(w)) / 2 / (1 + alpha);
    this.a1 = (-2 * Math.cos(w)) / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
  }

  public next(x: number): number {
    const y = this.b * x + this.z1;
    this.z1 = 2 * this.b * x - this.a1 * y + this.z2;
    this.z2 = this.b * x - this.a2 * y;
    return y;
  }
}
