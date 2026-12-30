import type { StreamingServiceConfig, ZoneConfig } from '@/domain/config/types';
import { bridgeIdForAudiopath } from '@/domain/zones/bridgeIdentity';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { MusicAssistantInputHandlers } from '@/ports/InputsPort';
import type { PlaybackMetadata } from '@/ports/types/playback';
import {
  MusicAssistantBridgeSession,
  type MusicAssistantConnectionStatus,
  type MusicAssistantPlaybackResult,
  type MusicAssistantPlayer,
  type OutputHandlers,
} from './musicAssistantBridgeSession';

const SERVICE = 'musicassistant';

function isMusicAssistantBridge(bridge: StreamingServiceConfig | null | undefined): bridge is StreamingServiceConfig {
  return bridge?.provider?.toLowerCase() === SERVICE || bridge?.id?.toLowerCase() === SERVICE;
}

/**
 * Every configured Music Assistant server, and which of them each zone is playing from.
 *
 * A zone is a player on all of them at once, so what a server reports only reaches the zone while
 * the zone plays from it: a server that is left stops its stream a moment later, and that must not
 * stop the one that took over.
 */
export class MusicAssistantStreamService {
  /** By bridge id, in config order. */
  private sessions = new Map<string, MusicAssistantBridgeSession>();
  private readonly activeSession = new Map<number, MusicAssistantBridgeSession>();
  private inputHandlers: Partial<MusicAssistantInputHandlers> | null = null;

  constructor(
    private readonly outputHandlers: OutputHandlers,
    private readonly configPort: ConfigPort,
  ) {}

  public setInputHandlers(handlers: Partial<MusicAssistantInputHandlers> | null): void {
    this.inputHandlers = handlers;
  }

  public configureFromConfig(): void {
    const previous = this.sessions;
    const next = new Map<string, MusicAssistantBridgeSession>();
    for (const bridge of this.enabledBridges()) {
      const id = bridge.id?.trim() || SERVICE;
      if (next.has(id)) {
        continue;
      }
      const existing = previous.get(id);
      const session = existing?.connectsTo(bridge) ? existing : this.createSession();
      session.configure(bridge);
      next.set(id, session);
    }
    this.sessions = next;
    const kept = new Set(next.values());
    for (const session of previous.values()) {
      if (!kept.has(session)) {
        session.close();
      }
    }
    for (const [zoneId, session] of this.activeSession) {
      if (!kept.has(session)) {
        this.activeSession.delete(zoneId);
      }
    }
  }

  private enabledBridges(): StreamingServiceConfig[] {
    try {
      const bridges = this.configPort.getConfig().content?.streamingServices ?? [];
      return bridges.filter((bridge) => isMusicAssistantBridge(bridge) && bridge.enabled !== false);
    } catch {
      return [];
    }
  }

  private createSession(): MusicAssistantBridgeSession {
    const heard = (zoneId: number): boolean => {
      const active = this.activeSession.get(zoneId);
      return !active || active === session;
    };
    const session: MusicAssistantBridgeSession = new MusicAssistantBridgeSession(
      {
        onQueueUpdate: (zoneId, items, currentIndex) => {
          if (heard(zoneId)) this.outputHandlers.onQueueUpdate(zoneId, items, currentIndex);
        },
        onOutputError: (zoneId, reason) => {
          if (heard(zoneId)) this.outputHandlers.onOutputError(zoneId, reason);
        },
      },
      this.configPort,
    );
    session.setInputHandlers({
      startPlayback: (zoneId, label, source, metadata) => {
        this.activate(zoneId, session);
        this.inputHandlers?.startPlayback?.(zoneId, label, source, metadata);
      },
      stopPlayback: (zoneId) => {
        if (heard(zoneId)) this.inputHandlers?.stopPlayback?.(zoneId);
      },
      // A volume is set on the zone itself, whichever server its player is turned on.
      updateVolume: (zoneId, volume) => this.inputHandlers?.updateVolume?.(zoneId, volume),
      updateMetadata: (zoneId, metadata) => {
        if (heard(zoneId)) this.inputHandlers?.updateMetadata?.(zoneId, metadata);
      },
      updateTiming: (zoneId, elapsed, duration) => {
        if (heard(zoneId)) this.inputHandlers?.updateTiming?.(zoneId, elapsed, duration);
      },
    });
    return session;
  }

  /** The zone plays from this server now; the one it played from is told to stop. */
  private activate(zoneId: number, session: MusicAssistantBridgeSession): void {
    const previous = this.activeSession.get(zoneId);
    this.activeSession.set(zoneId, session);
    if (previous && previous !== session) {
      void previous.switchAway(zoneId);
    }
  }

  private defaultSession(): MusicAssistantBridgeSession | null {
    return this.sessions.values().next().value ?? null;
  }

  private sessionForZone(zoneId: number): MusicAssistantBridgeSession | null {
    return this.activeSession.get(zoneId) ?? this.defaultSession();
  }

  /** The server an audiopath belongs to; a path that names none is from before there were several. */
  private sessionForAudiopath(...audiopaths: Array<string | undefined>): MusicAssistantBridgeSession | null {
    const ids = [...this.sessions.keys()];
    for (const audiopath of audiopaths) {
      const id = bridgeIdForAudiopath(audiopath, SERVICE, ids);
      if (id) {
        return this.sessions.get(id) ?? null;
      }
    }
    return this.defaultSession();
  }

  public getProviderIds(): string[] {
    return [...this.sessions.values()].map((session) => session.getProviderId());
  }

  public async registerZones(zones: ZoneConfig[]): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.registerZones(zones)));
  }

  public async listPlayers(): Promise<MusicAssistantPlayer[]> {
    return (await this.defaultSession()?.listPlayers()) ?? [];
  }

  /** The connection that fails, if any does: one status has to speak for all servers. */
  public async testConnection(): Promise<MusicAssistantConnectionStatus> {
    const statuses = await Promise.all([...this.sessions.values()].map((session) => session.testConnection()));
    return (
      statuses.find((status) => !status.ok) ??
      statuses[0] ?? { ok: false, checkedAt: Date.now(), message: 'music assistant bridge not configured' }
    );
  }

  public getPlaybackSource(zoneId: number): PlaybackSource | null {
    return this.sessionForZone(zoneId)?.getPlaybackSource(zoneId) ?? null;
  }

  public async startStreamForAudiopath(
    zoneId: number,
    zoneName: string,
    audiopath: string,
    options?: {
      flow?: boolean;
      parentAudiopath?: string;
      startItem?: string;
      startIndex?: number;
      metadata?: PlaybackMetadata;
      zoneConfig?: ZoneConfig;
    },
  ): Promise<MusicAssistantPlaybackResult> {
    const session = this.sessionForAudiopath(audiopath, options?.parentAudiopath);
    if (!session) {
      this.outputHandlers.onOutputError(zoneId, 'music assistant unavailable');
      return { playbackSource: null };
    }
    this.activate(zoneId, session);
    return session.startStreamForAudiopath(zoneId, zoneName, audiopath, options);
  }

  public async playerCommand(zoneId: number, command: string, args?: Record<string, unknown>): Promise<boolean> {
    return (await this.sessionForZone(zoneId)?.playerCommand(zoneId, command, args)) ?? false;
  }

  public async switchAway(zoneId: number): Promise<void> {
    await this.sessionForZone(zoneId)?.switchAway(zoneId);
  }
}
