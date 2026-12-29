import { AirplayStreamSession } from '@/adapters/outputs/airplay/airplayStreamSession';
import { PcmRing } from '@/adapters/outputs/airplay/pcmRing';
import type { BeolinkPlace, BeolinkPlayback } from '@/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkPacer } from '@/adapters/outputs/beolink/beolinkPacer';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';
import type { AudioOutputSettings } from '@/ports/types/audioFormat';
import type { PlaybackSession } from '@/ports/types/playback';
import type { SessionKey } from '@/ports/types/SessionKey';
import { buildBaseUrl, resolveAbsoluteUrl } from '@/shared/streamUrl';

/** Audio to have in hand before the products are given any. */
const PRIME_MS = 250;

type Player = {
  readonly playback: BeolinkPlayback;
  readonly place: BeolinkPlace;
};

/**
 * Music on the BeoLink network, whichever rooms play it. The products of those rooms are invited to it, and get
 * the same audio with the same moments on it, so they play in step. No room and no product leads: a room that
 * goes takes only its own product along.
 *
 * A product that joins by itself, from its remote or the B&O app, plays along without the server knowing it.
 */
export class BeolinkSession {
  private readonly ring = new PcmRing();
  private readonly pacer: BeolinkPacer;
  private readonly stream: AirplayStreamSession;
  private holders = 0;
  private streamId: string | null = null;
  /** The products of the rooms, with what to do when one goes by itself. */
  private readonly members = new Map<string, () => void>();
  /** Those that are to be heard now. */
  private readonly heard = new Set<string>();
  private player: Promise<Player> | null = null;
  private playback: BeolinkPlayback | null = null;
  private closing: Promise<void> = Promise.resolve();
  /** Tells the position every second, as the products do; an output only hears of other changes. */
  private ticker: NodeJS.Timeout | null = null;

  private constructor(
    private readonly key: SessionKey,
    private readonly zoneId: number,
    private readonly ports: OutputPorts,
    leadMs: number,
  ) {
    this.pacer = new BeolinkPacer(this.ring, leadMs);
    this.stream = new AirplayStreamSession(zoneId, ports.engine, () => key);
    this.stream.setOnResubscribe((next) => {
      this.forget();
      this.ring.attach(next);
    });
  }

  /** The session of the music a room plays now, with a hold on it. */
  public static hold(zoneId: number, ports: OutputPorts, leadMs: number): BeolinkSession {
    const key = ports.audioManager.keyOfRoom(zoneId);
    const { sessions } = ports.beolink;
    const session = sessions.get(key) ?? new BeolinkSession(key, zoneId, ports, leadMs);
    sessions.set(key, session);
    session.holders++;
    return session;
  }

  public release(): void {
    if (--this.holders) return;
    if (this.ports.beolink.sessions.get(this.key) === this) this.ports.beolink.sessions.delete(this.key);
    this.ring.detach();
    this.forget();
    this.stream.dispose();
  }

  public isOf(key: SessionKey): boolean {
    return this.key === key;
  }

  public plays(stream: string | undefined): boolean {
    return this.streamId !== null && this.streamId === stream;
  }

  /** What is to be played. Every room of the music says so; only the first of them changes anything. */
  public setMusic({ playbackSource, stream }: PlaybackSession, settings: AudioOutputSettings): void {
    if (this.plays(stream?.id)) return;
    const other = this.streamId !== null;
    this.streamId = stream?.id ?? null;
    this.stream.setPlaybackSource(playbackSource, settings);
    if (!other) return;
    // What the products already hold of the music before plays out; the rest of it is dropped.
    if (!this.pacer.running) this.forget();
    this.stream.switchTrack();
  }

  /** Has a product play along. The first one hears nothing before `run`; `onLeave` is for one that goes by itself. */
  public async join(jid: string, onLeave: () => void): Promise<void> {
    this.members.set(jid, onLeave);
    try {
      await this.ports.beolink.reach(jid);
      if (!this.members.has(jid)) return;
      const { playback } = await (this.player ??= this.open());
      if (!this.members.has(jid)) return;
      await playback.invite(jid);
      if (!this.members.has(jid)) {
        await playback.dismiss(jid);
        return;
      }
      if (!this.pacer.running && !(await this.ring.waitForPrime(PRIME_MS))) throw new Error('no audio');
    } catch (err) {
      await this.leave(jid);
      throw err;
    }
  }

  /** Makes a product that joined heard. */
  public run(jid: string): void {
    if (!this.playback || !this.members.has(jid)) return;
    this.heard.add(jid);
    this.feed();
    if (!this.pacer.running) this.pacer.start((pcm, playAt) => this.playback?.write(pcm, playAt));
    this.ticker ??= setInterval(() => this.tell(), 1000);
  }

  /** Ahead of `leave`, or of `run` again. When nobody is left to hear it no more audio goes out, and what was not heard yet is kept. */
  public hush(jid: string): void {
    if (!this.heard.delete(jid) || this.heard.size) return;
    this.pacer.stop();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  public async leave(jid: string): Promise<void> {
    if (!this.members.delete(jid)) return;
    this.hush(jid);
    if (this.members.size) {
      await this.playback?.dismiss(jid);
      return;
    }
    const { player } = this;
    this.player = null;
    this.playback = null;
    this.closing = (async () => {
      const opened = await player?.catch(() => null);
      await opened?.playback.stop();
      opened?.place.release();
    })();
    await this.closing;
  }

  /** Has what plays shown on the products, and in the B&O app. */
  public tell(session: PlaybackSession | null = this.ports.audioManager.getSession(this.key)): void {
    if (!session?.metadata || !this.playback) return;
    const { metadata, cover, stream, elapsed, duration } = session;
    const station = metadata.station?.trim();
    const baseUrl = buildBaseUrl({ host: this.ports.config.getSystemConfig().audioserver.ip });
    const image = resolveAbsoluteUrl(baseUrl, metadata.coverurl?.trim()) ?? (cover ? resolveAbsoluteUrl(baseUrl, stream.coverUrl) : null);
    this.playback.nowPlaying(
      {
        title: metadata.title || station || '',
        artist: metadata.artist,
        album: metadata.album || station,
        ...(image ? { image } : {}),
        ...(!metadata.isRadio && duration > 0 ? { duration } : {}),
      },
      Number.isFinite(elapsed) ? elapsed : 0,
    );
  }

  private async open(): Promise<Player> {
    // Products still leaving cannot be asked back.
    await this.closing.catch(() => undefined);
    const place = await this.ports.beolink.take(this.zoneId);
    try {
      this.feed();
      const playback = await place.room.play();
      playback.on('leave', (jid) => this.members.get(jid)?.());
      if (this.members.size) this.playback = playback;
      this.tell();
      return { playback, place };
    } catch (err) {
      place.release();
      this.player = null;
      throw err;
    }
  }

  private feed(): void {
    const stream = this.stream.getStream();
    if (!stream) throw new Error('no audio');
    this.ring.attach(stream);
  }

  private forget(): void {
    this.ring.clear();
    this.pacer.clear();
  }
}
