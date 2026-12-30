import { createLogger } from '@/shared/logging/logger';
import {
  PlayerCommand,
  Roles,
  sendspinCore,
  type SendspinSession,
  type SendspinSessionHooks,
} from '@sonn-audio/node-sendspin';
import { ClientCapacityGate } from '@/adapters/outputs/sendspin/clientCapacityGate';
import type { OutputPorts } from '@/adapters/outputs/outputPorts';

const STREAM_PLAYER_ROLE = 'player';

type StreamStartParams = Parameters<typeof sendspinCore.sendStreamStart>[1];
type PcmFrame = { data: Buffer; timestampUs: number };

/** Zone-level hooks a listen-only satellite needs when it (re)connects mid-playback. */
export interface SatelliteHandlers {
  /** Whether the owning zone is actively playing right now. */
  isPlaying(): boolean;
  /** The current stream format to announce, or null when no stream is active. */
  currentStreamFormat(): StreamStartParams | null;
  /** Buffered frames still in the future, for a synced late join. */
  futureFrames(): PcmFrame[];
  /** The zone's current volume, pushed so the satellite joins at the right level. */
  currentVolume(): number;
  /** Tell the satellite the zone's group and playback state (`group/update`). */
  announceGroup(): void;
  /** The satellite joined a running stream; start whatever else it asked for (visualizer@v1). */
  joined(): void;
  /** The satellite's visualizer changed what it asks for; feed it the new request. */
  visualizerChanged(): void;
  /** The satellite went away; stop producing anything for it. */
  left(): void;
}

/** Context for a single frame delivery, supplied by the per-zone pipeline. */
export interface FrameDeliveryContext {
  /** Whether this client should actually receive the frame (owner, connected, not external). */
  canSend: boolean;
  leadUs: number;
  targetLeadUs: number;
  bufferedBytes: number;
}

/**
 * Per-client Sendspin transport: identity, live connection, send-ahead capacity and the
 * per-client server commands (static delay).
 *
 * One instance represents exactly one Sendspin client. A zone's primary speaker — and, in
 * a later step, each satellite (subwoofer, visualizer) — gets its own sender so clients
 * connect, pace and (dis)connect independently; synchronisation is carried by the shared
 * frame timestamps, not by any per-client pacing. The playback timeline, rolling buffer and
 * zone-level orchestration stay in `SendspinOutput`; this owns only what is genuinely
 * per-client.
 */
/**
 * The delay last configured for each client in this process.
 *
 * An output is rebuilt whenever its zone's config is saved, so a sender cannot tell from its own
 * fields whether the operator just changed the delay or nothing happened. Remembering the last
 * value per client can: a rebuild with a different number is the operator's change, the first
 * build after a start is not.
 */
const configuredDelayByClient = new Map<string, number>();


/** How long a client's report of a volume it was sent counts as its answer to it. */
const OUTBOUND_VOLUME_ECHO_MS = 1000;

export class SendspinClientSender {
  private readonly log = createLogger('Output', 'Sendspin');

  public readonly clientId: string;
  /** Real identity reported by the handshake once known, else the configured id. */
  public resolvedClientId: string;
  public session: SendspinSession | null = null;
  public connected = false;
  /** Configured client-side static playback delay (ms), pushed via `set_static_delay`. */
  public configuredLatencyMs: number;
  /** The operator changed the delay and the client has not been sent it yet. */
  private delayPending: boolean;

  /** Per-client volume + inbound client-state echo bookkeeping. */
  public lastKnownVolume = 50;
  /**
   * Every volume sent to the client in the last second. A client answers each with a state
   * report, and while a slider moves those answers arrive after the next level has gone out:
   * matching only the last one sent took an earlier answer for a change on the speaker, set the
   * room back to it and sent it again, and the client and the room chased each other (#538).
   */
  private recentOutboundVolumes: Array<{ volume: number; at: number }> = [];
  public lastClientStateSignature: string | null = null;
  public initialClientStateSkipped = false;
  public lastLoggedClientState: string | null = null;
  public lastLoggedMuted: boolean | null = null;
  /**
   * The mute state we last acted on, so a client restating `muted` in every update
   * does not re-issue a zone command each time. Null until the client has reported
   * one, and reset with the rest of the per-session state on disconnect.
   */
  public lastAppliedMuted: boolean | null = null;

  /** Send-ahead capacity model for the in-flight stream; recreated on each (re)start. */
  private capacityGate: ClientCapacityGate | null = null;

