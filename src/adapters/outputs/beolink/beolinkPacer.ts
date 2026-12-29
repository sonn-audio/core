import type { PacketSource } from '@/adapters/outputs/airplay/packetClock';
import type { MusicPlace } from '@/ports/types/musicClock';

/** Ten milliseconds of 44.1 kHz, 16 bit, stereo. */
const PIECE_BYTES = 441 * 4;
const PIECE_NS = 10_000_000n;
const PIECE_MS = 10;
const TICK_MS = 20;
/** What the moments of others may differ before they are gone along with. */
const OFF_NS = 2_000_000n;
/** Without audio in time for this long, it will not come in time by itself either. */
const STARVED_MS = 2000;
/** What is asked for on top of what is short. */
const SPARE_MS = 100;
const SILENCE = Buffer.alloc(PIECE_BYTES);

/** A piece of the source, and which one it is. */
type Piece = { pcm: Buffer; index: number };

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
  private sent: Array<Piece & { at: bigint }> = [];
  private again: Piece[] = [];
  private silent = false;
  /** When the first piece of the source sounds, for a source that keeps to the clock; and how many were taken. */
  private origin: bigint | null = null;
  private soundsAt: number | null = null;
  private taken = 0;
  /** Where in the music the source begins, on the clock it shares with outputs of another kind. */
  private place: MusicPlace | null = null;
  private delayMs = 0;
  /** Pieces of silence to come, as another output asked for the music to sound later. */
  private later = 0;
  private starvedAt: number | null = null;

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
    this.keepUp();
    this.next = this.aligned(this.now() + this.lead);
    this.timer = setInterval(() => this.pump(write), TICK_MS);
  }

  /** Silence in place of the source, which waits: what was handed over is still heard, and `go` goes on after it. */
  public hold(): void {
    this.silent = true;
    this.place?.clock.leave(this);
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
    this.place?.clock.leave(this);
    const now = this.now();
    this.again.unshift(...this.sent.filter(({ at }) => at >= now).map(({ pcm, index }) => ({ pcm, index })));
    this.sent = [];
  }

  /** When the first piece of the source sounds, on `performance.now()`; null for one that does not keep to the clock. */
  public setOrigin(soundsAt: number | null): void {
    if (soundsAt === this.soundsAt) return;
    this.soundsAt = soundsAt;
    this.origin = soundsAt === null ? null : this.now() + BigInt(Math.round((soundsAt - performance.now()) * 1e6));
    this.taken = 0;
  }

  /** The source is a new one, which begins there in the music. */
  public setPlace(place: MusicPlace | null): void {
    if (place === this.place) return;
    this.place?.clock.leave(this);
    this.place = place;
    if (this.soundsAt !== null) return;
    this.origin = null;
    this.taken = 0;
  }

  /**
   * What the products add to the sound themselves. Next to outputs of another kind they are given it that much
   * earlier; among themselves they are in step as it is.
   */
  public setDelay(delayMs: number): void {
    this.delayMs = delayMs;
  }

  /** Forgets what is kept: other music follows. */
  public clear(): void {
    this.sent = [];
    this.again = [];
  }

  public pump(write: (pcm: Buffer, playAt: bigint) => void): void {
    const now = this.now();
    while (this.sent[0] && this.sent[0].at < now) this.sent.shift();
    this.keepUp();
    let closingGap = false;
    while (this.next - now < this.lead) {
      this.later += Math.ceil((this.place?.clock.takeLater(this) ?? 0) / PIECE_MS);
      const piece = this.silent ? null : this.later > 0 ? 'early' : this.take();
      if (this.later > 0) this.later--;
      if (this.silent) {
        // Nothing to keep for a next start.
      } else if (!piece) {
        this.askLater();
        closingGap ||= this.next - now < this.lead / 2n;
        if (!closingGap) return;
      } else if (piece !== 'early') this.sent.push({ ...piece, at: this.next });
      // Too far behind to be heard at all, as after a machine that slept.
      if (this.next < now) this.next = this.aligned(now + this.lead / 2n);
      if (piece && piece !== 'early') {
        write(piece.pcm, this.next);
        this.starvedAt = null;
        this.place?.clock.lead(this, this.place.start + (piece.index * PIECE_MS) / 1000, performance.now() + Number(this.next - this.now()) / 1e6 + this.delayMs);
      } else write(SILENCE, this.next);
      this.next += PIECE_NS;
    }
  }

  /** Goes along with another output that has this music, for as long as that one says when it sounds. */
  private keepUp(): void {
    if (!this.place || this.soundsAt !== null) return;
    const moment = this.place.clock.momentOf(this, this.place.start);
    if (moment === null) {
      this.origin = null;
      return;
    }
    const origin = this.now() + BigInt(Math.round((moment - this.delayMs - performance.now()) * 1e6));
    const off = this.origin === null ? OFF_NS : origin - this.origin;
    if (off < OFF_NS && off > -OFF_NS) return;
    this.origin = origin;
    this.next = this.aligned(this.next);
  }

  /** The music does not come in time to sound with that of the others: they are asked to have it later. */
  private askLater(): void {
    this.starvedAt ??= performance.now();
    if (this.origin === null || this.soundsAt !== null || performance.now() - this.starvedAt < STARVED_MS) return;
    this.starvedAt = null;
    const due = this.origin + BigInt(this.taken) * PIECE_NS;
    this.place?.clock.askLater(this, Number(this.next - due) / 1e6 + SPARE_MS);
  }

  /** The next piece. Of a source that keeps to the clock, the one for this moment: silence came in place of those before. */
  private take(): Piece | 'early' | null {
    const wanted = this.origin === null ? null : Number((this.next - this.origin) / PIECE_NS);
    for (;;) {
      const piece = this.again.shift() ?? this.fresh();
      if (!piece || wanted === null || piece.index === wanted) return piece;
      if (piece.index > wanted) {
        this.again.unshift(piece);
        return 'early';
      }
    }
  }

  private fresh(): Piece | null {
    const pcm = this.source.take(PIECE_BYTES);
    return pcm && { pcm, index: this.taken++ };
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
