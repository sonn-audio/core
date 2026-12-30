import {
  EventType,
  S1Client,
  SonosClient,
  type PlaybackActions,
  type S1SonosGroup,
  type S1SonosPlayer,
  type SonosGroup,
  type SonosPlayer,
} from '@sonn-audio/node-sonos';

// Either backend exposes the same `player.group.*` shape that the snapshot
// builder consumes; the union here keeps the dispatcher type-safe without
// templating the whole controller.
type AnySonosGroup = SonosGroup | S1SonosGroup;
type AnySonosClient = SonosClient | S1Client;
import type { ZoneConfig } from '@/domain/config/types';
import type { ZoneState } from '@/domain/zones/zoneState';
import { AudioType } from '@/domain/zones/enums';
import { SONOS_OWN_CONTAINER_SERVICE_ID, isOwnStreamUrl } from '@/domain/outputs/sonosIdentity';
import { urlForLog } from '@/shared/logging/urlForLog';
import { buildBaseUrl } from '@/shared/streamUrl';
import {
  SONOS_UPNP_PORT,
  readSonosPort,
  resolveSonosApi,
  sonosUpnpOrigin,
} from '@/shared/sonos/sonosEndpoint';
import { settleWithin } from '@/shared/utils/settleWithin';
import type { ConfigPort } from '@/ports/ConfigPort';
import { createLogger } from '@/shared/logging/logger';
import { withCoverRevision } from '@/shared/coverArt';
import { reportedVolumeForZone } from '@/application/zones/helpers/stateHelpers';
import type { ExternalTakeover, SpeakerGroup, ZoneStateController } from '@/application/zones/state/StateController';
import type { ZoneTransportCapabilities } from '@/application/zones/playback/transportCapabilities';
import { primaryZoneOutput } from '@/domain/config/zoneOutput';

type SonosControllerOptions = {
  zone: ZoneConfig;
  configPort: ConfigPort;
  onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  /** The speaker left our stream for a source of its own; see `noteSpeakerSource`. */
  onExternalTakeover?: (zoneId: number, takeover: ExternalTakeover) => void;
  /** Whether sonn still plays music through this zone; see `noteInheritedStream`. */
  hasOwnSession?: () => boolean;
};

const TIME_TICK_MS = 1000;
const RECONNECT_INITIAL_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
const RECONNECT_BACKOFF_FACTOR = 2;
// Cap how long the initial start may block the StateControllerManager loop.
// A speaker that accepts TCP but stalls during the TLS/WebSocket handshake (or
// the S1 UPnP probe) would otherwise hang start() indefinitely, blocking every
// later zone's controller from coming up. On timeout we drop to the reconnect
// schedule and return so the manager can move on.
const START_TIMEOUT_MS = 15_000;
// How long teardown waits for the old client's listen loop to wind down before moving on. The
// loop normally ends the moment its transport is closed; this only bounds a loop that will not.
const TEARDOWN_TIMEOUT_MS = 5_000;
// While we believe the speaker is playing, ask it directly this often (UPnP GetTransportInfo,
// which S1 and S2 firmware both answer). Events are what keep the state current; this only
// catches the case where they silently stopped arriving (#413).
const TRANSPORT_CHECK_INTERVAL_MS = 20_000;
const TRANSPORT_CHECK_TIMEOUT_MS = 5_000;
// Consecutive "not playing" answers before we believe them over the cached state; one alone can
// be a track change or a rebuffer caught at the wrong moment.
const TRANSPORT_STALE_THRESHOLD = 2;

export class SonosStateController implements ZoneStateController {
  private readonly log = createLogger('Zones', 'StateController:Sonos');
  private readonly zone: ZoneConfig;
  private readonly onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  private readonly onExternalTakeover: ((zoneId: number, takeover: ExternalTakeover) => void) | null;
  private readonly hasOwnSession: (() => boolean) | null;
  private readonly host: string | null;
  private readonly port: number;
  private readonly configPort: ConfigPort;

  private client: AnySonosClient | null = null;
  private startPromise: Promise<void> | null = null;
  private stopRequested = false;
  private unsubscribeEvent: (() => void) | null = null;
  private timeTicker: NodeJS.Timeout | null = null;
  private transportCheckTimer: NodeJS.Timeout | null = null;
  private transportCheckInFlight = false;
  private transportStaleCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = RECONNECT_INITIAL_DELAY_MS;
  private connectionGeneration = 0;
  private lastCoverRaw: string | null = null;
  private coverRevision = 0;
  private lastTrackSignature = '';
  private lastLoggedSnapshotSignature = '';
  private lastTrackMediaUrl: string | null = null;
  private lastTrackTitle: string | null = null;
  // True once the speaker has been seen on our own stream, until it is seen playing something else.
  private ownStreamSeen = false;
  /** Whether the last snapshot was our own stream, and the URL the speaker gave; for the log. */
  private lastSnapshotSource = '';
  private pendingTakeover: ExternalTakeover | null = null;
  // True once the speaker has been seen following another, until it is seen leading itself again;
  // see `noteSpeakerSource`.
  private followSeen = false;
  // True while the speaker follows another one; see `noteInheritedStream`.
  private following = false;
  // The item the published position belongs to, and its length (#462). At a change of item the
  // speaker keeps reporting the previous item's position for a moment, and a position published
  // beside the new duration made the bar jump: 225 s against a 203 s track, then 29, then 0.
  private positionItem: string | null = null;
  private positionDuration: number | null = null;
  // Whether this controller has been connected before, and, after a reconnect, the level the speaker
  // came back with while that level is all it has said (#474). A speaker that lost its power comes
  // back at a level of its own: one at 6 before came back at 21, nobody had set that, and it became
  // the zone's level and so the level of every start on "last volume". Its level is taken again once
  // it changes, whoever changes it. The first connect takes the level as it is (#458).
  private connectedBefore = false;
  private reconnectLevel: { seen: string | null } | null = null;