  /** Disposers for satellite-mode connection watchers/hooks; empty for the primary. */
  private satelliteDisposers: Array<() => void> = [];

  constructor(
    clientId: string,
    configuredLatencyMs: number,
    private readonly zoneId: number,
  ) {
    this.clientId = clientId;
    this.resolvedClientId = clientId;
    this.configuredLatencyMs = configuredLatencyMs;
    const previous = configuredDelayByClient.get(clientId);
    configuredDelayByClient.set(clientId, configuredLatencyMs);
    this.delayPending = previous !== undefined && previous !== configuredLatencyMs;
  }

  /** Note a volume sent to the client, so its answer is known for one (`isOutboundEcho`). */
  public noteOutboundVolume(volume: number, now = Date.now()): void {
    this.forgetOutboundVolumesBefore(now - OUTBOUND_VOLUME_ECHO_MS);
    this.recentOutboundVolumes.push({ volume, at: now });
  }

  /** Whether the client reports a volume it was sent itself just now, rather than one set on it. */
  public isOutboundEcho(volume: number, now = Date.now()): boolean {
    this.forgetOutboundVolumesBefore(now - OUTBOUND_VOLUME_ECHO_MS);
    return this.recentOutboundVolumes.some((sent) => Math.abs(sent.volume - volume) <= 1);
  }

  private forgetOutboundVolumesBefore(cutoff: number): void {
    this.recentOutboundVolumes = this.recentOutboundVolumes.filter((sent) => sent.at >= cutoff);
  }

