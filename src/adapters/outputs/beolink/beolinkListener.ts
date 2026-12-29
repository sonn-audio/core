import { performance } from 'node:perf_hooks';
import type { AudioChunk, Room, Signal } from '@sonn-audio/node-beolink';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { TimedPcm } from '@/shared/audio/timedPcm';

const FRAME_BYTES = 4;
/** Audio is there about two seconds early. What has not come by this long ahead is not waited for. */
const LATEST_MS = 1000;
const FIRST_AUDIO_MS = 5000;
/** Nobody reads any more. */
const MOST_BYTES = 48_000 * FRAME_BYTES * 10;

/** The part of a library room used here. */
export type ListeningRoom = Pick<Room, 'session' | 'signal' | 'listen' | 'leave' | 'on' | 'off'>;

/** Listens along with what a product plays, in the session the room has with it already when there is one. */
export async function listenAlong(room: ListeningRoom, jid: string, source: string, onEnd: HeardEnd): Promise<HeardSource> {
  let first: PlaybackSource | null = null;
  const stop = await listenForSignal(room, jid, source, null, (sound) => (first ??= sound), onEnd);
  return { playbackSource: first!, stop };
}

/**
 * The same for a source that is there without a sound too, such as a turntable. `onSignal` gets the sound when it
 * begins, and null when it has been quiet for too long. Without a `signal` everything is sound.
 */
export async function listenForSignal(room: ListeningRoom, jid: string, source: string, signal: Signal | null, onSignal: (sound: PlaybackSource | null) => void, onEnd: HeardEnd): Promise<() => Promise<void>> {
  let heard: TimedPcm | null = null;
  let rate: number | null = null;
  let filler: NodeJS.Timeout | null = null;
  let first = (): void => undefined;
  const started = new Promise<void>((resolve) => (first = resolve));
  const hear = ({ pcm, playAt, sampleRate }: AudioChunk): void => {
    if (playAt === null) return;
    rate ??= sampleRate;
    // The product went on to something in another format.
    const isOtherFormat = rate !== sampleRate;
    if (isOtherFormat || (heard && heard.stream.writableLength > MOST_BYTES)) {
      ended(undefined, isOtherFormat);
      return;
    }
    const at = performance.now() + Number(playAt - process.hrtime.bigint()) / 1e6;
    const begins = !heard;
    heard ??= new TimedPcm(sampleRate);
    heard.push(pcm, at);
    if (begins) onSignal(playbackOf(heard, `beolink:${source}:${jid}`));
    first();
  };
  const change = (present: boolean): void => {
    first();
    if (present || !heard) return;
    const { stream } = heard;
    heard = null;
    onSignal(null);
    stream.end();
  };
  const close = (): void => {
    if (filler) clearInterval(filler);
    room.off('audio', hear);
    room.off('signal', change);
    room.signal = null;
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
  const ended = ({ dismissed } = { dismissed: false }, isOtherFormat = false): void => {
    if (over) return;
    void stop();
    onEnd(dismissed, isOtherFormat);
  };
  room.signal = signal;
  room.on('signal', change);
  room.on('audio', hear);
  let timer: NodeJS.Timeout | undefined;
  try {
    if (room.session?.leader !== jid || room.session.source !== source) await room.listen(jid, source);
    await Promise.race([started, new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error('no audio')), FIRST_AUDIO_MS)))]);
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  room.on('end', ended);
  filler = setInterval(() => heard?.fill(performance.now() + LATEST_MS), 100);
  return stop;
}

const playbackOf = (pcm: TimedPcm, path: string): PlaybackSource => ({
  kind: 'pipe',
  path,
  format: 's16le',
  sampleRate: pcm.sampleRate,
  channels: 2,
  realTime: false,
  stream: pcm.stream,
  heardAlong: { nextAt: () => pcm.nextAt(), bySpeaker: true },
});
