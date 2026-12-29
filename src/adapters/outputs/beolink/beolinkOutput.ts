import { WebProduct, type PlaybackCommand } from '@sonn-audio/node-beolink';
import type { OutputConfigDefinition, OutputSyncStatus, PreferredOutput, ZoneOutput } from '@/ports/OutputsTypes';
import type { PlaybackSession } from '@/ports/types/playback';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';
import { delayStatus } from '@/adapters/outputs/delayStatus';
import { message, type BeolinkLease } from '@/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkSession } from '@/adapters/outputs/beolink/beolinkSession';
import { BEOLINK_OUTPUT_ID, type BeolinkOutputSettings } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';

/** How far ahead audio is sent. The products give each other two seconds; a BeoSound Shape plays clean on this. */
const LEAD_MS = 500;
/**
 * A product that starts to play takes its own level once more, shortly after it got that of the room, as it does a
 * few seconds after it was let go. For this long it is set back, and no level it says is somebody turning it.
 */
const SETTLE_MS = 3000;

/**
 * How long a paused product stays in the session, on silence. It goes on within a second then, where one that was
 * let go has to be asked again, and falls back to its own level meanwhile.
 */
const HOLD_MS = 30_000;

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
    {
      id: 'latencyMs',
      label: 'Delay (ms)',
      type: 'number',
      placeholder: '0',
      advanced: true,
      description: 'What the product and an amplifier behind it add to the sound. In a group with other kinds of speakers, higher = this room plays earlier.',
    },
  ],
};

