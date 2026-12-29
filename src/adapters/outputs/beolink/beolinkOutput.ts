import { WebProduct } from '@sonn-audio/node-beolink';
import type { OutputConfigDefinition, PreferredOutput, ZoneOutput } from '@/ports/OutputsTypes';
import type { PlaybackSession } from '@/ports/types/playback';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';
import { message, type BeolinkLease } from '@/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkSession } from '@/adapters/outputs/beolink/beolinkSession';
import { BEOLINK_OUTPUT_ID, type BeolinkOutputSettings } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';

/** How far ahead audio is sent. The products give each other two seconds; a BeoSound Shape plays clean on this. */
const LEAD_MS = 500;
/** A product that is let go returns to its own level about two seconds later, also when it plays here again by then. */
const FALLBACK_MS = 2500;

/** A television is off when it is asked, and has no level to set until it is on. */
const WAKE_MS = 8000;
const WAKE_RETRY_MS = 200;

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
 * Plays a zone on a B&O product over BeoLink Multiroom, in the session of the music the zone plays: rooms in a
 * group share it.
 *
 * A product plays out what it holds, so a pause lets it go, which makes it silent at once; to resume it
 * is asked again.
 */
export class BeolinkOutput implements ZoneOutput {
  public readonly type = BEOLINK_OUTPUT_ID;
  private readonly log = createLogger('Output', 'BeoLink');
  private readonly lease: BeolinkLease;
  private readonly product: WebProduct;
  /** The music the zone plays, from play to stop. */
  private session: BeolinkSession | null = null;
  /** The music the product plays. It follows, some time later. */
  private joined: BeolinkSession | null = null;
  /** Whether the zone is to be heard. */
  private wanted = false;
  private fallback: NodeJS.Timeout | null = null;
  private letGoAt = 0;
  /** One thing at a time: a product that is still leaving cannot be asked back. */
  private turn: Promise<void> = Promise.resolve();

  constructor(
    private readonly zoneId: number,
    private readonly settings: BeolinkOutputSettings,
    private readonly ports: OutputPorts,
    private readonly leadMs = LEAD_MS,
  ) {
    this.lease = ports.beolink.open(zoneId);
    this.product = new WebProduct(() => ports.beolink.addressOf(settings.jid) ?? settings.host ?? '');
  }

  public async play(session: PlaybackSession): Promise<void> {
    if (!session.playbackSource) {
      this.fail('beolink no source');
      return;
    }
    // The zone joined other music, or has its own again.
    if (this.session && !this.session.isOf(this.ports.audioManager.keyOfRoom(this.zoneId))) void this.stop(null);
    this.session ??= BeolinkSession.hold(this.zoneId, this.ports, this.leadMs);
    this.session.setMusic(session, this.ports.zoneAudioPrefs.getEffectiveOutputSettings(this.zoneId));
    await this.begin(this.session);
  }

  public async pause(_session: PlaybackSession | null): Promise<void> {
    await this.end();
  }

  public async resume(session: PlaybackSession | null): Promise<void> {
    if (session && !this.session?.plays(session.stream?.id)) await this.play(session);
    else if (this.session) await this.begin(this.session);
  }

  public async stop(_session: PlaybackSession | null): Promise<void> {
    const { session } = this;
    const ended = this.end();
    this.session = null;
    await ended;
    session?.release();
  }

  public async setVolume(level: number): Promise<void> {
    // At rest the product keeps its own level; it gets the room's when it starts to play.
    if (this.joined && Number.isFinite(level)) await this.sendVolume(level);
  }

  public async updateMetadata(session: PlaybackSession | null): Promise<void> {
    if (session) this.joined?.tell(session);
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

  private begin(session: BeolinkSession): Promise<void> {
    if (this.wanted) return this.turn;
    this.wanted = true;
    return this.inTurn(async () => {
      if (!this.wanted || this.session !== session) return;
      try {
        // Joined still when it was stopped or paused, and wanted again before the product was let go.
        if (this.joined === session) session.run(this.settings.jid);
        else await this.join(session);
      } catch (err) {
        this.joined = null;
        if (!this.wanted || this.session !== session) return;
        this.wanted = false;
        this.log.warn('BeoLink product does not play', { zoneId: this.zoneId, message: message(err) });
        this.fail(`beolink ${message(err)}`);
      }
    });
  }

  private end(): Promise<void> {
    const { jid } = this.settings;
    this.wanted = false;
    if (this.joined) this.joined.hush(jid);
    // Asked and not here yet, as a television that is waking up: not waited for.
    else void this.session?.leave(jid);
    if (this.fallback) clearTimeout(this.fallback);
    this.fallback = null;
    return this.inTurn(async () => {
      const { joined } = this;
      if (!joined || (this.wanted && this.session === joined)) return;
      this.joined = null;
      await joined.leave(jid);
      this.letGoAt = Date.now();
    });
  }

  private async join(session: BeolinkSession): Promise<void> {
    const { jid } = this.settings;
    await session.join(jid, () => this.left(session));
    this.joined = session;
    // Paused or stopped while the product was being asked: its turn to leave comes next.
    if (!this.wanted) return;
    // Before the audio, so it never starts at a level that was left behind.
    const level = this.ports.zoneManager.getZoneState(this.zoneId)?.volume;
    if (level !== undefined) await this.sendVolume(level, Date.now() + WAKE_MS);
    if (!this.wanted || this.session !== session) return;
    session.run(jid);
    const left = this.letGoAt + FALLBACK_MS - Date.now();
    if (level !== undefined && left > 0) this.fallback = setTimeout(() => void this.sendVolume(level), left);
    this.log.info('BeoLink product plays', { zoneId: this.zoneId });
  }

  /** The product went by itself: somebody chose another source on it, or it was switched off. */
  private left(session: BeolinkSession): void {
    if (this.joined !== session || !this.wanted) return;
    const { audioManager } = this.ports;
    if (!audioManager.getSession(audioManager.keyOfRoom(this.zoneId))) {
      // The zone has given the product up already, and a stop would reach what it plays now.
      void this.stop(null);
      return;
    }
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

  private fail(reason: string): void {
    this.ports.outputHandlers.onOutputError(this.zoneId, reason);
  }

  private async sendVolume(level: number, wakesBy = 0): Promise<void> {
    try {
      await this.product.setLevel(level);
    } catch (err) {
      if (message(err) === 'http 404' && Date.now() < wakesBy && this.wanted) {
        await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_MS));
        return this.sendVolume(level, wakesBy);
      }
      this.log.warn('BeoLink volume not set', { zoneId: this.zoneId, level, message: message(err) });
    }
  }
}
