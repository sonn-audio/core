import type { PacketSource } from '@/adapters/outputs/airplay/packetClock';

/** Ten milliseconds of 44.1 kHz, 16 bit, stereo. */
const PIECE_BYTES = 441 * 4;
const PIECE_NS = 10_000_000n;
const TICK_MS = 20;
const SILENCE = Buffer.alloc(PIECE_BYTES);

/**
 * Hands audio over with the moment it should sound, a fixed time ahead of that moment.
 *
 * The products play by the clock, so audio that comes too late is not heard. A source that falls
 * behind gets silence in its place, back to the full lead at once.
 *
 * What was handed over and has not sounded yet is kept, so a pause goes on where the
 * listener left off and not a lead further.
 */
export class BeolinkPacer {
  private timer: NodeJS.Timeout | null = null;
  private next = 0n;
  private sent: Array<{ at: bigint; pcm: Buffer }> = [];
  private again: Buffer[] = [];
  private silent = false;
  /** When the first piece of the source sounds, for a source that keeps to the clock; and how many were taken. */
  private origin: bigint | null = null;
  private soundsAt: number | null = null;
  private taken = 0;

  constructor(
    private readonly source: PacketSource,
    private readonly leadMs: number,
    private readonly now: () => bigint = () => process.hrtime.bigint(),
  ) {}

  public get running(): boolean {
    return this.timer !== null;
  }

  public start(write: (pcm: Buffer, playAt: bigint) => void): void {
    this.stop();
    this.silent = false;
    this.next = this.aligned(this.now() + this.lead);
    this.timer = setInterval(() => this.pump(write), TICK_MS);
  }

  /** Silence in place of the source, which waits: what was handed over is still heard, and `go` goes on after it. */
  public hold(): void {
    this.silent = true;
  }

  public go(): void {
    this.silent = false;
  }

  /** Whether the source is heard. */
  public get sounding(): boolean {
    return this.running && !this.silent;
  }

  /** Stops, and keeps what was not heard yet for the next start. */
  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    const now = this.now();
    this.again.unshift(...this.sent.filter(({ at }) => at >= now).map(({ pcm }) => pcm));
    this.sent = [];
  }

  /** When the first piece of the source sounds, on `performance.now()`; null for one that does not keep to the clock. */
  public setOrigin(soundsAt: number | null): void {
    if (soundsAt === this.soundsAt) return;
    this.soundsAt = soundsAt;
    this.origin = soundsAt === null ? null : this.now() + BigInt(Math.round((soundsAt - performance.now()) * 1e6));
    this.taken = 0;
  }

  /** Forgets what is kept: other music follows. */
  public clear(): void {
    this.sent = [];
    this.again = [];
  }

  public pump(write: (pcm: Buffer, playAt: bigint) => void): void {
    const now = this.now();
    while (this.sent[0] && this.sent[0].at < now) this.sent.shift();
    let closingGap = false;
    while (this.next - now < this.lead) {
      const pcm = this.silent ? SILENCE : this.take();
      if (this.silent) {
        // Nothing to keep for a next start.
      } else if (!pcm) {
        closingGap ||= this.next - now < this.lead / 2n;
        if (!closingGap) return;
      } else {
        this.sent.push({ at: this.next, pcm });
      }
      // Too far behind to be heard at all, as after a machine that slept.
      if (this.next < now) this.next = this.aligned(now + this.lead / 2n);
      write(pcm ?? SILENCE, this.next);
      this.next += PIECE_NS;
    }
  }

  /** The next piece. Of a source that keeps to the clock, the one for this moment: silence came in place of those before. */
  private take(): Buffer | null {
    if (this.origin === null) return this.again.shift() ?? this.source.take(PIECE_BYTES);
    const wanted = Number((this.next - this.origin) / PIECE_NS);
    if (this.taken > wanted) return SILENCE;
    let pcm = this.source.take(PIECE_BYTES);
    if (pcm) this.taken++;
    while (pcm && this.taken <= wanted) {
      pcm = this.source.take(PIECE_BYTES);
      if (pcm) this.taken++;
    }
    return pcm;
  }

  /** A whole number of pieces from the first, for a source that keeps to the clock. */
  private aligned(at: bigint): bigint {
    if (this.origin === null) return at;
    const past = (((at - this.origin) % PIECE_NS) + PIECE_NS) % PIECE_NS;
    return past ? at + PIECE_NS - past : at;
  }

  private get lead(): bigint {
    return BigInt(this.leadMs) * 1_000_000n;
  }
}