  /** Resolved client id once the handshake reports its real identity, else the configured id. */
  public activeClientId(): string {
    return this.resolvedClientId || this.clientId;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  /**
   * Whether the live session declared player@v1. Audio, volume and the static delay are player
   * traffic: a client that only declared e.g. visualizer@v1 has no output to feed or delay.
   */
  public isPlayer(): boolean {
    const session =
      this.session ?? sendspinCore.getSessionByClientId?.(this.activeClientId()) ?? null;
    return session?.getRoles().includes(Roles.PLAYER) ?? false;
  }

  /**
   * Run this sender as a listen-only satellite: watch its client, track the live session, and
   * on (re)connect push the static delay and — if the zone is already playing — announce the
   * stream and replay the still-future buffered frames for a synced late join. All of that is
   * player traffic, so a satellite that never declared player@v1 skips it and is only offered
   * what else it asked for (visualizer@v1). The satellite never feeds back
   * transport/volume/group commands and never gates the zone's pacing.
   */
  public startSatellite(
    ports: OutputPorts,
    endpointUrl: string | undefined,
    handlers: SatelliteHandlers,
  ): void {
    const hooks: SendspinSessionHooks = {
      onIdentified: (session: SendspinSession) => {
        if (this.session === session) {
          return;
        }
        this.resolvedClientId = session.getClientId() ?? this.resolvedClientId;
        ports.sendspinConnector.markInboundConnected(this.activeClientId());
        this.session = session;
        this.connected = true;
        const player = this.isPlayer();
        if (player) {
          this.sendPendingDelay();
          this.pushVolume(handlers.currentVolume());
        }
        handlers.announceGroup();
        if (handlers.isPlaying()) {
          const format = handlers.currentStreamFormat();
          if (format) {
            if (player) {
              this.sendStreamStart(format);
              for (const frame of handlers.futureFrames()) {
                sendspinCore.sendPcmFrameToClient(this.activeClientId(), frame);
              }
            }
            handlers.joined();
          }
        }
        this.log.info('Sendspin satellite connected', {
          zoneId: this.zoneId,
          clientId: this.activeClientId(),
          roles: session.getRoles(),
        });
      },
      onVisualizerFormatChanged: (session: SendspinSession) => {
        if (this.session === session) {
          handlers.visualizerChanged();
        }
      },
      onDisconnected: (session: SendspinSession) => {
        if (this.session !== session) {
          return;
        }
        this.connected = false;
        this.session = null;
        handlers.left();
        ports.sendspinConnector.markInboundDisconnected(
          this.activeClientId(),
          session.getLastGoodbyeReason(),
        );
        this.log.info('Sendspin satellite disconnected', {
          zoneId: this.zoneId,
          clientId: this.activeClientId(),
        });
      },
    };
    this.satelliteDisposers.push(ports.sendspinConnector.watchClient(this.clientId, endpointUrl));
    this.satelliteDisposers.push(ports.sendspinHooks.register(this.clientId, hooks));
    // Take up a satellite that is already connected, as the primary does (#520).
    //
    // node-sendspin fires `onIdentified` once per session, on its handshake. An output rebuilt
    // around a satellite whose socket stayed open (a saved zone config, a re-registered output)
    // never hears it, so the satellite sat there connected and silent until it reconnected on
    // its own, which it has no reason to do. On the next tick, like the primary: the zone's
    // output has not finished building yet.
    const adopt = (clientId: string): void => {
      const existing = sendspinCore.getSessionByClientId(clientId);
      if (!existing) {
        return;
      }
      queueMicrotask(() => {
        // Disposed before the tick came round: this output no longer feeds the satellite.
        if (this.satelliteDisposers.length === 0) {
          return;
        }
        hooks.onIdentified?.(existing, null);
      });
    };
    adopt(this.clientId);
    this.satelliteDisposers.push(
      ports.sendspinConnector.onClientResolved(this.clientId, (resolvedId) => {
        this.resolvedClientId = resolvedId;
        if (resolvedId !== this.clientId) {
          this.satelliteDisposers.push(ports.sendspinHooks.register(resolvedId, hooks));
          adopt(resolvedId);
        }
      }),
    );
  }

  /** Tear down satellite watchers/hooks. */
  public disposeSatellite(): void {
    for (const dispose of this.satelliteDisposers) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    this.satelliteDisposers = [];
    sendspinCore.clearLeadStats(this.activeClientId());
  }

  /** Push a volume level to this client (used to keep a satellite in step with the zone). */
  public pushVolume(level: number): void {
    this.lastKnownVolume = level;
    this.session?.sendServerCommand(PlayerCommand.VOLUME, { volume: level });
  }

  /**
   * The operator changed this client's delay: push it to the live session now (no stream
   * restart), or to the next one if the client is away.
   */
  public setLatencyMs(ms: number): void {
    if (ms === this.configuredLatencyMs) {
      return;
    }
    this.configuredLatencyMs = ms;
    configuredDelayByClient.set(this.clientId, ms);
    this.delayPending = true;
    this.sendStaticDelay();
  }

  /** The delay was set on the player itself, so there is nothing to send. */
  public takeLatencyMs(ms: number): void {
    this.configuredLatencyMs = ms;
    configuredDelayByClient.set(this.clientId, ms);
  }

  /** A change of the operator is still to reach the client. */
  public get isDelayPending(): boolean {
    return this.delayPending;
  }

  /**
   * Send the delay if the operator changed it since the client last got it.
   *
   * Never just because a client connected. The player persists its own output delay and reports
   * it, often one an installer set on the device for the amplifier it drives, and rc2 (#375) has
   * the server keep that value unless its operator changes it. Pushing the configured number on
   * every connect reset such a device to 0 on each reconnect.
   */
  public sendPendingDelay(): void {
    if (this.delayPending) {
      this.sendStaticDelay();
    }
  }

  /**
   * Push the configured client-side static delay to the connected client. Not gated by
   * ownership — the static delay is benign per-client config that should reflect the latest
   * configured value regardless of which zone currently "owns" the client. It is gated by role:
   * a client without player@v1 has no playback to delay. Only for an operator's change; see
   * {@link sendPendingDelay}.
   */
  private sendStaticDelay(): void {
    const session =
      this.session ?? sendspinCore.getSessionByClientId?.(this.activeClientId()) ?? null;
    if (!session) {
      this.log.debug('Sendspin set_static_delay skipped; no live session', {
        zoneId: this.zoneId,
        clientId: this.activeClientId(),
      });
      return;
    }
    if (!session.getRoles().includes(Roles.PLAYER)) {
      this.log.debug('Sendspin set_static_delay skipped; client is not a player', {
        zoneId: this.zoneId,
        clientId: this.activeClientId(),
      });
      return;
    }
    const offered = session.getPlayerSupportedCommands();
    if (!offered.includes(PlayerCommand.SET_OUTPUT_DELAY) && !offered.includes(PlayerCommand.SET_STATIC_DELAY)) {
      // A paired client does not offer it on an unpaired session (rc2, #368); it stays pending.
      this.log.debug('Sendspin output delay not offered by the client; kept for a later session', {
        zoneId: this.zoneId,
        clientId: this.activeClientId(),
      });
      return;
    }
    session.sendServerCommand(PlayerCommand.SET_STATIC_DELAY, {
      static_delay_ms: this.configuredLatencyMs,
    });
    this.delayPending = false;
    this.log.info('Sendspin set_static_delay sent', {
      zoneId: this.zoneId,
      clientId: this.activeClientId(),
      staticDelayMs: this.configuredLatencyMs,
    });
  }

  /** Begin a fresh stream: size the send-ahead capacity for this client. */
  public beginStream(capacityBytes: number): void {
    this.capacityGate = new ClientCapacityGate(capacityBytes);
  }

  /** Record an emitted frame against this client's in-flight capacity. */
  public registerCapacity(endUs: number, byteCount: number): void {
    this.capacityGate?.register(endUs, byteCount);
  }

  /** Block until a chunk of `bytesNeeded` payload bytes fits within this client's buffer capacity. */
  public async waitForCapacity(bytesNeeded: number): Promise<void> {
    if (bytesNeeded <= 0) {
      return;
    }
    while (true) {
      const waitUs = this.timeUntilCapacityUs(bytesNeeded);
      if (waitUs <= 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.ceil(waitUs / 1000))));
    }
  }

  /**
   * How long until a chunk of `bytesNeeded` payload bytes fits in the player's buffer.
   *
   * rc1 makes `buffer_capacity` a hard cap counted over whole audio messages, header included,
   * held until each chunk's end time minus the player's output delay, and emptied by a player
   * `stream/clear` or `stream/end`; a server must not send a chunk that does not fit. node-sendspin
   * keeps exactly that count for a connected player that declared a capacity, so it decides here.
   * The local gate, which counts payload bytes and ignores the output delay, overran a
   * small-buffer rc1 player by the 13-byte header on every chunk; it remains the fallback for a
   * client with no live session or no declared capacity (sized from our own prebuffer then).
   *
   * A chunk larger than the whole buffer never fits. It is sent anyway, as it always was, rather
   * than stalling the stream for good.
   */
  private timeUntilCapacityUs(bytesNeeded: number): number {
    const clientId = this.activeClientId();
    if (sendspinCore.getPlayerBufferCapacity(clientId)) {
      const headerBytes = sendspinCore.getAudioHeaderSize(clientId) ?? 0;
      const waitUs = sendspinCore.timeUntilPlayerCapacityUs(clientId, bytesNeeded + headerBytes);
      if (waitUs !== null) {
        return Number.isFinite(waitUs) ? waitUs : 0;
      }
    }
    return this.capacityGate?.timeUntilCapacityUs(bytesNeeded) ?? 0;
  }

  /** Shift in-flight capacity bookkeeping when the playback timeline re-anchors. */
  public shiftCapacity(deltaUs: number): void {
    this.capacityGate?.shift(deltaUs);
  }

  /** Announce a (re)started stream to this client. */
  public sendStreamStart(format: StreamStartParams): void {
    sendspinCore.sendStreamStart(this.activeClientId(), format);
  }

  /**
   * End this client's streams, and clear its player buffer when it has one. A visualizer-only
   * client still needs the end; it has no player buffer to clear.
   */
  public endStream(): void {
    sendspinCore.sendStreamEnd(this.activeClientId());
    if (this.isPlayer()) {
      sendspinCore.sendStreamClear(this.activeClientId(), [STREAM_PLAYER_ROLE]);
    }
  }

  /**
   * Pause this client: end its player and visualizer streams but not its artwork, so a display
   * keeps the cover up (see `SendspinOutput.endClientStreams`).
   */
  public pauseStream(): void {
    sendspinCore.endPlaybackStreams(this.activeClientId());
    if (this.isPlayer()) {
      sendspinCore.sendStreamClear(this.activeClientId(), [STREAM_PLAYER_ROLE]);
    }
  }

  /**
   * Deliver one timestamped frame: push it to the client when allowed, and always account
   * it against this client's send-ahead capacity. Synchronisation rides on the frame's
   * timestamp, so a non-owning/disconnected client simply skips the send while staying
   * capacity-consistent for when it resumes.
   */
  public deliverFrame(frame: PcmFrame, durationUs: number, ctx: FrameDeliveryContext): void {
    if (ctx.canSend) {
      sendspinCore.setLeadStats(this.activeClientId(), {
        leadUs: ctx.leadUs,
        targetLeadUs: ctx.targetLeadUs,
        bufferedBytes: ctx.bufferedBytes,
      });
      // The duration lets node-sendspin count an encoded (FLAC, Opus) chunk against the
      // player's buffer too; a PCM one it can work out from the format.
      sendspinCore.sendPcmFrameToClient(this.activeClientId(), { ...frame, durationUs });
    }
    this.registerCapacity(frame.timestampUs + durationUs, frame.data.length);
  }
}
