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
/** How long a played track nobody reads is kept once the next one waits: a player that seeks closes first. */
const GIVE_WAY_MS = 500;
/** The silence in front of a played track, in frames: about a third of a second. */
const LEAD_FRAMES = 12;
/** How often a waiting player is sent a byte. Players give a silent connection up after eight seconds or more. */
const TRICKLE_MS = 5000;
/** The end of the promised length is only ever filling; players look there for tags. */
const TAIL_BYTES = 2048;

/** What was promised about a track before any of it exists. */
export type Mp3Shape = {
  totalBytes: number;
  frameBytes: number;
  frameSec: number;
  /** Silence in front of the track, part of `totalBytes`; see {@link silence}. */
  lead: Buffer;
};

/**
 * The size of a track as constant-bitrate MP3, known from its length alone.
 *
 * Every frame of such a stream covers the same time in (on average) the same number of bytes, so a
 * byte position is a moment in the track. That is what lets a player seek in audio that has not
 * been made yet.
 *
 * `live` is for a track that has to be played to be had. It may have to wait for the one before it,
 * and gets a moment of silence in front to keep the player waiting with.
 */
export function mp3Shape(
  durationSec: number | undefined,
  settings: AudioOutputSettings,
  live = false,
): Mp3Shape | null {
  const bytesPerSec = mp3BitrateToBps(settings.mp3Bitrate) / 8;
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0 || !(bytesPerSec > 0)) {
    return null;
  }
  const frameSec = (settings.sampleRate >= 32_000 ? 1152 : 576) / settings.sampleRate;
  // Services round lengths, and what the promise leaves out is never heard. Too much is only filling.
  const slackSec = Number.isInteger(durationSec) ? 1 : 0.1;
  const frames = Math.ceil((durationSec + slackSec) / frameSec);
  const frameBytes = bytesPerSec * frameSec;
  const lead = live ? silence(settings, frameBytes) : Buffer.alloc(0);
  return { totalBytes: lead.length + Math.round(frames * frameBytes) + TAIL_BYTES, frameBytes, frameSec, lead };
}

const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG1_RATES = [44_100, 48_000, 32_000];

/**
 * Silent MP3 frames: a header, and nothing in it to decode.
 *
 * A player that asks for the next track early gives up on it when no music comes (Apple's after
 * about two minutes, whatever else it is sent). With a few frames in hand it waits for as long as
 * more keeps coming, however slowly. Empty for a format this has no header for.
 */