  constructor(options: SonosControllerOptions) {
    this.zone = options.zone;
    this.onStatePatch = options.onStatePatch;
    this.onExternalTakeover = options.onExternalTakeover ?? null;
    this.hasOwnSession = options.hasOwnSession ?? null;
    this.configPort = options.configPort;
    this.host = resolveSonosHost(this.zone);
    this.port = readSonosPort(primaryZoneOutput(this.zone)?.port);
  }

  /** Base of the stream URLs SonosOutput hands the speaker; read per call so config edits apply. */
  private ownStreamBaseUrl(): string {
    return buildBaseUrl({
      host: this.configPort.getSystemConfig().audioserver.ip?.trim(),
      fallbackHost: '127.0.0.1',
    });
  }

  public async start(): Promise<void> {
    this.stopRequested = false;
    this.reconnectDelay = RECONNECT_INITIAL_DELAY_MS;
    let timeoutHandle: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), START_TIMEOUT_MS);
      timeoutHandle.unref?.();
    });
    try {
      const result = await Promise.race([
        this.connect().then(() => 'done' as const),
        timeoutPromise,
      ]);
      if (result === 'timeout') {
        this.log.warn('sonos state controller start timed out; scheduling reconnect', {
          zoneId: this.zone.id,
          host: this.host,
          timeoutMs: START_TIMEOUT_MS,
        });
        // Tear down whatever half-initialised client we may have so the next
        // attempt starts clean. We do not await — destroy can itself hang on a
        // pathological speaker, and we are already past the budget.
        void this.destroyClient();
        this.scheduleReconnect();
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private async connect(): Promise<void> {
    if (this.stopRequested) {
      return;
    }

    if (!this.host) {
      this.log.warn('state controller sonos enabled but zone output has no usable host/ip');
      return;
    }

    await this.destroyClient();
    const generation = ++this.connectionGeneration;
    this.reconnectLevel = this.connectedBefore ? { seen: null } : null;

    // Probe S2 vs S1 firmware before instantiating the backend client. Sonos
    // S2 speakers expose the modern WebSocket API on TLS:1443; S1 speakers do
    // not, and need the legacy UPnP/SOAP path. `unknown` is treated as S2 so
    // we don't change behaviour for healthy S2 fleets that happen to be slow
    // to respond — the existing failure paths still log and reconnect. Not so for a player on
    // another UPnP port: S2 on its usual port is another zone of the same Amp Multi, so without
    // an API port of its own it is followed over UPnP.
    const api = await resolveSonosApi(this.host, this.port);
    if (this.connectionGeneration !== generation || this.stopRequested) {
      return;
    }
    const client: AnySonosClient =
      api.kind === 'S1' || (api.kind !== 'S2' && this.port !== SONOS_UPNP_PORT)
        ? new S1Client(this.host, { logger: console, port: this.port })
        : new SonosClient(this.host, {
            logger: console,
            port: api.kind === 'S2' ? api.apiPort : undefined,
          });
    this.log.info('sonos state controller backend selected', {
      zoneId: this.zone.id,
      host: this.host,
      port: this.port,
      generation: api.kind,
    });

    this.client = client;

    this.unsubscribeEvent = client.subscribe((event) => {
      if (this.connectionGeneration !== generation || this.client !== client) {
        return;
      }
      if (
        event.eventType === EventType.CONNECTED ||
        event.eventType === EventType.GROUP_UPDATED ||
        event.eventType === EventType.GROUP_ADDED ||
        event.eventType === EventType.PLAYER_UPDATED
      ) {
        this.emitSnapshotPatch();
      }

      if (event.eventType === EventType.DISCONNECTED) {
        this.log.warn('sonos websocket disconnected', { zoneId: this.zone.id, host: this.host });
        this.scheduleReconnect();
      }
    });

    try {
      await client.connect();
      this.log.info('sonos state controller connected', {
        zoneId: this.zone.id,
        zoneName: this.zone.name,
        host: this.host,
      });

      this.reconnectDelay = RECONNECT_INITIAL_DELAY_MS;
      this.connectedBefore = true;
      // What the speaker plays on connecting is not a change of item: a session picked up
      // mid-track keeps its real position.
      this.positionItem = null;
      this.positionDuration = null;

      this.emitSnapshotPatch();
      this.startTicker();

      this.startPromise = client.start().catch((err) => {
        if (!this.stopRequested && this.connectionGeneration === generation && this.client === client) {
          this.log.warn('sonos state stream stopped', {
            zoneId: this.zone.id,
            host: this.host,
            message: err instanceof Error ? err.message : String(err),
          });
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      if (this.connectionGeneration !== generation || this.client !== client) {
        return;
      }
      this.log.warn('sonos state controller failed to start', {
        zoneId: this.zone.id,
        host: this.host,
        message: err instanceof Error ? err.message : String(err),
      });
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopRequested || this.reconnectTimer) {
      return;
    }

    this.log.info('sonos reconnect scheduled', {
      zoneId: this.zone.id,
      host: this.host,
      delayMs: this.reconnectDelay,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopRequested) {
        void this.connect();
      }
    }, this.reconnectDelay);

    this.reconnectDelay = Math.min(
      this.reconnectDelay * RECONNECT_BACKOFF_FACTOR,
      RECONNECT_MAX_DELAY_MS,
    );
  }

  public async stop(): Promise<void> {
    this.stopRequested = true;
    this.stopTicker();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    await this.destroyClient();

    this.log.info('stopped sonos state controller', { zoneId: this.zone.id });
  }

  private async destroyClient(): Promise<void> {
    this.connectionGeneration += 1;
    if (this.unsubscribeEvent) {
      this.unsubscribeEvent();
      this.unsubscribeEvent = null;
    }

    const client = this.client;
    const startPromise = this.startPromise;
    this.client = null;
    this.startPromise = null;

    if (client) {
      try {
        await client.disconnect();
      } catch (err) {
        // The S2 client unsubscribes its groups before it closes the socket, and that throws
        // when the socket is already gone, which is exactly when we reconnect. The socket was
        // then never closed and its listen loop never told to stop, so the start promise below
        // never settled and this teardown hung forever: the controller was wedged, the old
        // client kept reconnecting on its own with nobody listening, and the zone kept its
        // last state until the controllers were re-initialised (#413). Close it directly.
        this.log.debug('sonos client disconnect failed; closing its transport directly', {
          zoneId: this.zone.id,
          message: err instanceof Error ? err.message : String(err),
        });
        await closeTransport(client);
      }
    }
    if (startPromise) {
      await settleWithin(startPromise, TEARDOWN_TIMEOUT_MS);
    }
  }

  public handleCommand(command: string, payload?: string): boolean {
    const action = normalizeCommand(command);
    if (!action) {
      return false;
    }
    // Asked only while sonn plays nothing here, so the speaker plays something of its own.
    // Handing these back would act on the local queue: a seek started sonn's own playback of a
    // stale item and replaced the speaker's session, and shuffle or repeat reordered a list
    // nobody hears (#451). They are taken here, and a seek goes to the speaker.
    if (action === 'shuffle-repeat') {
      return true;
    }
    if (action === 'seek') {
      this.seekSpeaker(payload);
      return true;
    }
    if (!this.client?.player?.group) {
      // Decline instead of accepting-and-dropping: returning true told the caller the speaker
      // had it, so a play with no live group (websocket down, speaker rebooted, zone regrouped)
      // went nowhere at all. Declining hands the command back to local playback, which can
      // restart the queue where it left off (issue #327).
      this.log.warn('sonos command declined; no active group', { zoneId: this.zone.id, action });
      return false;
    }
    if (action === 'play') {
      const strategy = this.resolvePlayStrategy(this.client.player.group);
      if (strategy.kind === 'none') {
        // Same reasoning as above, one layer deeper: the speaker is idle and holds nothing of
        // ours to reload, so every way of saying "play" to it is a no-op. Declining hands the
        // command to local playback, which restarts the current queue item (issue #345).
        this.log.debug('sonos play declined; speaker has nothing to resume', {
          zoneId: this.zone.id,
          reason: strategy.reason,
        });
        return false;
      }
    }
    void this.dispatchCommand(action);
    return true;
  }

  public getTransportCapabilities(): ZoneTransportCapabilities | null {
    const group = this.client?.player?.group;
    if (!group) return null;
    const actions = speakerActions(group);
    return {
      // An S1 speaker cannot say, but takes next and previous.
      skip: actions ? actions.canSkip === true || actions.canSkipBack === true || actions.canSkipToPrevious === true : true,
      seek: actions?.canSeek === true,
      shuffle: false,
      repeat: false,
    };
  }

  public getSpeakerGroup(): SpeakerGroup | null {
    const player = this.client?.player;
    const coordinatorId = cleanString(player?.group?.coordinatorId);
    const playerId = cleanString(player?.id);
    return playerId && coordinatorId ? { playerId, coordinatorId } : null;
  }

  private seekSpeaker(payload: string | undefined): void {
    const seconds = Number(payload);
    const group = this.client?.player?.group;
    if (!group || !payload?.trim() || !Number.isFinite(seconds) || seconds < 0) return;
    if (speakerActions(group)?.canSeek !== true || !('seek' in group)) {
      this.log.debug('sonos seek ignored; the speaker cannot seek this item', { zoneId: this.zone.id });
      return;
    }
    void group.seek(Math.round(seconds * 1000)).then(
      () => this.log.info('sonos command sent', { zoneId: this.zone.id, action: 'seek', seconds }),
      (err: unknown) =>
        this.log.warn('sonos seek failed', {
          zoneId: this.zone.id,
          message: err instanceof Error ? err.message : String(err),
        }),
    );
  }

  private startTicker(): void {
    if (this.timeTicker) {
      clearInterval(this.timeTicker);
    }
    this.timeTicker = setInterval(() => {
      this.emitTimeTick();
    }, TIME_TICK_MS);
    if (this.transportCheckTimer) {
      clearInterval(this.transportCheckTimer);
    }
    this.transportStaleCount = 0;
    this.transportCheckTimer = setInterval(() => {
      void this.checkTransportState();
    }, TRANSPORT_CHECK_INTERVAL_MS);
    this.transportCheckTimer.unref?.();
  }

  private stopTicker(): void {
    if (this.timeTicker) {
      clearInterval(this.timeTicker);
      this.timeTicker = null;
    }
    if (this.transportCheckTimer) {
      clearInterval(this.transportCheckTimer);
      this.transportCheckTimer = null;
    }
  }

  /**
   * Safety net for events that stop arriving without an error: a half-open socket, or a lapsed
   * subscription the speaker no longer pushes to. Either way the cache keeps saying 'play' while
   * the speaker sits stopped (#413). While the cache says 'play' we ask the speaker itself; when
   * it disagrees twice in a row we report what it says and rebuild the connection, which
   * re-subscribes and re-reads the full state.
   */
  private async checkTransportState(): Promise<void> {
    const group = this.client?.player?.group;
    if (!group || !this.host || this.stopRequested || this.transportCheckInFlight) {
      return;
    }
    // Asked while the cache says 'play', and also while the speaker holds our own stream but the
    // cache says it does not play it: that one stuck at 'stop' while the stream was audible, and
    // Loxone said the favourite could not be played (#464).
    const cached = mapPlaybackState(group.playbackState);
    // And while the group has never been set up: a group that came in during a regroup can be
    // left without its subscriptions, and reads as stopped while the speaker plays a Spotify
    // session of its own, until a restart (#482). Its metadata stays unset until it is set up.
    const neverSetUp = group.playbackMetadataStatus === null;
    if (cached !== 'play' && !this.holdsOwnStream() && !neverSetUp) {
      this.transportStaleCount = 0;
      return;
    }
    const generation = this.connectionGeneration;
    this.transportCheckInFlight = true;
    let state: string | null;
    try {
      state = await this.fetchTransportState(this.host, this.port);
    } finally {
      this.transportCheckInFlight = false;
    }
    if (generation !== this.connectionGeneration || this.stopRequested) {
      return;
    }
    const observed = mapTransportInfoState(state);
    const now = mapPlaybackState(this.client?.player?.group?.playbackState);
    // Stale only when the speaker plays and the cache says it does not, or the other way round.
    // A paused stream of ours is reported STOPPED by the speaker; that is not a disagreement.
    const stale = observed !== null && (now === 'play' ? observed !== 'play' : observed === 'play');
    if (!stale) {
      this.transportStaleCount = 0;
      return;
    }
    this.transportStaleCount += 1;
    if (this.transportStaleCount < TRANSPORT_STALE_THRESHOLD) {
      return;
    }
    this.transportStaleCount = 0;
    this.log.warn('sonos state stale; the speaker says otherwise than its events did, reconnecting', {
      zoneId: this.zone.id,
      host: this.host,
      cached: now,
      transportState: state,
    });
    this.onStatePatch(this.zone.id, { mode: observed });
    void this.connect();
  }

  /** Whether the speaker's current item is a stream of ours. */
  private holdsOwnStream(): boolean {
    const metadata = this.client?.player?.group?.playbackMetadataStatus;
    return isOwnStream(cleanString(metadata?.currentItem?.track?.mediaUrl), metadata?.container, this.ownStreamBaseUrl());
  }

  private async fetchTransportState(host: string, port: number): Promise<string | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TRANSPORT_CHECK_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await fetch(`${sonosUpnpOrigin(host, port)}/MediaRenderer/AVTransport/Control`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPAction: '"urn:schemas-upnp-org:service:AVTransport:1#GetTransportInfo"',
        },
        body: GET_TRANSPORT_INFO_BODY,
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const match = /<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i.exec(await response.text());
      return match?.[1]?.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private emitTimeTick(): void {
    const group = this.client?.player?.group;
    if (!group) {
      return;
    }
    const mode = mapPlaybackState(group.playbackState);
    if (mode !== 'play') {
      return;
    }
    // A tick for an item the zone does not show yet is the old item's position; the snapshot
    // that publishes the new item brings its own.
    const item = positionItemOf(group);
    if (item !== null && item !== this.positionItem) {
      return;
    }
    const time = holdToDuration(group.positionSeconds, this.positionDuration);
    this.onStatePatch(this.zone.id, { time });
  }

  private emitSnapshotPatch(): void {
    const patch = this.buildSnapshotPatch();
    const takeover = this.pendingTakeover;
    this.pendingTakeover = null;
    if (takeover && this.onExternalTakeover) {
      // Ahead of the patch: the zone has to let go of its own session first, or ending that
      // session afterwards reports the zone stopped over the source the speaker is now playing.
      this.onExternalTakeover(this.zone.id, takeover);
    }
    if (!patch || Object.keys(patch).length === 0) {
      return;
    }

    const snapshotSignature = [
      String(patch.mode ?? ''),
      String(patch.audiotype ?? ''),
      String(patch.sourceName ?? ''),
      String(patch.title ?? ''),
      String(patch.artist ?? ''),
      String(patch.album ?? ''),
      String(patch.station ?? ''),
      String(patch.volume ?? ''),
      String(patch.muted ?? ''),
      String(patch.coverurl ?? ''),
      this.lastSnapshotSource,
    ].join('|');

    if (snapshotSignature !== this.lastLoggedSnapshotSignature) {
      this.lastLoggedSnapshotSignature = snapshotSignature;
      this.log.debug('sonos state update', {
        zoneId: this.zone.id,
        mode: patch.mode,
        audiotype: patch.audiotype,
        sourceName: patch.sourceName,
        title: patch.title,
        artist: patch.artist,
        album: patch.album,
        hasCover: Boolean(patch.coverurl),
        cover: urlForLog(patch.coverurl),
        // What the speaker says it plays, and whether that was taken for our own stream: a stream
        // of ours that is not recognised has its title and cover put on the zone (#478).
        source: this.lastSnapshotSource,
        volume: patch.volume,
        muted: patch.muted,
        keys: Object.keys(patch),
      });
    }

    this.onStatePatch(this.zone.id, patch);
  }

  private buildSnapshotPatch(): Partial<ZoneState> | null {
    const player = this.client?.player;
    const group = player?.group;

    if (!player || !group) {
      return null;
    }

    const metadata = group.playbackMetadataStatus;
    const track = metadata?.currentItem?.track;
    const container = metadata?.container;

    const trackMediaUrl = cleanString(track?.mediaUrl);
    const ownStream = isOwnStream(trackMediaUrl, container, this.ownStreamBaseUrl());
    this.lastSnapshotSource = `${ownStream ? 'own' : 'other'} ${urlForLog(trackMediaUrl) || '-'}`;
    if (ownStream) {
      // Our own stream lives exactly as long as the session that feeds it, so it is never a
      // reload target: once that session ends the URL leads nowhere, and an older external URL
      // still in the cache is not what the zone was last playing either (#418).
      if (this.lastTrackMediaUrl) {
        this.log.debug('sonos play-cache cleared; speaker is playing our own stream', {
          zoneId: this.zone.id,
          mediaUrl: trackMediaUrl || null,
        });
      }
      this.lastTrackMediaUrl = null;
      this.lastTrackTitle = null;
    } else if (trackMediaUrl) {
      const isNew = this.lastTrackMediaUrl !== trackMediaUrl;
      this.lastTrackMediaUrl = trackMediaUrl;
      this.lastTrackTitle = cleanString(track?.name) || cleanString(container?.name) || null;
      if (isNew) {
        this.log.debug('sonos play-cache updated', {
          zoneId: this.zone.id,
          mediaUrl: trackMediaUrl,
          title: this.lastTrackTitle,
        });
      }
    }

    const mode = mapPlaybackState(group.playbackState);
    const audiotype = resolveAudiotype(group, track?.mediaUrl ?? '', container?.type ?? '');
    const sourceName = resolveSourceName(audiotype, container?.name ?? '', group.name, this.zone.name);
    this.noteSpeakerSource(ownStream, trackMediaUrl, mode, sourceName, audiotype, player.isCoordinator);
    this.noteInheritedStream(player.isCoordinator, ownStream, mode);
    const title = cleanString(track?.name) || cleanString(container?.name) || sourceName;
    const artist = cleanString(track?.artist?.name) || cleanString(metadata?.streamInfo) || '';
    const album = cleanString(track?.album?.name) || '';

    const trackDurationSec =
      typeof track?.durationMillis === 'number' && Number.isFinite(track.durationMillis)
        ? Math.max(0, Math.round(track.durationMillis / 1000))
        : null;

    // A new item starts at 0; the speaker's own position takes over from the next tick.
    const item = positionItemOf(group);
    const itemChanged = item !== null && this.positionItem !== null && item !== this.positionItem;
    this.positionDuration = trackDurationSec !== null && trackDurationSec > 0 ? trackDurationSec : null;
    if (item !== null) this.positionItem = item;
    const time = itemChanged ? 0 : holdToDuration(group.positionSeconds, this.positionDuration);

    const rawCover =
      normalizeCoverUrl(firstImage(track?.images), this.host, this.port) ||
      normalizeCoverUrl(firstImage(container?.images), this.host, this.port);

    const signature = `${title}|${artist}|${album}`;

    let coverurl = '';
    if (rawCover) {
      const coverChanged = this.lastCoverRaw !== rawCover;
      const trackChanged = this.lastTrackSignature !== signature;

      if (coverChanged || trackChanged) {
        this.coverRevision += 1;
        this.lastCoverRaw = rawCover;
      }

      coverurl = withCoverRevision(rawCover, { cb: String(this.coverRevision) });
    }

    this.lastTrackSignature = signature;

    const patch: Partial<ZoneState> = {
      audiopath: '',
      mode,
      power: 'on',
      clientState: 'on',
      audiotype,
      sourceName,
      title,
      artist,
      album,
      time,
    };

    if (typeof trackDurationSec === 'number') {
      patch.duration = trackDurationSec;
    }

    const speakerVolume = readSpeakerVolume(player, group);
    if (speakerVolume && this.reconnectLevel) {
      const level = `${speakerVolume.muted}:${speakerVolume.level}`;
      this.reconnectLevel.seen ??= level;
      if (this.reconnectLevel.seen !== level) this.reconnectLevel = null;
    }
    if (speakerVolume && !this.reconnectLevel) {
      // The level the speaker reports is the zone's level, whoever set it: the Sonos app and the
      // speaker's own buttons left no trace in the zone, and Loxone kept showing the last level
      // sonn had sent (#447). A muted speaker is a silent zone, muted; the reducer clears the
      // mute again once a level above zero comes in.
      if (speakerVolume.muted) {
        patch.volume = 0;
        patch.muted = true;
      } else {
        patch.volume = reportedVolumeForZone(this.zone, speakerVolume.level);
      }
    }

    if (coverurl) {
      patch.coverurl = coverurl;
    }

    if (ownStream) {
      // What plays on a stream of ours is ours to describe. The speaker only knows the title it
      // was handed when the stream started, and taking it over kept the first track's title and
      // a duration of 0 through every track change after it (#464).
      for (const key of ['audiopath', 'audiotype', 'sourceName', 'title', 'artist', 'album', 'coverurl'] as const) {
        delete patch[key];
      }
    }

    if (audiotype === AudioType.LineIn || audiotype === AudioType.Bluetooth) {
      // An input has no length and seldom a cover, and saying nothing of either kept the last
      // track's: the TV went on under a Spotify song's cover, its time running up to the song's
      // 319 s and stopping there (#524). Only the speaker itself switches to an input, so this is
      // never our own stream between two tracks.
      patch.duration = trackDurationSec ?? 0;
      patch.coverurl = coverurl;
      if (!artist && !album) {
        patch.station = '';
        patch.title = sourceName;
      }
    }

    return patch;
  }

  /**
   * Notice the speaker switching itself away from our stream (#430).
   *
   * A Sonos soundbar goes to TV audio on its own the moment the TV comes on. Our session went on
   * regardless, so the next Spotify track was handed to the speaker again and took it back from
   * the TV. What counts is an edge: the speaker was on our stream, and is now playing (or
   * buffering) a source that is clearly someone else's. Anything else is not a takeover:
   *
   * - our own stream, under any URL of ours (a track change is a new URL on our own host);
   * - a foreign source seen before our stream ever was: that is the speaker still reporting what
   *   it played while our play() is switching it over, not a source that took it from us;
   * - a stopped or paused speaker, which is also how our own pause comes back (#345);
   * - no URL at all, which the speaker reports for a moment while it loads ours;
   * - `x-rincon:`, a speaker following a group coordinator, which is how our own grouping looks.
   *
   * TV audio and a line-in are the exception to the first two: a soundbar reports its TV input as
   * stopped, and sometimes without a URL, while the TV plays through it. Only the speaker itself
   * switches to those, so seeing one after our stream is a takeover whatever state it reports.
   *
   * So is one seen after the speaker followed another: a speaker in a group plays the group's
   * music by following, never on our stream itself. A soundbar in a group that goes to TV audio
   * is taken out of the group by Sonos ("Ungroup on Autoplay") and leads itself on its TV input
   * (#545). Anything else it leads itself with after following is the group being changed.
   */
  private noteSpeakerSource(
    ownStream: boolean,
    mediaUrl: string,
    mode: ZoneState['mode'],
    sourceName: string,
    audiotype: number,
    isCoordinator: boolean | undefined,
  ): void {
    if (ownStream) {
      this.ownStreamSeen = true;
      this.followSeen = false;
      return;
    }
    if (isCoordinator === false || /^x-rincon:/i.test(mediaUrl)) {
      this.followSeen = true;
      return;
    }
    const ownInput = audiotype === AudioType.LineIn;
    const followed = this.followSeen;
    // Sonos takes the speaker out of the group first and puts it on its input a moment later; in
    // between it leads itself with nothing playing (#545).
    if (followed && !ownInput && mode !== 'play') {
      return;
    }
    this.followSeen = false;
    if (followed ? !ownInput : !this.ownStreamSeen) {
      return;
    }
    if (!ownInput && (mode !== 'play' || !mediaUrl)) {
      return;
    }
    this.ownStreamSeen = false;
    this.pendingTakeover = { mediaUrl, sourceName, input: ownInput };
    this.log.debug('sonos speaker switched away from our stream', {
      zoneId: this.zone.id,
      mediaUrl,
      sourceName,
    });
  }

  /**
   * Stop a speaker that was left playing our stream by the speaker it followed (#430).
   *
   * When a group's coordinator leaves it, a soundbar going to TV audio say, Sonos hands the group
   * to the next speaker and that one plays on. Our stream belongs to the session of the zone that
   * led the group, which ends with the takeover, so the speaker left behind plays to nobody's
   * intent. The stop sent to it along with the takeover can still reach the old group, as Sonos
   * is regrouping at that moment; this catches the speaker as soon as it shows up on its own.
   */
  private noteInheritedStream(isCoordinator: boolean, ownStream: boolean, mode: ZoneState['mode']): void {
    const inherited = this.following && isCoordinator === true && ownStream && mode === 'play';
    this.following = isCoordinator === false;
    if (!inherited) return;
    // The music it was left with is still sonn's to play: Sonos made this speaker the coordinator
    // of the rest of a group whose soundbar stepped out for the TV, and the room it plays for goes
    // on with that music until sonn says otherwise (#545).
    if (this.hasOwnSession?.()) return;
    this.log.info('sonos speaker left playing our stream by the speaker it followed; stopping it', {
      zoneId: this.zone.id,
    });
    void this.dispatchCommand('stop');
    // And to the speaker itself. The stop above goes to the group the websocket view names, and
    // that view still named the old group for seconds after Sonos regrouped: four stops were sent
    // and the speaker played on until the stream it had buffered ran out (#430). Its own transport,
    // addressed by its own address, is the group it now leads.
    void this.stopSpeakerTransport();
  }

  private async stopSpeakerTransport(): Promise<void> {
    if (!this.host) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TRANSPORT_CHECK_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await fetch(`${sonosUpnpOrigin(this.host, this.port)}/MediaRenderer/AVTransport/Control`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPAction: '"urn:schemas-upnp-org:service:AVTransport:1#Stop"',
        },
        body: TRANSPORT_STOP_BODY,
        signal: controller.signal,
      });
      this.log.info('sonos speaker stopped on its own transport', {
        zoneId: this.zone.id,
        status: response.status,
      });
    } catch (err) {
      this.log.warn('sonos speaker transport stop failed', {
        zoneId: this.zone.id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async dispatchCommand(
    action: 'play' | 'pause' | 'stop' | 'next' | 'previous',
    retried = false,
  ): Promise<void> {
    if (action === 'stop' && !retried && this.client?.player?.isCoordinator === false) {
      // A speaker that follows another is stopped when its leader went to another source (#430).
      // Sonos has then just made it a group of its own, still playing our stream, while the view
      // here can take seconds to catch up, and the stop went to the old group: the soundbar on TV.
      // Rebuild the view first, so the stop reaches the group the speaker is in now, or, while
      // Sonos is still regrouping, so the new group is seen when it comes (noteInheritedStream).
      await this.connect();
    }
    const group = this.client?.player?.group;
    if (!group) {
      // handleCommand() already declines in this case; this only catches a group disappearing
      // between the decision and this async continuation.
      this.log.warn('sonos command ignored; group disappeared', { zoneId: this.zone.id, action });
      return;
    }

    try {
      if (action === 'play') {
        await this.dispatchPlay(group);
      } else if (action === 'pause') await group.pause();
      else if (action === 'stop') await group.stop();
      else if (action === 'next') await group.skipToNextTrack();
      else await group.skipToPreviousTrack();

      this.log.info('sonos command sent', { zoneId: this.zone.id, action });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!retried && /groupCoordinatorChanged/i.test(message)) {
        // Sonos moved the group to another speaker (a soundbar leaving it for the TV does that)
        // and the client still addresses the old one. Rebuild the view and send it again (#430).
        this.log.info('sonos group moved under us; reconnecting and retrying', {
          zoneId: this.zone.id,
          action,
        });
        await this.connect();
        if (this.client?.player?.group) {
          await this.dispatchCommand(action, true);
          return;
        }
      }
      this.log.warn('sonos command failed', { zoneId: this.zone.id, action, message });
    }
  }

  /**
   * What, if anything, the speaker itself can do with a play command.
   *
   * - `resume`: it holds a paused source of its own; group.play() picks it up where it left off.
   * - `reload`: it is idle but we know the media URL it last reported, so playStreamUrl can put
   *   the source back. A bare group.play() would not: the device's internal queue decays after
   *   idle (stream sessions expire, the container goes stale), so it flips to PLAYING for ~200ms
   *   and drops back to STOPPED.
   * - `none`: idle with nothing of ours to reload — which is the normal state after we paused our
   *   own HTTP stream, because Sonos does not pause a length-less stream, it drops it. There is no
   *   command that revives that, so the caller must hand the play back to local playback (#345).
   *
   * Our own stream is never resumed or reloaded, whatever the speaker reports for it: the
   * speaker can name its URL (and the title of whatever the radio played last), but that URL is
   * dead once the session behind it ended, so `reload` is strictly the external-source path
   * (#418).
   */
  private resolvePlayStrategy(
    group: AnySonosGroup,
  ): { kind: 'resume' } | { kind: 'reload'; url: string } | { kind: 'none'; reason: string } {
    const metadata = group.playbackMetadataStatus;
    if (isOwnStream(cleanString(metadata?.currentItem?.track?.mediaUrl), metadata?.container, this.ownStreamBaseUrl())) {
      // The speaker still holds our stream, but play only reaches this controller once the local
      // session behind it is gone, so neither resuming nor reloading that URL can produce sound:
      // the speaker flips to PLAYING and drops back to STOPPED (#418). Local playback restarts the
      // current queue item instead.
      return { kind: 'none', reason: 'own-stream-ended' };
    }
    const rawState = String(group.playbackState ?? '');
    if (rawState.toUpperCase().includes('PAUSED')) {
      return { kind: 'resume' };
    }
    const hasPlayStreamUrl =
      'playStreamUrl' in group && typeof (group as SonosGroup).playStreamUrl === 'function';
    if (this.lastTrackMediaUrl && hasPlayStreamUrl) {
      return { kind: 'reload', url: this.lastTrackMediaUrl };
    }
    return {
      kind: 'none',
      reason: !this.lastTrackMediaUrl
        ? 'no-cached-media-url'
        : 'no-s2-playStreamUrl (S1 or unsupported client)',
    };
  }

  // Diagnostic logging is intentionally verbose: when this code misbehaves we want a single
  // SPAM log to tell us exactly which branch ran, why, and with what cached state. Tune down
  // once the path is proven reliable.
  private async dispatchPlay(group: AnySonosGroup): Promise<void> {
    const metadata = group.playbackMetadataStatus;
    const currentTrack = metadata?.currentItem?.track;
    const currentContainer = metadata?.container;
    const strategy = this.resolvePlayStrategy(group);

    this.log.debug('sonos dispatch play: entry', {
      zoneId: this.zone.id,
      playbackState: String(group.playbackState ?? ''),
      strategy: strategy.kind,
      observedTrackMediaUrl: currentTrack?.mediaUrl ?? null,
      observedTrackName: currentTrack?.name ?? null,
      cachedMediaUrl: this.lastTrackMediaUrl,
      cachedTitle: this.lastTrackTitle,
      containerName: currentContainer?.name ?? null,
      containerType: currentContainer?.type ?? null,
      containerServiceId: currentContainer?.id?.serviceId ?? null,
      containerObjectId: currentContainer?.id?.objectId ?? null,
      containerAccountId: currentContainer?.id?.accountId ?? null,
    });

    if (strategy.kind === 'reload') {
      const container = {
        _objectType: 'container' as const,
        name: this.lastTrackTitle ?? this.zone.name,
        type: 'trackList',
      };
      await (group as SonosGroup).playStreamUrl(strategy.url, container);
      return;
    }

    // `none` can still land here when the speaker changed state between handleCommand's check
    // and this async continuation. group.play() is the only thing left to try, and it is what
    // the old code did unconditionally.
    await group.play();
  }
}

const GET_TRANSPORT_INFO_BODY = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:GetTransportInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
    </u:GetTransportInfo>
  </s:Body>
</s:Envelope>`;

const TRANSPORT_STOP_BODY = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:Stop xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
    </u:Stop>
  </s:Body>
</s:Envelope>`;

/** UPnP transport state to zone mode; null for anything that is not a settled answer. */
function mapTransportInfoState(state: string | null): ZoneState['mode'] | null {
  switch (String(state ?? '').toUpperCase()) {
    case 'PLAYING':
      return 'play';
    case 'PAUSED_PLAYBACK':
      return 'pause';
    case 'STOPPED':
    case 'NO_MEDIA_PRESENT':
      return 'stop';
    default:
      // TRANSITIONING, or no answer at all.
      return null;
  }
}

/**
 * Closes a client's transport without going through its own disconnect(), which can throw
 * before it gets that far. Only the S2 client has a socket to close; S1 disconnect() does not
 * throw on a dead speaker.
 */
async function closeTransport(client: AnySonosClient): Promise<void> {
  const api = (client as { api?: { disconnect?: () => Promise<void> } }).api;
  try {
    await api?.disconnect?.();
  } catch {
    // nothing left to close
  }
}

/** Waits for a promise to settle, but never longer than `ms`; its outcome is not needed. */
/** What an S2 speaker says it can do with its current item; null on S1, which cannot say. */
function speakerActions(group: AnySonosGroup): PlaybackActions | null {
  if (!('playbackActionsWrapper' in group)) return null;
  const raw = (group.playbackActionsWrapper as unknown as { raw?: PlaybackActions }).raw;
  return raw ?? null;
}

function normalizeCommand(
  command: string,
): 'play' | 'pause' | 'stop' | 'next' | 'previous' | 'seek' | 'shuffle-repeat' | null {
  const normalized = command.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'play' || normalized === 'resume') return 'play';
  if (normalized === 'pause') return 'pause';
  if (normalized === 'stop') return 'stop';
  if (normalized === 'next' || normalized === 'queueplus' || normalized === 'skip') return 'next';
  if (normalized === 'previous' || normalized === 'prev' || normalized === 'queueminus') return 'previous';
  if (normalized === 'position' || normalized === 'seek') return 'seek';
  if (normalized === 'shuffle' || normalized === 'repeat') return 'shuffle-repeat';
  return null;
}

function resolveSonosHost(zone: ZoneConfig): string | null {
  const output = primaryZoneOutput(zone);
  const controlUrl = output ? pickString(output.controlUrl) : null;
  const candidate =
    (output ? pickString(output.host) : null) ??
    (output ? pickString(output.ip) : null) ??
    (output ? pickString(output.address) : null) ??
    extractHostname(controlUrl);
  return candidate || null;
}

function pickString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function extractHostname(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * What the speaker is playing, to tell one item from the next: its name and album. Not the media
 * URL, which changes with every seek, and not the artist, which a radio stream changes with every
 * song while its name stays the station. Null when the speaker names nothing.
 */
function positionItemOf(group: AnySonosGroup): string | null {
  const metadata = group.playbackMetadataStatus;
  const name = cleanString(metadata?.currentItem?.track?.name) || cleanString(metadata?.container?.name);
  const album = cleanString(metadata?.currentItem?.track?.album?.name);
  return name || album ? `${name}|${album}` : null;
}

/** A position inside its item, so a bar cannot run past the item's own length. */
function holdToDuration(seconds: number, duration: number | null): number {
  const position = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return duration !== null ? Math.min(position, duration) : position;
}

/**
 * The volume the speaker reports. S2 keeps it per player, S1 on the group. Null while the speaker
 * has not said yet, or says something that is not a level, and for a speaker with a fixed line
 * level: taking any of those as 0 would silence the zone on every connect.
 */
function readSpeakerVolume(
  player: SonosPlayer | S1SonosPlayer,
  group: AnySonosGroup,
): { level: number; muted: boolean } | null {
  if ('volumeLevel' in player) {
    if (player.hasFixedVolume === true || !isVolumeLevel(player.volumeLevel)) return null;
    return { level: player.volumeLevel, muted: player.volumeMuted === true };
  }
  if ('volume' in group) {
    if (!isVolumeLevel(group.volume)) return null;
    return { level: group.volume, muted: group.muted === true };
  }
  return null;
}

function isVolumeLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function mapPlaybackState(state: string | null | undefined): ZoneState['mode'] {
  const token = String(state ?? '').toUpperCase();
  if (token.includes('PAUSED')) return 'pause';
  if (token.includes('PLAYING') || token.includes('BUFFERING')) return 'play';
  return 'stop';
}

/**
 * True when the speaker is playing something this server streams to it. The container identity
 * is what SonosOutput's playStreamUrl path sets; the stream URL on our own host also catches the
 * SOAP path (including its `x-rincon-mp3radio://` form), which carries no identity of ours.
 */
function isOwnStream(
  mediaUrl: string,
  container: { id?: { objectId?: string | null } | null; service?: unknown } | null | undefined,
  ownBaseUrl: string,
): boolean {
  // The marks SonosOutput puts on the container; the speaker hands both back.
  const serviceId = (container?.service as { id?: unknown } | null | undefined)?.id;
  if (
    cleanString(serviceId) === SONOS_OWN_CONTAINER_SERVICE_ID ||
    cleanString(container?.id?.objectId).startsWith(`${SONOS_OWN_CONTAINER_SERVICE_ID}:`)
  ) {
    return true;
  }
  return isOwnStreamUrl(mediaUrl, ownBaseUrl);
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstImage(images: Array<{ url?: string }> | undefined): string {
  if (!Array.isArray(images)) return '';
  for (const image of images) {
    const url = typeof image?.url === 'string' ? image.url.trim() : '';
    if (url) return url;
  }
  return '';
}

function resolveAudiotype(group: AnySonosGroup, mediaUrl: string, containerType: string): number {
  const media = mediaUrl.toLowerCase();
  const type = containerType.toLowerCase();
  const service = String(group.activeService ?? '').toLowerCase();

  if (type.includes('linein') || media.startsWith('x-rincon-stream:') || media.startsWith('x-sonos-htastream:')) {
    return AudioType.LineIn;
  }
  if (type.includes('airplay')) {
    return AudioType.AirPlay;
  }
  if (media.startsWith('x-sonos-spotify:') || media.includes('spotify') || service === '9') {
    return AudioType.Spotify;
  }
  if (type.includes('station') || media.startsWith('x-rincon-mp3radio:') || media.startsWith('x-sonosapi-radio:')) {
    return AudioType.Radio;
  }
  return AudioType.File;
}

function resolveSourceName(
  audiotype: number,
  containerName: string,
  groupName: string,
  fallbackZoneName: string,
): string {
  if (audiotype === AudioType.Spotify) return 'Spotify';
  if (audiotype === AudioType.AirPlay) return 'AirPlay';
  if (audiotype === AudioType.LineIn) return containerName || 'Line In';
  return containerName || groupName || fallbackZoneName || 'Sonos';
}

function normalizeCoverUrl(value: string, host: string | null, port: number): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!host) return null;
  return `${sonosUpnpOrigin(host, port)}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}
