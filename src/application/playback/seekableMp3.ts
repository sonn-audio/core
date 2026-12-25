import { createLogger } from '@/shared/logging/logger';
import type { EngineLocalSession, EnginePort } from '@/ports/EnginePort';
import type { OutsideTrack } from '@/ports/OutsidePlayerPort';
import { mp3BitrateToBps, type AudioOutputSettings } from '@/ports/types/audioFormat';
import { allocateEphemeralSessionKey } from '@/ports/types/SessionKey';
import type { OutsideTracks } from '@/application/playback/outsideTracks';

/** The unit memory is taken and given back in. */
const BLOCK_BYTES = 64 * 1024;
/** How much of one track is held at most: nearly nine minutes at 256k. */
const KEPT_BYTES = 16 * 1024 * 1024;
/** How many are held at once. A track asked for beyond it takes the place of an idle one. */
const KEPT_RENDITIONS = 4;
/** A range that starts this much music ahead of what is made is waited for, not started anew. */
const REACH_SEC = 5;
/** How long a track nobody reads goes on being made, and how long it is kept once it is whole. */
const IDLE_MS = 10_000;
const IDLE_WHOLE_MS = 60_000;
/** A track may come out this much shorter than its length said and still count as whole. */
const SHORTFALL_SEC = 5;
/** The end of the promised length is only ever filling; players look there for tags. */
const TAIL_BYTES = 2048;

/** What was promised about a track before any of it exists. */
export type Mp3Shape = { totalBytes: number; frameBytes: number; frameSec: number };

/**
 * The size of a track as constant-bitrate MP3, known from its length alone.
 *
 * Every frame of such a stream covers the same time in (on average) the same number of bytes, so a
 * byte position is a moment in the track. That is what lets a player seek in audio that has not
 * been made yet.
 */
export function mp3Shape(durationSec: number | undefined, settings: AudioOutputSettings): Mp3Shape | null {
  const bytesPerSec = mp3BitrateToBps(settings.mp3Bitrate) / 8;
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0 || !(bytesPerSec > 0)) {
    return null;
  }
  const frameSec = (settings.sampleRate >= 32_000 ? 1152 : 576) / settings.sampleRate;
  // Services round lengths, and what the promise leaves out is never heard. Too much is only filling.
  const slackSec = Number.isInteger(durationSec) ? 1 : 0.1;
  const frames = Math.ceil((durationSec + slackSec) / frameSec);
  const frameBytes = bytesPerSec * frameSec;
  return { totalBytes: Math.round(frames * frameBytes) + TAIL_BYTES, frameBytes, frameSec };
}

/** The highest bitrate MP3 has at or below a limit; a constant stream exists only at these. */
export function mp3BitrateAtMost(kbps: number): number {
  const rates = [320, 256, 224, 192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32];
  return rates.find((rate) => rate <= kbps) ?? 32;
}

export type Mp3Range = { ok: true; read(): AsyncGenerator<Buffer> } | Extract<OutsideTrack, { ok: false }>;

/**
 * Tracks made into MP3 for listeners that are not a zone, with byte ranges.
 *
 * A player asks for a track in pieces: two bytes to see what it is, then all of it, then all of it
 * from somewhere else. Each of those starting the track over would cost seconds, and for a service
 * that plays on an account the account as well. So what is made is held in memory for a while, and
 * every request for the same track reads from that; only one that jumps past what there is starts
 * the track again, at the moment it asks for.
 */
export class SeekableMp3 {
  private readonly held = new Set<Rendition>();

  constructor(
    private readonly engine: EnginePort,
    private readonly tracks: OutsideTracks,
    private readonly idle: { ms: number; wholeMs: number } = { ms: IDLE_MS, wholeMs: IDLE_WHOLE_MS },
  ) {}

  /** The bytes `start` up to and including `end`; `signal` aborts when the one asking has gone. */
  public async open(
    audiopath: string,
    settings: AudioOutputSettings,
    shape: Mp3Shape,
    { start, end }: { start: number; end: number },
    signal: AbortSignal,
  ): Promise<Mp3Range> {
    if (start >= shape.totalBytes - TAIL_BYTES) {
      return { ok: true, read: () => filling(end - start + 1) };
    }
    const key = `${settings.mp3Bitrate}|${settings.sampleRate}|${shape.totalBytes}|${audiopath}`;
    let rendition = [...this.held].find((candidate) => candidate.key === key && candidate.covers(start));
    if (!rendition) {
      this.makeRoom(this.tracks.isPlayedLive(audiopath));
      rendition = new Rendition(key, shape, start, this.idle, () => this.held.delete(made));
      const made = rendition;
      this.held.add(made);
      made.begin(this.engine, this.tracks, audiopath, settings);
    }
    const reader = rendition.reader(start, signal);
    const refusal = await reader.ready();
    if (refusal) {
      reader.leave();
      return refusal;
    }
    return { ok: true, read: () => reader.read(end) };
  }

