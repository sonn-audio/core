import { AirplayStreamSession } from '@/adapters/outputs/airplay/airplayStreamSession';
import { PcmRing } from '@/adapters/outputs/airplay/pcmRing';
import type { BeolinkPlace, BeolinkPlayback } from '@/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkPacer } from '@/adapters/outputs/beolink/beolinkPacer';
import type { PlaybackCommand } from '@sonn-audio/node-beolink';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';
import type { AudioOutputSettings } from '@/ports/types/audioFormat';
import type { PlaybackSession } from '@/ports/types/playback';
import type { SessionKey } from '@/ports/types/SessionKey';
import { buildBaseUrl, resolveAbsoluteUrl } from '@/shared/streamUrl';

/** Audio to have in hand before the products are given any. */
const PRIME_MS = 250;
/** A product that chose another source of ours gets this long to go over. Told to stop before that, it would stop the other. */
const GO_OVER_MS = 3000;
const goingOver = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, GO_OVER_MS).unref());

type Player = {
  readonly playback: BeolinkPlayback;
  /** Null when the product chose what plays, so it was not asked along to a place. */
  readonly place: BeolinkPlace | null;
};

/** A room whose product is in the session. */
export type BeolinkMember = {
  /** The product goes by itself. */
  left(): void;
  /** The product says its level before it is known to have that of the room. */
  saysLevel(level: number): void;
  /** Somebody pressed a key on the product, or in its app. */
  pressed(command: PlaybackCommand): void;
  /** What plays, by its name in the queue of the product. */
  place(): string | undefined;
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
  /** What each product adds to the sound. */
  private readonly delays = new Map<string, number>();
  private streamId: string | null = null;
  /** The rooms, by their product. */
  private readonly members = new Map<string, BeolinkMember>();
  /** Those that have the level of their room, so what they say of it is somebody turning it. */
  private readonly levelled = new Set<string>();
  /** Those that are to be heard now. */
  private readonly heard = new Set<string>();
  private player: Promise<Player> | null = null;
  private playback: BeolinkPlayback | null = null;
  /** The product is on a radio, and shows stations. */
  private radio = false;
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
    this.stream = new AirplayStreamSession(zoneId, ports.engine, () => key, () => (ports.groupTracker.getGroupByZone(zoneId)?.members.length ?? 1) > this.members.size, () => this.members.size > 0);
    this.stream.setOnResubscribe((next) => {
      this.forget();
      this.ring.attach(next);
      this.keepToClock();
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
    if (!this.pacer.sounding) this.forget();
    this.stream.switchTrack();
  }

  /** Has a product play along. The first one hears nothing before `run`. */
  public async join(jid: string, member: BeolinkMember): Promise<void> {
    this.members.set(jid, member);
    try {
      await this.ports.beolink.reach(jid);
      if (!this.members.has(jid)) return;
      const { playback } = await (this.player ??= this.open(jid));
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

  public hasRoomLevel(jid: string): boolean {
    return this.levelled.has(jid);
  }

  public setHasRoomLevel(jid: string): void {
    if (this.members.has(jid)) this.levelled.add(jid);
  }

  public saysLevel(jid: string, level: number): void {
    if (!this.levelled.has(jid)) this.members.get(jid)?.saysLevel(level);
  }

  /** What a product adds to the sound. All get the same audio with the same moments, so the one that adds the most counts. */
  public setDelay(jid: string, delayMs: number): void {
    this.delays.set(jid, delayMs);
    this.pacer.setDelay(Math.max(...this.delays.values()));
  }

  /** Makes a product that joined heard. */
  public run(jid: string): void {
    if (!this.playback || !this.members.has(jid)) return;
    this.heard.add(jid);
    this.feed();
    if (this.pacer.running) this.pacer.go();
    else this.pacer.start((pcm, playAt) => this.playback?.write(pcm, playAt));
    this.ticker ??= setInterval(() => {
      this.stream.findPlace();
      this.tell();
    }, 1000);
    this.playback.setPaused(false);
  }

  /** At a pause of the room, as `hush`. The products show that it stands still, so a key there has it go on. */
  public pause(jid: string): void {
    this.hush(jid);
    if (!this.heard.size) this.playback?.setPaused(true);
  }

  /** Ahead of `leave`, or of `run` again. When nobody is left to hear it the music waits, and the products get silence. */
  public hush(jid: string): void {
    if (!this.heard.delete(jid) || this.heard.size) return;
    this.pacer.hold();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  public async leave(jid: string): Promise<void> {
    if (!this.members.delete(jid)) return;
    this.delays.delete(jid);
    this.pacer.setDelay(Math.max(0, ...this.delays.values()));
    this.levelled.delete(jid);
    this.hush(jid);
    const goes = this.ports.beolink.hasChosen(jid);
    if (this.members.size) {
      const { playback } = this;
      if (goes) void goingOver().then(() => (this.members.has(jid) ? undefined : playback?.dismiss(jid))).catch(() => undefined);
      else await playback?.dismiss(jid);
      return;
    }
    this.pacer.stop();
    // Paused music waits, to go on where it was heard. What plays on for others is not held back.
    if (this.ports.audioManager.getSession(this.key)?.state !== 'paused') {
      this.ring.detach();
      this.stream.dispose();
      this.forget();
    }
    const { player } = this;
    this.player = null;
    this.playback = null;
    this.closing = (async () => {
      const opened = await player?.catch(() => null);
      if (goes) await goingOver();
      await opened?.playback.stop();
      opened?.place?.release();
    })();
    if (!goes) await this.closing;
  }

  /** Has what plays shown on the products, and in the B&O app. */
  public tell(session: PlaybackSession | null = this.ports.audioManager.getSession(this.key)): void {
    if (!session?.metadata || !this.playback) return;
    const { metadata, cover, stream, elapsed, duration } = session;
    const station = metadata.station?.trim();
    const baseUrl = buildBaseUrl({ host: this.ports.config.getSystemConfig().audioserver.ip });
    const image = resolveAbsoluteUrl(baseUrl, metadata.coverurl?.trim()) ?? (cover ? resolveAbsoluteUrl(baseUrl, stream.coverUrl) : null);
    const position = Number.isFinite(elapsed) ? elapsed : 0;
    const places = new Map<string, string>();
    for (const [jid, member] of this.members) {
      const place = member.place();
      if (place !== undefined) places.set(jid, place);
    }
    if (this.radio && metadata.isRadio) {
      const live = [metadata.artist, metadata.title].filter((text) => text && text !== station).join(' - ');
      this.playback.nowPlaying({ station: station || metadata.title || '', live, ...(image ? { image } : {}) }, position);
      return;
    }
    this.playback.nowPlaying(
      {
        title: metadata.title || station || '',
        artist: metadata.artist,
        album: metadata.album || station,
        ...(image ? { image } : {}),
        ...(!metadata.isRadio && duration > 0 ? { duration } : {}),
      },
      position,
      places,
    );
  }

  private async open(first: string): Promise<Player> {
    const chosen = this.ports.beolink.takeChosen(first);
    // Products still leaving cannot be asked back.
    if (!chosen) await this.closing.catch(() => undefined);
    const place = chosen ? null : await this.ports.beolink.take(this.zoneId);
    try {
      this.feed();
      const playback = chosen?.playback ?? (await place!.room.play());
      this.radio = chosen?.radio === true;
      // One that chose something else leaves what it had, which this may not be any more.
      playback.on('leave', (jid) => this.playback === playback && this.members.get(jid)?.left());
      playback.on('command', (command, jid) => this.playback === playback && this.members.get(jid)?.pressed(command));
      if (this.members.size) this.playback = playback;
      this.tell();
      return { playback, place };
    } catch (err) {
      place?.release();
      void chosen?.playback.stop().catch(() => undefined);
      this.player = null;
      throw err;
    }
  }

  private feed(): void {
    const stream = this.stream.getStream();
    if (!stream) throw new Error('no audio');
    this.ring.attach(stream);
    this.keepToClock();
  }

  /** The sound of what a speaker plays by itself is played along with it, and other music with the outputs of another kind. */
  private keepToClock(): void {
    const place = this.stream.startsAt;
    const from = this.ports.engine.getSessionStats(this.key).find(({ profile }) => profile === 'pcm')?.soundsAt ?? null;
    this.pacer.setOrigin(from === null ? null : from + (place?.start ?? 0) * 1000);
    this.pacer.setPlace(place);
  }

  private forget(): void {
    this.ring.clear();
    this.pacer.clear();
  }
}