/**
 * Plays a zone on a B&O product over BeoLink Multiroom, in the session of the music the zone plays: rooms in a
 * group share it.
 *
 * At a pause the product stays for a while, on silence. After that it is let go, so it can go off by itself, and
 * to resume it is asked again.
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
  private settling: NodeJS.Timeout | null = null;
  private holding: NodeJS.Timeout | null = null;
  /** One thing at a time: a product that is still leaving cannot be asked back. */
  private turn: Promise<void> = Promise.resolve();
  private delayMs: number;

  constructor(
    private readonly zoneId: number,
    private readonly settings: BeolinkOutputSettings,
    private readonly ports: OutputPorts,
    private readonly leadMs = LEAD_MS,
    private readonly holdMs = HOLD_MS,
  ) {
    this.lease = ports.beolink.open(zoneId);
    this.delayMs = settings.latencyMs ?? 0;
    this.product = new WebProduct(() => ports.beolink.addressOf(settings.jid) ?? settings.host ?? '');
  }

  public async play(session: PlaybackSession): Promise<void> {
    if (!session.playbackSource) {
      this.fail('beolink no source');
      return;
    }
    // The zone joined other music, or has its own again.
    if (this.session && !this.session.isOf(this.ports.audioManager.keyOfRoom(this.zoneId))) void this.quit();
    this.session ??= BeolinkSession.hold(this.zoneId, this.ports, this.leadMs);
    this.session.setMusic(session, this.ports.zoneAudioPrefs.getEffectiveOutputSettings(this.zoneId));
    await this.begin(this.session);
  }

  public async pause(_session: PlaybackSession | null): Promise<void> {
    if (!this.joined) {
      await this.end();
      return;
    }
    this.hold(this.joined);
  }

  private hold(joined: BeolinkSession): void {
    this.wanted = false;
    joined.pause(this.settings.jid);
    this.stopHolding();
    this.holding = setTimeout(() => void this.end(), this.holdMs);
  }

  public async resume(session: PlaybackSession | null): Promise<void> {
    if (session && !this.session?.plays(session.stream?.id)) await this.play(session);
    else if (this.session) await this.begin(this.session);
  }

  /** Radio cannot go on where it was, so a room that pauses it stops its outputs, and says after that that it is paused. */
  public async stop(_session: PlaybackSession | null): Promise<void> {
    const { joined } = this;
    if (joined) {
      this.wanted = false;
      joined.hush(this.settings.jid);
      await new Promise((resolve) => setImmediate(resolve));
      if (this.wanted) return;
      if (this.joined === joined && this.ports.zoneManager.getZoneState(this.zoneId)?.mode === 'pause') {
        this.hold(joined);
        return;
      }
    }
    await this.quit();
  }

  private async quit(): Promise<void> {
    const { session } = this;
    const ended = this.end();
    this.session = null;
    await ended;
    session?.release();
  }

  public async setVolume(level: number): Promise<void> {
    // At rest the product keeps its own level; it gets the room's when it starts to play.
    if ((this.settling || this.joined?.hasRoomLevel(this.settings.jid)) && Number.isFinite(level)) await this.sendVolume(level);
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

  /** What the product and all behind it add to the sound, for when it plays with an output of another kind. */
  public setLatencyMs(ms: number): void {
    this.delayMs = Math.max(0, Math.round(ms));
    this.joined?.setDelay(this.settings.jid, this.delayMs);
  }

  public getSyncStatus(): OutputSyncStatus {
    return delayStatus(this.delayMs, this.leadMs);
  }

  public async dispose(): Promise<void> {
    await this.quit();
    this.lease.release();
  }

  private begin(session: BeolinkSession): Promise<void> {
    if (this.wanted) return this.turn;
    this.wanted = true;
    this.stopHolding();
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
    this.stopHolding();
    if (this.settling) clearTimeout(this.settling);
    this.settling = null;
    return this.inTurn(async () => {
      const { joined } = this;
      if (!joined || (this.wanted && this.session === joined)) return;
      this.joined = null;
      await joined.leave(jid);
    });
  }

  private stopHolding(): void {
    if (this.holding) clearTimeout(this.holding);
    this.holding = null;
  }

  private async join(session: BeolinkSession): Promise<void> {
    const { jid } = this.settings;
    await session.join(jid, { left: () => this.left(session), saysLevel: (level) => this.saysLevel(level), pressed: (command) => this.pressed(command) });
    this.joined = session;
    session.setDelay(jid, this.delayMs);
    // Paused or stopped while the product was being asked: its turn to leave comes next.
    if (!this.wanted) return;
    // Before the audio, so it never starts at a level that was left behind.
    await this.sendRoomVolume(Date.now() + WAKE_MS);
    if (!this.wanted || this.session !== session) return;
    session.run(jid);
    this.settling = setTimeout(() => {
      this.settling = null;
      void this.sendRoomVolume().then(() => session.setHasRoomLevel(jid));
    }, SETTLE_MS);
    this.log.info('BeoLink product plays', { zoneId: this.zoneId });
  }

  private pressed(command: PlaybackCommand): void {
    if (!this.ports.beolink.pressed(this.zoneId, command)) this.ports.zoneManager.handleCommand(this.zoneId, command);
  }

  private saysLevel(level: number): void {
    if (this.settling && level !== this.ports.zoneManager.getZoneState(this.zoneId)?.volume) void this.sendRoomVolume();
  }

  /** The product went by itself: somebody chose another source on it, or it was switched off. */
  private left(session: BeolinkSession): void {
    if (this.joined !== session) return;
    if (!this.wanted) {
      // Held at a pause. To resume it is asked again.
      void this.end();
      return;
    }
    const { audioManager } = this.ports;
    if (!audioManager.getSession(audioManager.keyOfRoom(this.zoneId))) {
      // The zone has given the product up already, and a stop would reach what it plays now.
      void this.quit();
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

  /** Asked again every time: the room can be turned down while a television wakes. */
  private async sendRoomVolume(wakesBy = 0): Promise<void> {
    const level = this.ports.zoneManager.getZoneState(this.zoneId)?.volume;
    if (level === undefined) return;
    try {
      await this.product.setLevel(level);
    } catch (err) {
      if (message(err) === 'http 404' && Date.now() < wakesBy && this.wanted) {
        await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_MS));
        return this.sendRoomVolume(wakesBy);
      }
      this.log.warn('BeoLink volume not set', { zoneId: this.zoneId, level, message: message(err) });
    }
  }

  private async sendVolume(level: number): Promise<void> {
    try {
      await this.product.setLevel(level);
    } catch (err) {
      this.log.warn('BeoLink volume not set', { zoneId: this.zoneId, level, message: message(err) });
    }
  }
}