  private makeRoom(live: boolean): void {
    const idle = [...this.held].filter((rendition) => rendition.isIdle);
    for (const rendition of idle) {
      // A track that is played for its audio holds the account the next one needs.
      if ((live && rendition.isLive) || this.held.size >= KEPT_RENDITIONS) {
        rendition.stop();
      }
    }
  }
}

type Reader = { at: number };

/** One track being made from some moment on, and what is kept of it. */
class Rendition {
  private readonly log = createLogger('Audio', 'SeekableMp3');
  /** Byte position of the first block, and up to where there is audio. */
  private first: number;
  private made: number;
  private blocks: Buffer[] = [];
  /** The tag in front of the stream, until it is known to be over. */
  private head: Buffer | null = Buffer.alloc(0);
  private state: 'making' | 'whole' | 'broken' = 'making';
  private refusal: Extract<OutsideTrack, { ok: false }> | null = null;
  private live = false;
  private readonly readers = new Set<Reader>();
  private readonly waiting = new Set<() => void>();
  private readonly over = new AbortController();
  private session: EngineLocalSession | null = null;
  private stream: ReturnType<EngineLocalSession['createSubscriber']> = null;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly startSec: number;

  constructor(
    public readonly key: string,
    private readonly shape: Mp3Shape,
    start: number,
    private readonly idle: { ms: number; wholeMs: number },
    private readonly gone: () => void,
  ) {
    const frame = Math.floor(start / shape.frameBytes);
    this.first = Math.round(frame * shape.frameBytes);
    this.made = this.first;
    this.startSec = frame * shape.frameSec;
  }

  public get isIdle(): boolean {
    return this.readers.size === 0;
  }

  public get isLive(): boolean {
    return this.live;
  }

  public covers(position: number): boolean {
    if (this.state === 'broken' || position < this.first) {
      return false;
    }
    const reach = this.state === 'making' ? (REACH_SEC / this.shape.frameSec) * this.shape.frameBytes : 0;
    return position < this.made + reach || this.state === 'whole';
  }

  public begin(
    engine: EnginePort,
    tracks: OutsideTracks,
    audiopath: string,
    settings: AudioOutputSettings,
  ): void {
    this.live = tracks.isPlayedLive(audiopath);
    void this.make(engine, tracks, audiopath, settings).catch((error: unknown) => {
      this.log.warn('could not make this track', {
        audiopath,
        message: error instanceof Error ? error.message : String(error),
      });
      this.break({ ok: false, reason: 'unavailable', message: 'The track would not start' });
    });
  }

  private async make(
    engine: EnginePort,
    tracks: OutsideTracks,
    audiopath: string,
    settings: AudioOutputSettings,
  ): Promise<void> {
    const track = await tracks.open(audiopath, this.over.signal, this.startSec);
    if (this.over.signal.aborted) {
      return;
    }
    if (!track.ok) {
      this.break(track);
      return;
    }
    this.session = engine.createLocalSession(
      allocateEphemeralSessionKey(),
      track.source,
      'mp3',
      settings,
      () => undefined,
    );
    this.session.start();
    const stream = this.session.createSubscriber({ primeWithBuffer: true, label: 'seekable-mp3' });
    if (!stream) {
      throw new Error('the engine gave no stream');
    }
    this.stream = stream;
    stream.on('data', (chunk: Buffer) => this.take(chunk));
    stream.on('end', () => this.finish());
    stream.on('error', () => this.break());
    stream.on('close', () => this.state === 'making' && this.break());
  }

