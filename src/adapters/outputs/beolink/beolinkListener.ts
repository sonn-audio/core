import { performance } from 'node:perf_hooks';
import type { AudioChunk, Room } from '@sonn-audio/node-beolink';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import { TimedPcm } from '@/shared/audio/timedPcm';

const FRAME_BYTES = 4;
/** Audio is there about two seconds early. What has not come by this long ahead is not waited for. */
const LATEST_MS = 1000;
const FIRST_AUDIO_MS = 5000;
/** Nobody reads any more. */
const MOST_BYTES = 48_000 * FRAME_BYTES * 10;

/** The part of a library room used here. */
export type ListeningRoom = Pick<Room, 'session' | 'listen' | 'leave' | 'on' | 'off'>;

/** Listens along with what a product plays, in the session the room has with it already when there is one. */
export async function listenAlong(room: ListeningRoom, jid: string, source: string, onEnd: HeardEnd): Promise<HeardSource> {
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
  const ended = ({ dismissed } = { dismissed: false }): void => {
    if (over) return;
    void stop();
    onEnd(dismissed);
  };
  room.on('audio', hear);
  let timer: NodeJS.Timeout | undefined;
  let pcm: TimedPcm;
  try {
    if (room.session?.leader !== jid || room.session.source !== source) await room.listen(jid, source);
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
      heardAlong: { nextAt: () => pcm.nextAt(), bySpeaker: true },
    },
    stop,
  };
}
