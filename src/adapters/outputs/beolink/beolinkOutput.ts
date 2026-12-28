import type { OutputConfigDefinition, PreferredOutput, ZoneOutput } from '@/ports/OutputsTypes';
import type { PlaybackSession } from '@/ports/types/playback';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';
import { AirplayStreamSession } from '@/adapters/outputs/airplay/airplayStreamSession';
import { PcmRing } from '@/adapters/outputs/airplay/pcmRing';
import { message, type BeolinkLease, type BeolinkPlayback } from '@/adapters/outputs/beolink/beolinkNetwork';
import { followBeolinkLevel, setBeolinkLevel } from '@/adapters/outputs/beolink/beolinkLevel';
import { BeolinkPacer } from '@/adapters/outputs/beolink/beolinkPacer';
import { BEOLINK_OUTPUT_ID, type BeolinkOutputSettings } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';
import { buildBaseUrl, resolveAbsoluteUrl } from '@/shared/streamUrl';

/** How far ahead audio is sent. The products give each other two seconds; a BeoSound Shape plays clean on this. */
const LEAD_MS = 500;
/** Audio to have in hand before the product is given any. */
const PRIME_MS = 250;
/** The top of the scale the products of this generation have. */
const MAX_LEVEL = 90;
/** The product repeats every level it is given. Within this time of ours, what it says is such an echo. */
const ECHO_MS = 500;
/** Lets a knob that turns come to rest. */
const TURN_MS = 150;
/** A product that is let go returns to its own level some seconds later, also when it plays here again by then. */
const FALLBACK_MS = 5000;

export const BEOLINK_OUTPUT_DEFINITION: OutputConfigDefinition = {
  id: BEOLINK_OUTPUT_ID,
  label: 'BeoLink',
  description:
    'A Bang & Olufsen product, played to over BeoLink Multiroom. For products from before Mozart, such as BeoSound Shape, BeoSound Core and BeoVision Eclipse.',
  fields: [
    {
      id: 'jid',
      label: 'Product',
      type: 'text',
      placeholder: '1234.1234567.12345678@products.bang-olufsen.com',
      required: true,
      description: 'The name of the product on the BeoLink network. Filled in by the search.',
    },
    {
      id: 'host',
      label: 'Address',
      type: 'text',
      placeholder: '192.168.1.120',
      advanced: true,
      description: 'Where the product was found. The server follows it when it moves.',
    },
  ],
};

/**
 * Plays a zone on a B&O product over BeoLink Multiroom.
 *
 * The room leads a session and the product listens. It plays out what it holds, so a pause
 * lets it go, which makes it silent at once; to resume it is asked again.
 */
export class BeolinkOutput implements ZoneOutput {
  public readonly type = BEOLINK_OUTPUT_ID;
  private readonly log = createLogger('Output', 'BeoLink');
  private readonly lease: BeolinkLease;
  private readonly stream: AirplayStreamSession;
  private readonly ring = new PcmRing();
  private readonly pacer: BeolinkPacer;
  private playback: BeolinkPlayback | null = null;
  /** Whether the zone plays here. The product follows, some time later. */
  private wanted = false;
  private streamId: string | null = null;
  /** Tells the position every second, as the products do; an output only hears of other changes. */
  private ticker: NodeJS.Timeout | null = null;
  private volume: number | null = null;
  private volumeSending: Promise<void> | null = null;
  private volumeSentAt = 0;
  private unfollow: (() => void) | null = null;
  private heard: { level: number; timer: NodeJS.Timeout } | null = null;
  private letGoAt = 0;
  /** One thing at a time: a product that is still leaving cannot be asked back. */
  private turn: Promise<void> = Promise.resolve();

  constructor(
    private readonly zoneId: number,
    private readonly zoneName: string,
    private readonly settings: BeolinkOutputSettings,
    private readonly ports: OutputPorts,
    private readonly leadMs = LEAD_MS,
  ) {
    this.lease = ports.beolink.open(zoneId, zoneName);
    this.pacer = new BeolinkPacer(this.ring, leadMs);
    this.stream = new AirplayStreamSession(zoneId, ports.engine, () => ports.audioManager.keyOfRoom(zoneId));
    this.stream.setOnResubscribe((next) => {
      this.forget();
      this.ring.attach(next);
    });
  }