function silence(settings: AudioOutputSettings, frameBytes: number): Buffer {
  const bitrate = MPEG1_KBPS.indexOf(mp3BitrateToBps(settings.mp3Bitrate) / 1000);
  const rate = MPEG1_RATES.indexOf(settings.sampleRate);
  if (bitrate < 1 || rate < 0) {
    return Buffer.alloc(0);
  }
  const frames = Array.from({ length: LEAD_FRAMES }, (_, index) => {
    const size = Math.floor((index + 1) * frameBytes) - Math.floor(index * frameBytes);
    const padding = size > Math.floor(frameBytes) ? 1 : 0;
    const frame = Buffer.alloc(size);
    frame.set([0xff, 0xfb, (bitrate << 4) | (rate << 2) | (padding << 1), settings.channels === 1 ? 0xc4 : 0x64]);
    return frame;
  });
  return Buffer.concat(frames);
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
 *
 * Players also ask for the next track while the current one plays. A service that plays one track
 * at a time cannot give that yet, so such a track waits for its turn, behind what the same listener
 * is already being sent.
 */
export class SeekableMp3 {
  private readonly held = new Set<Rendition>();

  constructor(
    private readonly engine: EnginePort,
    private readonly tracks: OutsideTracks,
    private readonly idle: IdleTimes = { ms: IDLE_MS, wholeMs: IDLE_WHOLE_MS, giveWayMs: GIVE_WAY_MS },
    private readonly trickleMs = TRICKLE_MS,
  ) {}

  /**
   * The bytes `start` up to and including `end`; `signal` aborts when the one asking has gone.
   *
   * `listener` tells one player from another. Only what the same one is being sent is waited for;
   * an account that someone else is using is refused.
   */
  public async open(
    audiopath: string,
    settings: AudioOutputSettings,
    shape: Mp3Shape,
    { start, end }: { start: number; end: number },
    signal: AbortSignal,
    listener = '',
  ): Promise<Mp3Range> {
    if (start >= shape.totalBytes - TAIL_BYTES) {
      return { ok: true, read: () => filling(end - start + 1) };
    }
    const { lead } = shape;
    const from = Math.max(start, lead.length);
    const key = `${settings.mp3Bitrate}|${settings.sampleRate}|${shape.totalBytes}|${audiopath}`;
    let rendition = [...this.held].find((candidate) => candidate.key === key && candidate.covers(from));
    const isNew = !rendition;
    if (!rendition) {
      const made: Rendition = new Rendition(key, shape, from, this.tracks.isPlayedLive(audiopath), listener, {
        idle: this.idle,
        begin: () => made.begin(this.engine, this.tracks, audiopath, settings),
        gone: () => this.held.delete(made),
        changed: () => this.takeTurns(),
        wanted: () => this.isWaitedFor(made),
      });
      rendition = made;
      this.held.add(made);
    }
    const reader = rendition.reader(from, signal);
    if (isNew) {
      // Someone who jumps within a track is listening to it, and goes before a track asked for early.
      if (!rendition.live || from > lead.length) {
        rendition.start();
      }
      this.makeRoom(rendition);
    }
    this.takeTurns();
    if (start < lead.length && rendition.isWaiting) {
      return { ok: true, read: () => this.readWaiting(lead, start, end, reader) };
    }
    const refusal = await reader.ready();
    if (refusal) {
      reader.leave();
      return refusal;
    }
    return {
      ok: true,
      read: async function* () {
        try {
          if (start < lead.length) {
            yield lead.subarray(start, end + 1);
          }
          yield* reader.read(end);
        } finally {
          reader.leave();
        }
      },
    };
  }

  /** The silence in front of a track, spread over the time until the track has its turn. */
  private async *readWaiting(lead: Buffer, start: number, end: number, reader: RenditionReader): AsyncGenerator<Buffer> {
    try {
      if (end < lead.length) {
        yield lead.subarray(start, end + 1);
        return;
      }
      let at = Math.max(start, lead.length >> 1);
      if (at > start) {
        yield lead.subarray(start, at);
      }
      let outcome: Awaited<ReturnType<RenditionReader['ready']>> | undefined;
      const ready = reader.ready().then((result) => (outcome = result));
      while (outcome === undefined) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([ready, new Promise((resolve) => (timer = setTimeout(resolve, this.trickleMs)))]);
        clearTimeout(timer);
        if (outcome === undefined && at < lead.length) {
          yield lead.subarray(at, ++at);
        }
      }
      if (outcome) {
        throw new Error(outcome.message);
      }
      if (at < lead.length) {
        yield lead.subarray(at);
      }
      yield* reader.read(end);
    } finally {
      reader.leave();
    }
  }

  /** Start the played tracks nothing is in front of any more, in the order they were asked for. */
  private takeTurns(): void {
    for (const rendition of [...this.held]) {
      // One whose player has gone for now keeps its place, but does not take the account.
      if (!rendition.isWaiting || rendition.isIdle) {
        continue;
      }
      const inFront = [...this.held].find((other) => other.holdsAccount && other.listener === rendition.listener);
      if (inFront) {
        inFront.rest();
      } else {
        rendition.start();
      }
    }
  }

  private isWaitedFor(playing: Rendition): boolean {
    return (
      playing.holdsAccount &&
      [...this.held].some(
        (other) =>
          other !== playing && other.live && !other.isIdle && other.hasNothing && other.listener === playing.listener,
      )
    );
  }

  private makeRoom(added: Rendition): void {
    for (const rendition of [...this.held]) {
      if (rendition === added || !rendition.isIdle) {
        continue;
      }
      // A track that is played for its audio holds the account the next one needs.
      if ((added.live && rendition.holdsAccount) || this.held.size > KEPT_RENDITIONS) {
        rendition.stop();
      }
    }
  }
}