  /** Someone reading from a position on; the track is kept going for as long as they do. */
  public reader(
    start: number,
    signal: AbortSignal,
  ): {
    ready(): Promise<Extract<OutsideTrack, { ok: false }> | null>;
    read(end: number): AsyncGenerator<Buffer>;
    leave(): void;
  } {
    const reader: Reader = { at: start };
    this.readers.add(reader);
    clearTimeout(this.idleTimer);
    const leave = (): void => {
      signal.removeEventListener('abort', leave);
      if (this.readers.delete(reader)) {
        this.wake();
        this.settle();
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    if (signal.aborted) {
      leave();
    }
    return {
      leave,
      ready: async () => {
        while (this.readers.has(reader) && this.state === 'making' && this.made <= start) {
          await this.change();
        }
        if (this.state === 'broken' && this.made <= start) {
          return this.refusal ?? { ok: false, reason: 'unavailable', message: 'The track broke off' };
        }
        return null;
      },
      read: (end) => this.read(reader, end, leave),
    };
  }

  private async *read(reader: Reader, end: number, leave: () => void): AsyncGenerator<Buffer> {
    try {
      while (reader.at <= end && this.readers.has(reader)) {
        const wanted = end - reader.at + 1;
        if (reader.at < this.made) {
          const offset = reader.at - this.first;
          const block = this.blocks[Math.floor(offset / BLOCK_BYTES)]!;
          const from = offset % BLOCK_BYTES;
          const piece = block.subarray(from, Math.min(BLOCK_BYTES, from + wanted, from + this.made - reader.at));
          yield piece;
          reader.at += piece.length;
          this.settle();
        } else if (this.state === 'whole') {
          yield* filling(wanted);
          return;
        } else if (this.state === 'broken') {
          throw new Error('the track broke off');
        } else {
          await this.change();
        }
      }
    } finally {
      leave();
    }
  }

  private take(chunk: Buffer): void {
    let audio = chunk;
    if (this.head) {
      this.head = Buffer.concat([this.head, chunk]);
      const size = tagSize(this.head);
      if (size === null || this.head.length <= size) {
        return;
      }
      audio = this.head.subarray(size);
      this.head = null;
    }
    // More than promised cannot be sent; the promise is on the generous side.
    audio = audio.subarray(0, Math.max(0, this.shape.totalBytes - TAIL_BYTES - this.made));
    for (let done = 0; done < audio.length; ) {
      const at = (this.made - this.first) % BLOCK_BYTES;
      if (at === 0) {
        this.blocks.push(Buffer.allocUnsafeSlow(BLOCK_BYTES));
      }
      const copied = audio.copy(this.blocks[this.blocks.length - 1]!, at, done);
      done += copied;
      this.made += copied;
    }
    this.settle();
    this.wake();
  }

  private finish(): void {
    if (this.state !== 'making') {
      return;
    }
    const missing = this.shape.totalBytes - TAIL_BYTES - this.made;
    if (missing > (SHORTFALL_SEC / this.shape.frameSec) * this.shape.frameBytes) {
      this.break();
      return;
    }
    this.state = 'whole';
    this.letGo();
    this.settle();
    this.wake();
  }

  /** The track stopped before its end. What there is can still be read; nothing starts from it. */
  private break(refusal: Extract<OutsideTrack, { ok: false }> | null = null): void {
    if (this.state !== 'making') {
      return;
    }
    this.state = 'broken';
    this.refusal = refusal;
    this.letGo();
    this.gone();
    this.wake();
  }

  public stop(): void {
    clearTimeout(this.idleTimer);
    this.break();
    this.letGo();
    this.gone();
  }

  /** Give back the engine, and whatever the track held while it was made. */
  private letGo(): void {
    const { session, stream } = this;
    this.session = null;
    this.stream = null;
    this.over.abort();
    try {
      stream?.destroy();
      session?.stop();
    } catch {
      /* it was over already */
    }
  }

  /** After anything moved: drop what was read by all, and make on only while there is room. */
  private settle(): void {
    if (this.readers.size === 0) {
      clearTimeout(this.idleTimer);
      if (this.state !== 'broken') {
        this.idleTimer = setTimeout(() => this.stop(), this.state === 'whole' ? this.idle.wholeMs : this.idle.ms);
        this.idleTimer.unref();
      }
    }
    const readTo = Math.min(...[...this.readers].map((reader) => reader.at));
    while (this.made - this.first > KEPT_BYTES && this.readers.size > 0 && this.first + BLOCK_BYTES <= readTo) {
      this.blocks.shift();
      this.first += BLOCK_BYTES;
    }
    if (this.made - this.first > KEPT_BYTES) {
      this.stream?.pause();
    } else if (this.stream?.isPaused()) {
      this.stream.resume();
    }
  }

  private change(): Promise<void> {
    return new Promise((resolve) => this.waiting.add(resolve));
  }

  private wake(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const resolve of waiting) {
      resolve();
    }
  }
}

/** Nothing to hear: a decoder skips zeros between frames. */
async function* filling(length: number): AsyncGenerator<Buffer> {
  for (let left = length; left > 0; left -= BLOCK_BYTES) {
    yield Buffer.alloc(Math.min(left, BLOCK_BYTES));
  }
}

/** The length of the ID3 tag a stream starts with, 0 without one; null while too little is in. */
function tagSize(head: Buffer): number | null {
  if (head.length < 10) {
    return null;
  }
  if (head.toString('latin1', 0, 3) !== 'ID3') {
    return 0;
  }
  return 10 + ((head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!);
}