  public async play(session: PlaybackSession): Promise<void> {
    if (!session.playbackSource) {
      this.fail('beolink no source');
      return;
    }
    const other = this.streamId !== null && this.streamId !== session.stream?.id;
    this.streamId = session.stream?.id ?? null;
    this.stream.setPlaybackSource(session.playbackSource, this.ports.zoneAudioPrefs.getEffectiveOutputSettings(this.zoneId));
    // What the product already holds of the music before plays out; the rest of it is dropped.
    if (other) this.stream.switchTrack();
    await this.begin();
  }

  public async pause(_session: PlaybackSession | null): Promise<void> {
    await this.end();
  }

  public async resume(session: PlaybackSession | null): Promise<void> {
    if (session && session.stream?.id !== this.streamId) {
      await this.play(session);
      return;
    }
    await this.begin();
  }

  public async stop(_session: PlaybackSession | null): Promise<void> {
    const ended = this.end();
    this.ring.detach();
    this.forget();
    this.stream.dispose();
    this.streamId = null;
    await ended;
  }

  public async setVolume(level: number): Promise<void> {
    if (!Number.isFinite(level)) return;
    const next = Math.min(MAX_LEVEL, Math.max(0, Math.round(level)));
    if (next === this.volume) return;
    this.volume = next;
    // At rest the product keeps its own level; it gets ours when it starts to play.
    if (this.playback) await this.sendVolume();
  }

  public async updateMetadata(session: PlaybackSession | null): Promise<void> {
    if (session && this.playback) this.tell(this.playback, session);
  }

  public getPreferredOutput(): PreferredOutput {
    return { profile: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16, prebufferBytes: 256 * 1024 };
  }

  public getLatencyMs(): number {
    return this.leadMs;
  }

  public async dispose(): Promise<void> {
    await this.stop(null);
    this.lease.release();
  }

  private begin(): Promise<void> {
    if (this.wanted) return this.turn;
    this.wanted = true;
    return this.inTurn(async () => {
      if (!this.wanted) return;
      try {
        if (this.playback) {
          // Stopped or paused, and wanted again before the product was let go.
          this.feed();
          this.run(this.playback);
          return;
        }
        await this.invite();
      } catch (err) {
        if (!this.wanted) return;
        this.wanted = false;
        this.log.warn('BeoLink product does not play', { zoneId: this.zoneId, message: message(err) });
        this.fail(`beolink ${message(err)}`);
      }
    });
  }

  private end(): Promise<void> {
    this.wanted = false;
    this.pacer.stop();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.unfollow?.();
    this.unfollow = null;
    if (this.heard) clearTimeout(this.heard.timer);
    this.heard = null;
    return this.inTurn(async () => {
      if (this.wanted) return;
      const { playback } = this;
      this.playback = null;
      if (!playback) return;
      await playback.stop();
      this.letGoAt = Date.now();
    });
  }

  private async invite(): Promise<void> {
    const { jid } = this.settings;
    const room = await this.lease.room();
    await this.ports.beolink.reach(jid);
    if (!this.wanted) return;
    this.feed();
    const playback = await room.play({ source: this.zoneName });
    try {
      playback.on('leave', () => this.left(playback));
      this.tellNow(playback);
      await playback.invite(jid);
      if (!(await this.ring.waitForPrime(PRIME_MS))) throw new Error('no audio');
    } catch (err) {
      await playback.stop();
      throw err;
    }
    // Paused or stopped while the product was being asked.
    if (!this.wanted) {
      await playback.stop();
      return;
    }
    this.playback = playback;
    // Before the audio, so it never starts at a level that was left behind.
    await this.sendVolume();
    if (this.playback !== playback || !this.wanted) return;
    this.run(playback);
    this.log.info('BeoLink product plays', { zoneId: this.zoneId });
  }

