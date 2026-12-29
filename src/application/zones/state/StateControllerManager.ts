import { createLogger } from '@/shared/logging/logger';
import type { ZoneTransportCapabilities } from '@/application/zones/playback/transportCapabilities';
import type { ZoneConfig } from '@/domain/config/types';
import type { ExternalTakeover, SpeakerGroup, ZoneStateController } from '@/application/zones/state/StateController';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import { InternalStateController } from '@/application/zones/state/InternalStateController';
import { BeoLinkStateController, type BeolinkProducts } from '@/application/zones/state/BeoLinkStateController';
import { SonosStateController } from '@/application/zones/state/SonosStateController';
import { MusicAssistantStateController } from '@/application/zones/state/MusicAssistantStateController';
import { BluOsStateController } from '@/application/zones/state/BluOsStateController';
import { resolveZoneStateControllerId } from '@/application/zones/state/authorityPolicies';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { QueueItem } from '@/ports/types/queueTypes';
import { bluOsStreamBaseUrl, isSonnStreamUrl, type BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';

type StateControllerManagerOptions = {
  onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  onQueueMirror?: (zoneId: number, items: QueueItem[], currentIndex: number) => void;
  onExternalTakeover?: (zoneId: number, takeover: ExternalTakeover) => void;
  configPort: ConfigPort;
  /** Whether sonn has a session of its own on the zone, playing or paused, or is starting one (BluOS). */
  hasOwnSession?: (zoneId: number) => boolean;
  /** The key of the music a zone plays, which its stream urls carry. Unset, the zone's id. */
  musicKeyOf?: (zoneId: number) => number;
  /** Where a BluOS controller makes itself known to the output and the presets. */
  bluOsPlaybacks?: BluOsZonePlaybacks;
  beolinkProducts?: BeolinkProducts;
  /** The speaker of a zone began or ended to play along with another. */
  onSpeakerGroup?: (zoneId: number) => void;
};

export class StateControllerManager {
  private readonly log = createLogger('Zones', 'StateControllers');
  private readonly controllers = new Map<number, ZoneStateController>();
  private readonly onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  private readonly onQueueMirror?: (zoneId: number, items: QueueItem[], currentIndex: number) => void;
  private readonly onExternalTakeover?: (zoneId: number, takeover: ExternalTakeover) => void;
  private readonly configPort: ConfigPort;
  private readonly hasOwnSession?: (zoneId: number) => boolean;
  private readonly musicKeyOf: (zoneId: number) => number;
  private readonly bluOsPlaybacks?: BluOsZonePlaybacks;
  private readonly beolinkProducts?: BeolinkProducts;
  private readonly onSpeakerGroup?: (zoneId: number) => void;

  constructor(options: StateControllerManagerOptions) {
    this.hasOwnSession = options.hasOwnSession;
    this.musicKeyOf = options.musicKeyOf ?? ((zoneId) => zoneId);
    this.bluOsPlaybacks = options.bluOsPlaybacks;
    this.beolinkProducts = options.beolinkProducts;
    this.onSpeakerGroup = options.onSpeakerGroup;
    this.onStatePatch = options.onStatePatch;
    this.onQueueMirror = options.onQueueMirror;
    this.onExternalTakeover = options.onExternalTakeover;
    this.configPort = options.configPort;
  }

  public getTransportCapabilities(zoneId: number): ZoneTransportCapabilities | null {
    try {
      return this.controllers.get(zoneId)?.getTransportCapabilities?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The zone whose speaker leads the group this zone's speaker is a member of on the devices, as
   * grouped in the speakers' own app; null when it leads or plays alone, or when its leader is no
   * zone of ours.
   */
  public speakerGroupLeaderOf(zoneId: number): number | null {
    const own = this.speakerGroupOf(zoneId);
    if (!own || own.coordinatorId === own.playerId) return null;
    for (const candidate of this.controllers.keys()) {
      const leader = candidate !== zoneId ? this.speakerGroupOf(candidate) : null;
      // Only a speaker that says it leads: while Sonos regroups, each connection learns of it in
      // its own time, and two speakers can each name the other as leader for a moment. A command
      // handed to the leader would then go round between the two.
      if (leader?.playerId !== own.coordinatorId || leader.coordinatorId !== leader.playerId) continue;
      // A speaker taken out of the group can take a while to notice; its leader knows at once.
      return leader.memberIds?.includes(own.playerId) === false ? null : candidate;
    }
    return null;
  }

  /** Whether the zone's speaker says it plays along with another, whatever that one says. */
  public saysItFollows(zoneId: number): boolean {
    const own = this.speakerGroupOf(zoneId);
    return own !== null && own.coordinatorId !== own.playerId;
  }

  private speakerGroupChanged(zoneId: number): void {
    const speaker = this.speakerGroupOf(zoneId)?.playerId;
    const members = [...this.controllers.keys()].filter((id) => id !== zoneId && speaker !== undefined && this.speakerGroupOf(id)?.coordinatorId === speaker);
    for (const id of [zoneId, ...members]) this.onSpeakerGroup?.(id);
  }

  /** The zones whose speakers are members of the group the leader's speaker leads; see `speakerGroupLeaderOf`. */
  public speakerGroupMembersOf(leaderId: number): number[] {
    return [...this.controllers.keys()].filter((zoneId) => this.speakerGroupLeaderOf(zoneId) === leaderId);
  }

  private speakerGroupOf(zoneId: number): SpeakerGroup | null {
    return this.controllers.get(zoneId)?.getSpeakerGroup?.() ?? null;
  }

  /** The source of its own a room's speaker is on, when other rooms may hear it. */
  public ownSourceOf(zoneId: number): string | null {
    return this.controllers.get(zoneId)?.getOwnSource?.() ?? null;
  }

  /** The source of its own a room's speaker is on, when others of its make can play along with it. */
  public linkableSourceOf(zoneId: number): string | null {
    return this.controllers.get(zoneId)?.getLinkableSource?.() ?? null;
  }

  /** Whether a room's speaker can play along with another of its make. */
  public canFollow(zoneId: number): boolean {
    return (this.controllers.get(zoneId)?.getSpeakerId?.() ?? null) !== null;
  }

  public playsNothing(zoneId: number): boolean {
    return this.controllers.get(zoneId)?.playsNothing?.() === true;
  }

  /** Has the speaker of a room play along with that of another, straight from it. */
  public async follow(zoneId: number, leaderId: number): Promise<void> {
    const speakerId = this.controllers.get(zoneId)?.getSpeakerId?.();
    const leader = this.controllers.get(leaderId);
    if (!speakerId || !leader?.takeAlong) throw new Error('the speakers cannot play along with each other');
    await leader.takeAlong(speakerId);
  }

  public async hearOwnSource(zoneId: number, rooms: number[], onEnd: HeardEnd): Promise<HeardSource> {
    const heard = this.controllers.get(zoneId)?.hearOwnSource?.(rooms, onEnd);
    if (!heard) throw new Error('the speaker does not share what it plays');
    return heard;
  }

  public handleCommand(zoneId: number, command: string, payload?: string): boolean {
    const controller = this.controllers.get(zoneId);
    if (!controller?.handleCommand) {
      return false;
    }
    try {
      const result = controller.handleCommand(command, payload);
      if (typeof result === 'boolean') {
        return result;
      }
      void Promise.resolve(result).catch((err) => {
        this.log.warn('state controller command failed', {
          zoneId,
          command,
          message: err instanceof Error ? err.message : String(err),
        });
      });
      // Async handlers return true to prevent duplicate internal handling.
      return true;
    } catch (err) {
      this.log.warn('state controller command dispatch failed', {
        zoneId,
        command,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  public async replaceAll(zones: ZoneConfig[]): Promise<void> {
    await this.stopAll();
    // Start zones in parallel. Each controller's start() already swallows its
    // own errors via startForZone, but allSettled is the explicit contract: a
    // single hanging zone (e.g. a Sonos speaker stuck in TLS handshake) must
    // not block any other zone's controller from coming online.
    await Promise.allSettled(zones.map((zone) => this.startForZone(zone)));
  }

  public async replaceZones(zones: ZoneConfig[]): Promise<void> {
    await Promise.allSettled(
      zones.map(async (zone) => {
        await this.stopForZone(zone.id);
        await this.startForZone(zone);
      }),
    );
  }

  public async stopForZone(zoneId: number): Promise<void> {
    const existing = this.controllers.get(zoneId);
    if (!existing) return;
    this.controllers.delete(zoneId);
    await this.stopControllerSafely(zoneId, existing);
  }

  public async stopAll(): Promise<void> {
    const entries = Array.from(this.controllers.entries());
    this.controllers.clear();
    await Promise.all(
      entries.map(async ([zoneId, controller]) => {
        await this.stopControllerSafely(zoneId, controller);
      }),
    );
  }

  private async stopControllerSafely(zoneId: number, controller: ZoneStateController): Promise<void> {
    try {
      await Promise.resolve(controller.stop());
    } catch (err) {
      this.log.warn('state controller stop failed', {
        zoneId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async startForZone(zone: ZoneConfig): Promise<void> {
    const controllerId = resolveZoneStateControllerId(zone);
    const controller = this.createController(zone, controllerId);
    this.controllers.set(zone.id, controller);
    this.log.info('state controller starting', { zoneId: zone.id, controller: controllerId });
    try {
      await Promise.resolve(controller.start());
      this.log.info('state controller started', { zoneId: zone.id, controller: controllerId });
    } catch (err) {
      this.controllers.delete(zone.id);
      this.log.warn('state controller start failed', {
        zoneId: zone.id,
        controller: controllerId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private createController(zone: ZoneConfig, controllerId: string): ZoneStateController {
    if (controllerId === 'internal') {
      return new InternalStateController();
    }
    if (controllerId === 'beolink') {
      const zoneId = zone.id;
      const hasOwnSession = this.hasOwnSession;
      return new BeoLinkStateController({
        zone,
        onStatePatch: this.onStatePatch,
        onExternalTakeover: this.onExternalTakeover,
        hasOwnSession: hasOwnSession ? () => hasOwnSession(zoneId) : undefined,
        products: this.beolinkProducts,
        onSpeakerGroup: (changed) => this.speakerGroupChanged(changed),
      });
    }
    if (controllerId === 'sonos') {
      const zoneId = zone.id;
      const hasOwnSession = this.hasOwnSession;
      return new SonosStateController({
        zone,
        configPort: this.configPort,
        onStatePatch: this.onStatePatch,
        onExternalTakeover: this.onExternalTakeover,
        hasOwnSession: hasOwnSession ? () => hasOwnSession(zoneId) : undefined,
      });
    }
    if (controllerId === 'musicassistant') {
      return new MusicAssistantStateController({
        zone,
        configPort: this.configPort,
        onStatePatch: this.onStatePatch,
        onQueueMirror: this.onQueueMirror,
      });
    }
    if (controllerId === 'bluos') {
      const zoneId = zone.id;
      const hasOwnSession = this.hasOwnSession;
      return new BluOsStateController({
        zone,
        onStatePatch: this.onStatePatch,
        onExternalTakeover: this.onExternalTakeover,
        // sonn's address is read when it is needed, so a change of it applies without a restart.
        ownStreamUrl: (url) =>
          isSonnStreamUrl(url, {
            baseUrl: bluOsStreamBaseUrl(this.configPort.getSystemConfig().audioserver?.ip),
            musicKey: this.musicKeyOf(zoneId),
          }),
        hasOwnSession: hasOwnSession ? () => hasOwnSession(zoneId) : undefined,
        playbacks: this.bluOsPlaybacks,
      });
    }
    // Unknown controllers fall back to internal behavior until implemented.
    this.log.warn('unknown state controller; falling back to internal', { controller: controllerId });
    return new InternalStateController();
  }
}
