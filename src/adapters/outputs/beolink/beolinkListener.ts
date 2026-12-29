import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';
import type { AudioChunk, Room } from '@sonn-audio/node-beolink';
import type { HeardSource } from '@/ports/types/heardSource';

const FRAME_BYTES = 4;
/** Audio is there about two seconds early. What has not come by this long ahead is not waited for. */
const LATEST_MS = 1000;
/** More than this out of place is a gap or a repeat; less is the clocks drifting apart. */
const GAP_MS = 10;
const DRIFT_FRAMES = 4;
const FIRST_AUDIO_MS = 5000;
/** Nobody reads any more. */
const MOST_BYTES = 48_000 * FRAME_BYTES * 10;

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

/** The part of a library room used here. */
export type ListeningRoom = Pick<Room, 'listen' | 'leave' | 'on' | 'off'>;

/** Listens along with what a product plays. `onEnd` is for when that ends by itself. */
export async function listenAlong(room: ListeningRoom, jid: string, source: string, onEnd: () => void): Promise<HeardSource> {
  let heard: TimedPcm | null = null;
  let filler: NodeJS.Timeout | null = null;
  let first = (_pcm: TimedPcm): void => undefined;
  const started = new Promise<TimedPcm>((resolve) => (first = resolve));
  const hear = ({ pcm, playAt, sampleRate }: AudioChunk): void => {
    if (playAt === null) return;
    heard ??= new TimedPcm(sampleRate);
    // The product went on to something in another format.
    if (heard.sampleRate !== sampleRate || heard.stream.writableLength > MOST_BYTES) {
      ended();
      return;
    }
    heard.push(pcm, performance.now() + Number(playAt - process.hrtime.bigint()) / 1e6);
    first(heard);
  };
  const close = (): void => {
    if (filler) clearInterval(filler);
    room.off('audio', hear);
    room.off('end', ended);
    heard?.stream.end();
  };
  let over = false;
  const stop = async (): Promise<void> => {
    if (over) return;
    over = true;
    close();
    await room.leave();
  };
  const ended = (): void => {
    if (over) return;
    void stop();
    onEnd();
  };
  room.on('audio', hear);
  let timer: NodeJS.Timeout | undefined;
  let pcm: TimedPcm;
  try {
    await room.listen(jid, source);
    pcm = await Promise.race([started, new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error('no audio')), FIRST_AUDIO_MS)))]);
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  room.on('end', ended);
  filler = setInterval(() => pcm.fill(performance.now() + LATEST_MS), 100);
  return {
    playbackSource: {
      kind: 'pipe',
      path: `beolink:${source}:${jid}`,
      format: 's16le',
      sampleRate: pcm.sampleRate,
      channels: 2,
      realTime: false,
      stream: pcm.stream,
      heardAlong: { nextAt: () => pcm.nextAt() },
    },
    stop,
  };
}