  private tellNow(playback: BeolinkPlayback): void {
    const { audioManager } = this.ports;
    const session = audioManager.getSession(audioManager.keyOfRoom(this.zoneId));
    if (session) this.tell(playback, session);
  }

  /** Has the product, and with it the B&O app, show what plays. */
  private tell(playback: BeolinkPlayback, { metadata, cover, stream, elapsed, duration }: PlaybackSession): void {
    if (!metadata) return;
    const station = metadata.station?.trim();
    const baseUrl = buildBaseUrl({ host: this.ports.config.getSystemConfig().audioserver.ip });
    const image = resolveAbsoluteUrl(baseUrl, metadata.coverurl?.trim()) ?? (cover ? resolveAbsoluteUrl(baseUrl, stream.coverUrl) : null);
    playback.nowPlaying(
      {
        title: metadata.title || station || this.zoneName,
        artist: metadata.artist,
        album: metadata.album || station,
        ...(image ? { image } : {}),
        ...(!metadata.isRadio && duration > 0 ? { duration } : {}),
      },
      Number.isFinite(elapsed) ? elapsed : 0,
    );
  }

  private feed(): void {
    const stream = this.stream.getStream();
    if (!stream) throw new Error('no audio');
    this.ring.attach(stream);
  }

  private run(playback: BeolinkPlayback): void {
    if (!this.pacer.running) this.pacer.start((pcm, playAt) => playback.write(pcm, playAt));
    this.unfollow ??= followBeolinkLevel(() => this.host, (level) => this.hear(level));
    this.ticker ??= setInterval(() => this.tellNow(playback), 1000);
  }

  /** The product went by itself: somebody chose another source on it, or it was switched off. */
  private left(playback: BeolinkPlayback): void {
    if (this.playback !== playback || !this.wanted) return;
    this.log.info('BeoLink product left; stopping zone', { zoneId: this.zoneId });
    void this.end();
    this.ports.zoneManager.handleCommand(this.zoneId, 'stop');
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    this.turn = this.turn.then(work).catch((err: unknown) => {
      this.log.warn('BeoLink output failed', { zoneId: this.zoneId, message: message(err) });
    });
    return this.turn;
  }

  private forget(): void {
    this.ring.clear();
    this.pacer.clear();
  }

  private fail(reason: string): void {
    this.ports.outputHandlers.onOutputError(this.zoneId, reason);
  }

  /** Sends the level we are at. While one is on its way, only the last of those after it is sent. */
  private sendVolume(): Promise<void> {
    return (this.volumeSending ??= (async () => {
      try {
        let sent: number | null = null;
        while (this.volume !== null && this.volume !== sent) {
          sent = this.volume;
          await this.putVolume(sent);
        }
      } finally {
        this.volumeSending = null;
      }
    })());
  }

  private async putVolume(level: number): Promise<void> {
    const { host } = this;
    if (!host) return;
    try {
      await setBeolinkLevel(host, level);
    } catch (err) {
      this.log.warn('BeoLink volume not set', { zoneId: this.zoneId, level, message: message(err) });
    }
    this.volumeSentAt = Date.now();
  }

  private get host(): string | undefined {
    return this.ports.beolink.addressOf(this.settings.jid) ?? this.settings.host;
  }

  /** The product says its level: ours, or one that was set on the product. */
  private hear(level: number): void {
    if (this.heard) clearTimeout(this.heard.timer);
    const echo = this.volumeSentAt + ECHO_MS - Date.now();
    this.heard = { level, timer: setTimeout(() => this.follow(level), Math.max(TURN_MS, echo)) };
  }

  private follow(level: number): void {
    this.heard = null;
    if (!this.playback || level === this.volume) return;
    if (this.volumeSending || Date.now() < this.volumeSentAt + ECHO_MS) {
      this.hear(level);
      return;
    }
    if (Date.now() < this.letGoAt + FALLBACK_MS) {
      this.log.info('BeoLink product went back to its own level; ours is set again', { zoneId: this.zoneId, level });
      void this.sendVolume();
      return;
    }
    this.volume = level;
    this.ports.zoneManager.handleCommand(this.zoneId, 'volume_set', String(level));
  }
}