type IdleTimes = { ms: number; wholeMs: number; giveWayMs: number };

type RenditionReader = {
  ready(): Promise<Extract<OutsideTrack, { ok: false }> | null>;
  read(end: number): AsyncGenerator<Buffer>;
  leave(): void;
};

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
  private state: 'waiting' | 'making' | 'whole' | 'broken' = 'waiting';
  private refusal: Extract<OutsideTrack, { ok: false }> | null = null;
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
    /** Whether its service has to play it, and gives an account to it meanwhile. */
    public readonly live: boolean,
    public readonly listener: string,
    private readonly owner: {
      idle: IdleTimes;
      begin(): void;
      gone(): void;
      /** It ended, or lost a reader: another may have its turn. */
      changed(): void;
      /** Whether another track waits for this one to be over. */
      wanted(): boolean;
    },
  ) {
    const frame = Math.floor((start - shape.lead.length) / shape.frameBytes);
    this.first = shape.lead.length + Math.round(frame * shape.frameBytes);
    this.made = this.first;
    this.startSec = frame * shape.frameSec;
  }

  public get isIdle(): boolean {
    return this.readers.size === 0;
  }

  public get isWaiting(): boolean {
    return this.state === 'waiting';
  }

  public get holdsAccount(): boolean {
    return this.live && this.state === 'making';
  }

  public get hasNothing(): boolean {
    return this.made === this.first && (this.state === 'waiting' || this.state === 'making');
  }

  private get isUnderWay(): boolean {
    return this.state === 'waiting' || this.state === 'making';
  }

  public covers(position: number): boolean {
    if (this.state === 'broken' || position < this.first) {
      return false;
    }
    const reach = this.state !== 'whole' ? (REACH_SEC / this.shape.frameSec) * this.shape.frameBytes : 0;
    return position < this.made + reach || this.state === 'whole';
  }

  public start(): void {
    if (this.state === 'waiting') {
      this.state = 'making';
      this.owner.begin();
    }
  }

  public begin(
    engine: EnginePort,
    tracks: OutsideTracks,
    audiopath: string,
    settings: AudioOutputSettings,
  ): void {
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
  public reader(start: number, signal: AbortSignal): RenditionReader {
    const reader: Reader = { at: start };
    this.readers.add(reader);
    clearTimeout(this.idleTimer);
    const leave = (): void => {
      signal.removeEventListener('abort', leave);
      if (this.readers.delete(reader)) {
        this.wake();
        this.settle();
        this.rest();
        this.owner.changed();
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    if (signal.aborted) {
      leave();
    }
    return {
      leave,
      ready: async () => {
        while (this.readers.has(reader) && this.isUnderWay && this.made <= start) {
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
    this.rest();
    this.wake();
    this.owner.changed();
  }

  /** The track stopped before its end. What there is can still be read; nothing starts from it. */
  private break(refusal: Extract<OutsideTrack, { ok: false }> | null = null): void {
    if (!this.isUnderWay) {
      return;
    }
    this.state = 'broken';
    this.refusal = refusal;
    this.letGo();
    this.owner.gone();
    this.wake();
    this.owner.changed();
  }

  public stop(): void {
    clearTimeout(this.idleTimer);
    this.break();
    this.letGo();
    this.owner.gone();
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

  /**
   * Nobody reads this any more: keep it for a while, in case they come back.
   *
   * Not called for audio that comes in, or a track would be kept for as long as it is being made.
   */
  public rest(): void {
    if (this.readers.size > 0 || this.state === 'broken') {
      return;
    }
    const { ms, wholeMs, giveWayMs } = this.owner.idle;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => this.stop(),
      this.state === 'whole' ? wholeMs : this.owner.wanted() ? giveWayMs : ms,
    );
    this.idleTimer.unref();
  }

  /** After anything moved: drop what was read by all, and make on only while there is room. */
  private settle(): void {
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
