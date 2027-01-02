import type { BeolinkProducts } from '@/application/zones/state/BeoLinkStateController';
import type { ZonePlayContext } from '@/domain/zones/playContext';
import { forgetPlayContext, readPlayContext } from '@/application/zones/playback/playContext';
import {
  zoneTransportCapabilities,
  type ZoneTransportCapabilities,
} from '@/application/zones/playback/transportCapabilities';
import { loudnessContourChanges, withLoudness } from '@/domain/zones/loudness';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ZoneConfig, InputConfig, GroupConfig } from '@/domain/config/types';
import type { AudioEventType } from '@/domain/zones/enums';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { ApiGroup } from '@/domain/zones/apiTypes';
import type { NotifierPort } from '@/ports/NotifierPort';
import type { ContentPort } from '@/ports/ContentPort';
import type { AudioManager } from '@/application/playback/audioManager';
import { AudioType } from '@/domain/zones/enums';
import type { ZoneAudioPreferences } from '@/application/playback/ZoneAudioPreferences';
import { ZonePlayer } from '@/application/playback/zonePlayer';
import { PlaybackQueueNavigator } from '@/application/playback/PlaybackQueueNavigator';
import { QueueController as ZoneQueueController } from '@/application/zones/QueueController';
import { OutputRouter } from '@/application/zones/OutputRouter';
import { GroupingCoordinator } from '@/application/zones/GroupingCoordinator';
import { PlaybackCoordinator } from '@/application/zones/PlaybackCoordinator';
import { AlertsCoordinator } from '@/application/zones/AlertsCoordinator';
import { InputAdapter } from '@/application/playback/inputAdapter';
import { SpotifyInputAdapter } from '@/application/playback/adapters/SpotifyInputAdapter';
import { registerPlayer, unregisterPlayer, clearPlayers } from '@/application/playback/playerRegistry';
import type { RecentsManager } from '@/application/zones/recents/recentsManager';
import { getAllGroups, getGroupByZone } from '@/application/groups/groupTracker';
import { groupVolume } from '@/application/groups/groupVolumeBalance';
import { followsLeaderStream } from '@/application/zones/helpers/groupFollower';
import type { OutputsPort } from '@/ports/OutputsPort';
import type { MemberPauseControl, OutputDeviceLink, OutputSyncStatus, ZoneOutput } from '@/ports/OutputsTypes';
import type { InputsPort } from '@/ports/InputsPort';
import { isHeardAlong, type PlaybackErrorOrigin, type PlaybackMetadata, type PlaybackSession } from '@/ports/types/playback';
import { SpeakerFollowing } from '@/application/zones/SpeakerFollowing';
import { SpeakerSourceSharing } from '@/application/zones/SpeakerSourceSharing';
import type {
  MusicContext,
  QueueAuthority,
  QueueItem,
  QueueState,
  ZoneContext,
} from '@/application/zones/internal/zoneTypes';
import { createZoneContext, fedByInput } from '@/application/zones/internal/musicContext';
import { allocateMusicKey, zoneSessionKey, type SessionKey } from '@/ports/types/SessionKey';
import { ZoneStateStore } from '@/application/zones/ZoneStateStore';
import { ZoneRepository } from '@/application/zones/ZoneRepository';
import { StateControllerManager } from '@/application/zones/state/StateControllerManager';
import { ExternalStateRouter } from '@/application/zones/state/ExternalStateRouter';
import { playBluOsPreset } from '@/application/zones/state/bluos/bluosPresetPlay';
import type { AlbumLookup } from '@/shared/appleAlbumLookup';
import { SongCovers } from '@/application/zones/radio/songCovers';
import { songCoverOn } from '@/application/zones/radio/radioSongCoverService';
import { parseBluOsPresetAudiopath, type BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';
import {
  resolveZoneStateControllerId,
  shouldUseStateControllerForCommand,
  isVolumeOwnedByStateController,
  speakerSourceSystem,
} from '@/application/zones/state/authorityPolicies';
import type { AlertMediaResource } from '@/application/alerts/types';
import {
  PowerManager,
  SystemPowerManagerExecutor,
  normalizePlaybackPreDelayMs,
  normalizePowerManagerConfig,
  type PowerSignal,
} from '@/application/zones/services/powerManager';
import { SharedPowerGroupManager } from '@/application/zones/services/sharedPowerGroupManager';
import { ZoneHeartbeatService } from '@/application/zones/services/ZoneHeartbeatService';
import { ZoneArtworkColorService } from '@/application/artwork/zoneArtworkColorService';
import { artworkService } from '@/application/artwork/artworkService';
import { InputSourceConfigurator } from '@/application/zones/services/InputSourceConfigurator';
import {
  buildInitialState,
  getZoneDefaultVolume,
} from '@/application/zones/helpers/stateHelpers';
import {
  computeAlertStartDelays,
  type AlertZoneLead,
} from '@/application/zones/helpers/alertStartAlignment';
import {
  formatEqualizerSettings,
  normalizeEqualizerBands,
  type EqualizerBands,
} from '@/domain/zones/equalizer';
import {
  createZoneAudioHelpers,
  isRadioAudiopath,
  parseLineInInputId,
  type ZoneAudioHelpers,
} from '@/application/zones/internal/zoneAudioHelpers';
import { isQueueDrivenInput } from '@/application/zones/playback/guards';
import { getMusicAssistantUserId } from '@/application/zones/internal/musicAssistantProvider';
import { QueuePersistence, type QueueFiles } from '@/application/zones/queue/queuePersistence';
import { buildQueueItemPlaybackPatch } from '@/application/zones/playback/patchBuilder';
import { primaryZoneOutput } from '@/domain/config/zoneOutput';

export type {
  AlertSnapshot,
  QueueItem,
  QueueAuthority,
  QueueState,
  ZoneContext,
} from '@/application/zones/internal/zoneTypes';

type QueueUpdateHandler = (zoneId: number, items: QueueItem[], currentIndex: number) => void;

/** What a zone that is playing takes with it when every zone is rebuilt; see `ZoneManager.replaceAll`. */
type CarriedPlayback = {
  /** The key of the music the room carries, so the rebuilt room's player drives the same session. */
  key: SessionKey;
  player: ZonePlayer;
  queue: QueueState;
  metadata: Record<string, unknown>;
  inputMode: ZoneContext['inputMode'];
  activeInput: string | null;
  state: Partial<ZoneState>;
};

/** The parts of a zone's state that say what it plays and how far it is, as opposed to its config. */
const CARRIED_STATE_KEYS = [
  'mode', 'title', 'artist', 'album', 'coverurl', 'animatedCoverUrl', 'artworkColors', 'audiopath',
  'audiotype', 'duration', 'time', 'qindex', 'qid', 'queueAuthority', 'plshuffle', 'plrepeat',
  'sourceName', 'station', 'icontype', 'type', 'volume', 'muted', 'power',
] as const satisfies ReadonlyArray<keyof ZoneState>;

type OutputState = {
  status?: 'playing' | 'paused' | 'stopped';
  position?: number;
  duration?: number;
  uri?: string;
};

type OutputErrorHandler = (zoneId: number, reason?: string, origin?: PlaybackErrorOrigin) => void;

type OutputStateHandler = (zoneId: number, state: OutputState) => void;

type OutputHandlers = {
  onQueueUpdate: QueueUpdateHandler;
  onOutputError: OutputErrorHandler;
  onOutputState: OutputStateHandler;
};

export type EqualizerUpdateResult = {
  zoneId: number;
  bands: EqualizerBands;
  equalizerSettings: string;
};

export type ZoneInputController = Pick<
  PlaybackCoordinator,
  | 'playInputSource'
  | 'clearForLineIn'
  | 'stopInputSource'
  | 'pauseInputSource'
  | 'resumeInputSource'
  | 'updateInputMetadata'
  | 'updateRadioMetadata'
  | 'updateInputCover'
  | 'updateInputVolume'
  | 'updateInputTiming'
>;

/**
 * Commands besides play that a member whose speaker is in its leader's group on the devices hands
 * to that leader (#481): its own speaker cannot act on the group. Stop is not one of them: it takes
 * the room out of the group instead (`routeDeviceGroupMemberStop`).
 */
/** Transport that `handleCommand` settles for a room of a group after its other routes. */
const GROUP_TRANSPORT_COMMANDS: ReadonlySet<string> = new Set(['play', 'resume', 'pause', 'stop', 'off']);

/** Commands for the room rather than its music: a room in a group keeps its own level. */
const ROOM_COMMANDS: ReadonlySet<string> = new Set(['volume', 'volume_set', 'mute']);

const DEVICE_GROUP_LEADER_COMMANDS: ReadonlySet<string> = new Set([
  'pause',
  'next',
  'previous',
  'queueplus',
  'queueminus',
  'position',
]);

export type ZoneQueueOps = Pick<
  ZoneQueueController,
  | 'setShuffle'
  | 'setPendingShuffle'
  | 'setRepeatMode'
  | 'seekInQueue'
  | 'appendUri'
  | 'insertUriAfterCurrent'
  | 'insertUriAt'
  | 'tracksFor'
  | 'selectIndex'
  | 'removeByUniqueId'
  | 'moveBeforeUniqueId'
  | 'clear'
  | 'undo'
>;

/** Without somewhere to keep them, queues last as long as the process: nothing read, nothing kept. */
const NO_QUEUE_FILES: QueueFiles = {
  readItems: async () => null,
  readState: async () => null,
  writeItems: async () => undefined,
  writeState: async () => undefined,
};

/** See `ZoneManager.setGroupStepOutHooks`. */
type GroupStepOutHooks = {
  stepOut: (zoneId: number) => boolean;
  bringBack: (zoneId: number, chosen?: boolean) => number[];
  isAway: (zoneId: number) => boolean;
};

export class ZoneManager {
  private readonly log = createLogger('Zones', 'Manager');
  /** Takes a zone out of the group made in sonn it is in; see `setGroupLeaveHook`. */
  private groupLeaveHook: ((zoneId: number) => boolean) | null = null;
  private groupJoinHook: ((zoneId: number, targetId: number) => void) | null = null;
  /** Takes a room out of its group for now, and back as it plays again; see `setGroupStepOutHooks`. */
  private groupStepOutHooks: GroupStepOutHooks | null = null;
  /** Rooms playing an alert outside their group's music, with the own music they had aside. */
  private readonly alertStepOuts = new Map<number, MusicContext | undefined>();
  private readonly zoneRepo = new ZoneRepository();
  private readonly stateStore: ZoneStateStore;
  private readonly queueController: ZoneQueueController;
  private readonly outputRouter: OutputRouter;
  private readonly groupingCoordinator: GroupingCoordinator;
  private readonly playbackCoordinator: PlaybackCoordinator;
  public readonly inputs!: ZoneInputController;
  public readonly queue!: ZoneQueueOps;
  private readonly alertsCoordinator: AlertsCoordinator;
  private readonly inputsPort: InputsPort;
  private readonly audioHelpers: ZoneAudioHelpers;
  private readonly stateControllers: StateControllerManager;
  private readonly sourceSharing: SpeakerSourceSharing;
  private readonly speakerFollowing: SpeakerFollowing;
  private readonly externalStateRouter: ExternalStateRouter;
  private readonly outputsPort: OutputsPort;
  private readonly contentPort: ContentPort;
  private readonly configPort: ConfigPort;
  private readonly audioManager: AudioManager;
  private readonly zoneAudioPrefs: ZoneAudioPreferences;
  private readonly powerManager: PowerManager;
  private readonly sharedPowerGroupManager: SharedPowerGroupManager;
  private readonly heartbeat: ZoneHeartbeatService;
  private readonly artworkColors: ZoneArtworkColorService;
  private readonly inputConfigurator: InputSourceConfigurator;
  private initialized = false;
  private notifier: NotifierPort;
  /** The BluOS controllers that follow a player; a player's preset is played through them. */
  private readonly bluOsPlaybacks: BluOsZonePlaybacks | null;
  private readonly queuePersistence: QueuePersistence;
  // Last full input config seen via replaceAll. Partial re-syncs (replaceZones,
  // e.g. when a dynamic browser/sendspin zone registers) don't carry the global
  // input config; without this fallback they would pass null and disable global
  // inputs like AirPlay/Spotify, tearing down every receiver.
  private lastInputs: InputConfig | null = null;
  // Same for the group config: without it a browser zone registering dropped every
  // shared power group, and with them the amps they were holding on.
  private lastGroups: GroupConfig | null = null;

  /** Read-only snapshot of the current zone state for external consumers (e.g. outputs). */
  public getZoneState(zoneId: number): ZoneState | null {
    return this.stateStore.getZoneState(zoneId);
  }

  private outputsRequirePcm(outputs: ZoneOutput[]): boolean {
    return outputs.some((output) => this.outputTypeRequiresPcm(output.type));
  }

  private outputTypeRequiresPcm(type: string): boolean {
    return type === 'airplay' || type === 'sendspin' || type === 'sendspin-cast' || type === 'snapcast';
  }

  constructor(
    notifier: NotifierPort,
    inputsPort: InputsPort,
    outputsPort: OutputsPort,
    contentPort: ContentPort,
    configPort: ConfigPort,
    recentsManager: RecentsManager,
    audioManager: AudioManager,
    zoneAudioPrefs: ZoneAudioPreferences,
    queueFiles: QueueFiles | null = null,
    bluOsPlaybacks: BluOsZonePlaybacks | null = null,
    beolinkProducts?: BeolinkProducts,
    songLookup?: Pick<AlbumLookup, 'albumsWith'>,
  ) {
    this.bluOsPlaybacks = bluOsPlaybacks;
    this.notifier = notifier;
    this.queuePersistence = new QueuePersistence(
      queueFiles ?? NO_QUEUE_FILES,
      (zoneId) => this.zoneRepo.get(zoneId),
      (zoneId, error) =>
        this.log.warn('queue persistence failed', {
          zoneId,
          message: error instanceof Error ? error.message : String(error),
        }),
    );
    this.inputsPort = inputsPort;
    this.outputsPort = outputsPort;
    this.contentPort = contentPort;
    this.configPort = configPort;
    this.audioManager = audioManager;
    // The engine finds a room's session by the key of the music the room plays, and a session's
    // room by the room that music plays through.
    this.audioManager.setMusicDirectory?.({
      keyOf: (zoneId) => this.zoneRepo.get(zoneId)?.music?.key ?? null,
      roomOf: (key) => this.zoneRepo.list().find((ctx) => ctx.music?.key === key)?.music.room ?? null,
    });
    this.externalStateRouter = new ExternalStateRouter({
      zones: this.zoneRepo,
      audioManager: this.audioManager,
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      notifyQueueUpdated: (zoneId, count) => this.notifier.notifyQueueUpdated(zoneId, count),
      setVolumeAgain: (zoneId) => {
        const ctx = this.zoneRepo.get(zoneId);
        if (ctx) this.outputRouter.dispatchVolume(ctx, ctx.outputs, ctx.state.volume);
      },
      yieldToExternalSource: (zoneId, takeover) => {
        const ctx = this.zoneRepo.get(zoneId);
        if (!ctx) {
          return false;
        }
        if (takeover.input && this.stepOutForInput(zoneId)) {
          return true;
        }
        if (!this.endOwnSession(ctx, 'switch_to_external')) {
          return false;
        }
        this.stopFollowersAfterTakeover(zoneId);
        return true;
      },
      forgetRadioStation: (zoneId) => this.stateStore.forgetRadioStation(zoneId),
      forgetPlayContext: (zoneId) => {
        const ctx = this.zoneRepo.get(zoneId);
        if (!ctx) return false;
        const shown = readPlayContext(ctx) !== null;
        forgetPlayContext(ctx);
        return shown;
      },
      deviceGroupLeaderOf: (zoneId) => this.deviceGroupLeaderOf(zoneId),
      syncMemberToLeader: (memberId, leaderId) => this.groupingCoordinator.syncMemberToLeader(memberId, leaderId),
      log: this.log,
    });
    this.stateControllers = new StateControllerManager({
      onStatePatch: (zoneId, patch) => {
        this.externalStateRouter.onStatePatch(zoneId, patch);
        this.sourceSharing.update(zoneId, patch);
        this.speakerFollowing.update(zoneId);
      },
      onSpeakerGroup: (zoneId) => this.speakerFollowing.changed(zoneId),
      onQueueMirror: (zoneId, items, currentIndex) =>
        this.externalStateRouter.onQueueMirror(zoneId, items, currentIndex),
      onExternalTakeover: (zoneId, takeover) => this.externalStateRouter.onExternalTakeover(zoneId, takeover),
      configPort,
      hasOwnSession: (zoneId) => this.audioManager.hasOwnSession(this.audioManager.keyOfRoom(zoneId)),
      musicKeyOf: (zoneId) => this.audioManager.keyOfRoom(zoneId),
      bluOsPlaybacks: bluOsPlaybacks ?? undefined,
      beolinkProducts,
    });
    this.zoneAudioPrefs = zoneAudioPrefs;
    // Share one executor so crelay/HID access is serialized across both the per-zone and
    // shared-group managers — two managers driving channels on the same relay card must not
    // open the device concurrently (#293).
    const powerExecutor = new SystemPowerManagerExecutor();
    this.powerManager = new PowerManager(this.log, powerExecutor, (zoneId, signal) => {
      // `ZoneState.power` is also exposed by the public API. Keep it aligned with the
      // last successfully applied physical power signal for configured power actions.
      if (this.powerManager.hasConfiguredActions(zoneId)) {
        this.applyPatch(zoneId, { power: signal === 1 ? 'on' : 'off' });
      }
      if (signal === 0) {
        this.externalStateRouter.onPowerOff(zoneId);
      }
    });
    this.sharedPowerGroupManager = new SharedPowerGroupManager(this.log, powerExecutor);
    this.zoneAudioPrefs.setZonePowerStateResolver((zoneId) => this.isZoneAmpWarm(zoneId));
    this.zoneAudioPrefs.setZoneEqualizerResolver((zoneId) => this.resolveBuiltinEqualizerBands(zoneId));
    this.audioHelpers = createZoneAudioHelpers(contentPort, configPort);
    const audioHelpers = this.audioHelpers;
    const notifierProxy: NotifierPort = {
      notifyZoneStateChanged: (state) => this.notifier.notifyZoneStateChanged(state),
      notifyQueueUpdated: (zoneId, queueSize) => {
        this.queuePersistence.noteItems(zoneId);
        this.notifier.notifyQueueUpdated(zoneId, queueSize);
      },
      notifyRoomFavoritesChanged: (zoneId, count) =>
        this.notifier.notifyRoomFavoritesChanged(zoneId, count),
      notifyRecentlyPlayedChanged: (zoneId, timestamp) =>
        this.notifier.notifyRecentlyPlayedChanged(zoneId, timestamp),
      notifyRescan: (status, folders, files) =>
        this.notifier.notifyRescan(status, folders, files),
      notifyReloadMusicApp: (action, provider, userId) =>
        this.notifier.notifyReloadMusicApp(action, provider, userId),
      notifyAudioSyncEvent: (payload) => this.notifier.notifyAudioSyncEvent(payload),
      notifyPlaybackFailed: (zoneId, failure) => this.notifier.notifyPlaybackFailed?.(zoneId, failure),
    };
    this.groupingCoordinator = new GroupingCoordinator({
      getState: (zoneId) => this.getState(zoneId),
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      isMemberHeld: (memberId) => this.memberPauseOf(memberId)?.isHeld() ?? false,
      speakerGroupMembersOf: (leaderId) => this.stateControllers.speakerGroupMembersOf(leaderId),
    });
    this.artworkColors = new ZoneArtworkColorService({
      getPalette: (coverUrl) => artworkService.getPalette(coverUrl),
      applyPatch: (zoneId, patch) => this.applyPatch(zoneId, patch),
    });
    this.stateStore = new ZoneStateStore(this.zoneRepo, {
      isRadioAudiopath: audioHelpers.isRadioAudiopath,
      isLineInAudiopath: audioHelpers.isLineInAudiopath,
      syncGroupMembersPatch: (leaderId, patch, force) =>
        this.groupingCoordinator.syncGroupMembersPatch(leaderId, patch, force),
      onStatePatch: (zoneId, patch, nextState) => {
        this.queuePersistence.noteState(zoneId);
        this.artworkColors.onStatePatch(zoneId, patch);
        const ctx = this.zoneRepo.get(zoneId);
        if (ctx) {
          this.powerManager.onStatePatch(zoneId, ctx.config, patch, nextState);
          this.sharedPowerGroupManager.onStatePatch(zoneId, patch, nextState);
        }
      },
      notifyOutputMetadata: (zoneId, ctx, patch) =>
        this.notifyOutputMetadata(zoneId, ctx, patch),
      notifier: notifierProxy,
      audioManager: this.audioManager,
    });
    this.queueController = new ZoneQueueController(this.zoneRepo, {
      log: this.log,
      contentPort: this.contentPort,
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      isRadioAudiopath: audioHelpers.isRadioAudiopath,
      isSpotifyAudiopath: audioHelpers.isSpotifyAudiopath,
      isMusicAssistantAudiopath: audioHelpers.isMusicAssistantAudiopath,
      providerForAudiopath: audioHelpers.providerForAudiopath,
      resolveBridgeProvider: audioHelpers.resolveBridgeProvider,
      getMusicAssistantUserId,
      getStateAudiotype: audioHelpers.getStateAudiotype,
      getStateFileType: audioHelpers.getStateFileType,
      resolveSourceName: audioHelpers.resolveSourceName,
      notifier: notifierProxy,
    });
    this.outputRouter = new OutputRouter(this.log, (zoneId, reason) => {
      this.playbackCoordinator.handlePlaybackError(zoneId, reason, 'output');
    }, this.audioManager);
    this.speakerFollowing = new SpeakerFollowing({
      getRoom: (zoneId) => this.zoneRepo.get(zoneId),
      roomsPlayingOnOwnOutputs: (ctx) => this.roomsPlayingOnOwnOutputs(ctx),
      hasOwnSession: (ctx) => this.audioManager.hasOwnSession(ctx.music.key),
      sourceOf: (zoneId) => this.stateControllers.linkableSourceOf(zoneId),
      canFollow: (zoneId) => this.stateControllers.canFollow(zoneId),
      leaderOf: (zoneId) => this.stateControllers.speakerGroupLeaderOf(zoneId),
      playsNothing: (zoneId) => this.stateControllers.playsNothing(zoneId),
      follow: (zoneId, leaderId) => this.stateControllers.follow(zoneId, leaderId),
      isGrouped: (zoneId, withId) => getGroupByZone(zoneId)?.members.includes(withId) === true,
      join: (zoneId, leaderId) => {
        // Taken out by the group manager as another group is made, its speaker would be stopped.
        this.groupStepOutHooks?.stepOut(zoneId);
        this.groupJoinHook?.(zoneId, leaderId);
      },
      leave: (zoneId) => {
        // One that has not noticed yet is stopped, as the group manager does; it would hold on for twenty seconds.
        if (this.stateControllers.saysItFollows(zoneId)) this.groupLeaveHook?.(zoneId);
        else this.groupStepOutHooks?.stepOut(zoneId);
      },
      showStopped: (zoneId) => {
        this.applyPatch(zoneId, { mode: 'stop' });
        this.showOwnQueueAfterGroup(zoneId);
      },
      log: this.log,
    });
    this.sourceSharing = new SpeakerSourceSharing({
      audioManager: this.audioManager,
      outputRouter: this.outputRouter,
      getRoom: (zoneId) => this.zoneRepo.get(zoneId),
      roomsPlayingOnOwnOutputs: (ctx) => {
        const following = this.speakerFollowing.roomsFor(ctx);
        return this.roomsPlayingOnOwnOutputs(ctx).filter((room) => !following.includes(room));
      },
      ownSourceOf: (zoneId) => this.stateControllers.ownSourceOf(zoneId),
      hearOwnSource: (zoneId, rooms, onEnd) => this.stateControllers.hearOwnSource(zoneId, rooms, onEnd),
      leaveGroup: (zoneId) => void this.groupLeaveHook?.(zoneId),
      alignOutputFormat: (carrierId, room) => this.playbackCoordinator.alignOutputFormat(carrierId, 'speaker', room),
      log: this.log,
    });
    this.playbackCoordinator = new PlaybackCoordinator({
      zones: this.zoneRepo,
      queueController: this.queueController,
      outputRouter: this.outputRouter,
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      stopAlert: (zoneId) => this.stopAlert(zoneId),
      log: this.log,
      notifier: notifierProxy,
      inputsPort: this.inputsPort,
      audioHelpers,
      contentPort: this.contentPort,
      configPort: this.configPort,
      recentsManager,
      audioManager: this.audioManager,
      zoneAudioPrefs: this.zoneAudioPrefs,
      roomsPlayingOnOwnOutputs: (ctx) => this.roomsPlayingOnOwnOutputs(ctx),
      songCovers: songLookup ? new SongCovers(songLookup) : undefined,
    });
    this.alertsCoordinator = new AlertsCoordinator({
      zones: this.zoneRepo,
      playbackCoordinator: this.playbackCoordinator,
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      log: this.log,
      audioHelpers,
      zoneAudioPrefs: this.zoneAudioPrefs,
      configPort: this.configPort,
      resumeLiveInput: (zoneId) => this.inputsPort.resumeAirplaySession(zoneId),
      alertPlays: (zoneId) => this.stepOutForAlert(zoneId),
      alertEnded: (zoneId) => this.stepBackAfterAlert(zoneId),
    });
    this.heartbeat = new ZoneHeartbeatService({
      listZones: () => this.zoneRepo.list(),
      notifier: { notifyZoneStateChanged: (state) => this.notifier.notifyZoneStateChanged(state) },
    });
    this.inputConfigurator = new InputSourceConfigurator({
      inputsPort: this.inputsPort,
      zoneRepo: this.zoneRepo,
      playback: this.playbackCoordinator,
      outputRouter: this.outputRouter,
      stateStore: this.stateStore,
      applyPatch: (zoneId, patch, force) => this.applyPatch(zoneId, patch, force),
      updateQueue: (zoneId, items, currentIndex) =>
        this.updateQueueFromOutput(zoneId, items, currentIndex),
    });
    this.inputs = this.playbackCoordinator;
    this.queue = this.queueController;
  }

  public setNotifier(notifier: NotifierPort): void {
    this.notifier = notifier;
  }

  public getOutputHandlers(): OutputHandlers {
    return {
      onQueueUpdate: (zoneId, items, currentIndex) => {
        this.updateQueueFromOutput(zoneId, items, currentIndex);
      },
      onOutputError: (zoneId, reason, origin) => {
        this.playbackCoordinator.handlePlaybackError(zoneId, reason, 'output', undefined, origin);
      },
      onOutputState: (zoneId, state) => {
        this.playbackCoordinator.updateOutputState(zoneId, state);
      },
    };
  }

  /**
   * A track length that arrived after playback started, on its way to the zone's clock.
   *
   * The engine learns it from ffmpeg for sources nobody could describe up front; see
   * `AudioManager.watchSourceDuration` for why anything at all has to be learned this late.
   */
  public applySourceDuration(zoneId: number, durationSec: number): void {
    this.playbackCoordinator.applySourceDuration(zoneId, durationSec);
  }

  /**
   * Re-read every content provider's configuration.
   *
   * The single place that knows the list. Both zone-replacement paths call it rather than
   * repeating the calls: the copy in `replaceZones` had drifted and left out YT Music and
   * YouTube, so a config save that named its zones never refreshed those two while the
   * other four were refreshed on the same request.
   */
  public refreshContentProviders(): void {
    this.contentPort.configureProviders();
    this.playbackCoordinator.refreshMusicAssistantProviderIds();
  }

  public async initialize(): Promise<void> {
    if (!this.initialized) {
      await this.configPort.load();
      const cfg = this.configPort.getConfig();
      await this.replaceAll(cfg.zones, cfg.inputs, cfg.groups ?? null);
      this.heartbeat.start();
      this.initialized = true;
    }
  }

  public async replaceAll(
    zoneConfigs: ZoneConfig[],
    inputs?: InputConfig | null,
    groups?: GroupConfig | null,
  ): Promise<void> {
    this.lastInputs = inputs ?? null;
    this.lastGroups = groups ?? null;
    const before = this.zoneRepo.list().map((ctx) => ctx.id);
    const carried = this.playbackToCarry(zoneConfigs);
    this.sourceSharing.stopAll();
    this.speakerFollowing.stopAll();
    this.powerManager.clearAll();
    this.sharedPowerGroupManager.clearAll();
    this.disposeAllOutputs();
    this.clearZoneContexts();
    clearPlayers();
    zoneConfigs.forEach((cfg) => this.registerZone(cfg, carried.get(cfg.id)?.key));
    this.carryPlaybackOver(carried);
    // The rooms of a group that played on through it play the music of the room carrying it again.
    this.syncMusicToGroups();
    for (const group of getAllGroups()) {
      this.groupingCoordinator.syncGroupMembersToLeader(group.leader);
    }
    this.sharedPowerGroupManager.configure(groups?.powerGroups, zoneConfigs);
    this.applyWakeUpDelays();
    this.inputConfigurator.configure();
    const inputsPort = this.inputsPort;
    inputsPort.syncAirplayZones(zoneConfigs);
    inputsPort.syncDlnaZones(zoneConfigs);
    inputsPort.syncBluetoothZones(zoneConfigs);
    inputsPort.syncBeolinkZones(zoneConfigs);
    inputsPort.syncSpotifyZones(zoneConfigs, inputs?.spotify ?? null);
    inputsPort.configureMusicAssistant(this.playbackCoordinator.getMusicAssistantInputHandlers());
    this.refreshContentProviders();
    await inputsPort.syncMusicAssistantZones(zoneConfigs);
    await this.stateControllers.replaceAll(zoneConfigs);
    const contexts = this.zoneRepo.list();
    this.log.info('zones registered', { count: contexts.length });
    // Broadcast initial states so clients get defaults (including volume).
    for (const ctx of contexts) {
      const controllerId = resolveZoneStateControllerId(ctx.config);
      // A zone that played on through the rebuild stays at the level it was playing at.
      const externalOwnsVolume = isVolumeOwnedByStateController(controllerId) || carried.has(ctx.id);
      const patch = externalOwnsVolume
        ? { ...ctx.state }
        : { ...ctx.state, volume: getZoneDefaultVolume(ctx.config) };
      // Broadcast initial state using the same path as patches.
      this.applyPatch(ctx.id, patch, true);
      if (!externalOwnsVolume) {
        // Push default volume to outputs so they start at the configured level.
        this.outputRouter.dispatchVolume(ctx, ctx.outputs, patch.volume ?? getZoneDefaultVolume(ctx.config));
      }
    }
    if (before.some((id) => !this.zoneRepo.get(id))) this.notifier.notifyZonesRemoved?.(this.getAllZoneStates());
  }

  public async replaceZones(
    zoneConfigs: ZoneConfig[],
    inputs?: InputConfig | null,
    groups?: GroupConfig | null,
  ): Promise<void> {
    if (!zoneConfigs || zoneConfigs.length === 0) {
      return;
    }

    // Tear down existing contexts for the affected zones.
    for (const cfg of zoneConfigs) {
      await this.stateControllers.stopForZone(cfg.id);
      this.powerManager.clearZone(cfg.id);
      await this.disposeZone(cfg.id);
    }

    // Register the new/updated zones.
    zoneConfigs.forEach((cfg) => this.registerZone(cfg));
    this.syncMusicToGroups();
    await this.stateControllers.replaceZones(zoneConfigs);

    // Refresh input services using the full current set.
    const allZones = this.zoneRepo.list().map((ctx) => ctx.config);
    const effectiveGroups = groups ?? this.lastGroups;
    this.lastGroups = effectiveGroups;
    this.sharedPowerGroupManager.configure(effectiveGroups?.powerGroups, allZones);
    this.applyWakeUpDelays();
    this.inputConfigurator.configure();
    // Partial re-syncs (e.g. dynamic browser zone registration) call this without
    // the input config; fall back to the last full one so Spotify keeps its accounts.
    // Receivers themselves are per-zone, so they can't be lost by a partial re-sync.
    const effectiveInputs = inputs ?? this.lastInputs;
    const inputsPort = this.inputsPort;
    inputsPort.syncAirplayZones(allZones);
    inputsPort.syncDlnaZones(allZones);
    inputsPort.syncBluetoothZones(allZones);
    inputsPort.syncBeolinkZones(allZones);
    inputsPort.syncSpotifyZones(allZones, effectiveInputs?.spotify ?? null);
    inputsPort.configureMusicAssistant(this.playbackCoordinator.getMusicAssistantInputHandlers());
    this.refreshContentProviders();
    await inputsPort.syncMusicAssistantZones(allZones);

    // Push initial state for the updated zones.
    for (const cfg of zoneConfigs) {
      const ctx = this.zoneRepo.get(cfg.id);
      if (!ctx) {
        continue;
      }
      const controllerId = resolveZoneStateControllerId(ctx.config);
      const externalOwnsVolume = isVolumeOwnedByStateController(controllerId);
      const patch = externalOwnsVolume
        ? { ...ctx.state }
        : { ...ctx.state, volume: getZoneDefaultVolume(ctx.config) };
      this.applyPatch(ctx.id, patch, true);
      if (!externalOwnsVolume) {
        this.outputRouter.dispatchVolume(ctx, ctx.outputs, patch.volume ?? getZoneDefaultVolume(ctx.config));
      }
    }
  }

  /**
   * The zones that are playing and stay what they are, with what they need to go on playing.
   *
   * A changed Miniserver config rebuilds every zone, and the audio session and the speaker go on
   * with sonn's stream through it. The rebuilt zone used to start at stop with an empty queue: the
   * room played on while Loxone showed it stopped, and the next track never came (#480). A zone
   * whose output changed is left out: what its new output plays is not what the session fed.
   */
  private playbackToCarry(zoneConfigs: ZoneConfig[]): Map<number, CarriedPlayback> {
    const next = new Map(zoneConfigs.map((cfg) => [cfg.id, cfg]));
    const carried = new Map<number, CarriedPlayback>();
    for (const ctx of this.zoneRepo.list()) {
      const cfg = next.get(ctx.id);
      const session = this.audioManager.getSession(ctx.music.key);
      // A room that plays its group's music has nothing of its own to carry: it plays the music of
      // the room carrying it again once the zones are back.
      if (!cfg || !session || session.state === 'stopped' || isHeardAlong(session) || ctx.music.room !== ctx.id) continue;
      if (JSON.stringify(primaryZoneOutput(ctx.config)) !== JSON.stringify(primaryZoneOutput(cfg))) continue;
      const state: Partial<ZoneState> = {};
      for (const key of CARRIED_STATE_KEYS) {
        (state as Record<string, unknown>)[key] = ctx.state[key];
      }
      carried.set(ctx.id, {
        key: ctx.music.key,
        player: ctx.player,
        queue: { ...ctx.queue, items: [...ctx.queue.items] },
        metadata: { ...ctx.metadata },
        inputMode: ctx.inputMode,
        activeInput: ctx.activeInput,
        state,
      });
    }
    return carried;
  }

  private carryPlaybackOver(carried: Map<number, CarriedPlayback>): void {
    for (const [zoneId, playback] of carried) {
      const ctx = this.zoneRepo.get(zoneId);
      if (!ctx) continue;
      Object.assign(ctx.queue, playback.queue);
      Object.assign(ctx.metadata, playback.metadata);
      ctx.inputMode = playback.inputMode;
      ctx.activeInput = playback.activeInput;
      ctx.player.takeOver(playback.player);
      this.applyPatch(zoneId, playback.state);
      this.log.info('zone kept playing through the config change', {
        zoneId,
        mode: playback.state.mode,
        items: playback.queue.items.length,
      });
    }
  }

  /**
   * Public remove for runtime-registered zones (e.g. ephemeral browser zones).
   * Tears down playback, outputs, state controller and removes the zone from
   * the registry. The original config file is untouched.
   */
  public async removeZone(zoneId: number): Promise<void> {
    await this.stateControllers.stopForZone(zoneId);
    await this.disposeZone(zoneId);
  }

  private async disposeZone(zoneId: number): Promise<void> {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return;
    }
    this.zoneAudioPrefs.setPlaybackPreDelayMs(zoneId, null);
    this.powerManager.clearZone(zoneId);
    try {
      // A room that plays its group's music leaves the music to the room carrying it.
      const session = ctx.music.room === ctx.id ? ctx.player.stop('reconfigure') : null;
      await this.stopOutputs(ctx.outputs, session);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('zone dispose failed', { zoneId, message });
    }
    // The outputs die with their context — registerAll already disposed before rebuilding, but
    // this path (replaceZones/removeZone) only stopped them. The replaced DLNA output survived
    // as a zombie: its GENA subscription kept renewing, and every volume echo it heard was
    // re-injected into the zone as a user change, sustaining the oscillation of issue #358.
    this.outputRouter.disposeOutputs(zoneId, ctx.outputs);
    unregisterPlayer(zoneId);
    this.zoneRepo.delete(zoneId);
  }

  public async shutdown(): Promise<void> {
    // First, while every zone still shows where it is: stopping the players below rewinds them.
    await this.queuePersistence.close(this.zoneRepo.list().map((ctx) => ctx.id));
    this.heartbeat.stop();
    this.sourceSharing.stopAll();
    this.speakerFollowing.stopAll();
    await this.stateControllers.stopAll();
    this.powerManager.clearAll();
    this.sharedPowerGroupManager.clearAll();
    await Promise.all(
      this.zoneRepo.list().map(async (ctx) => {
        const session = ctx.player.stop('shutdown');
        await this.stopOutputs(ctx.outputs, session);
        unregisterPlayer(ctx.id);
      }),
    );
    this.disposeAllOutputs();
    await this.inputsPort.shutdownAirplay();
    await this.inputsPort.shutdownSpotify();
    this.inputsPort.shutdownMusicAssistant();
    this.clearZoneContexts();
    this.initialized = false;
  }

  public getState(zoneId: number): ZoneState | undefined {
    return this.stateStore.getState(zoneId);
  }

  /** The station a room plays, with its own logo also while the cover of a song stands in its place. */
  public stationOf(zoneId: number): { name: string; logoUrl: string | null } | null {
    const ctx = this.zoneRepo.get(zoneId);
    const row = ctx?.queueController.current();
    // The queue keeps its station while something else plays in the room, an input or an alert.
    if (!ctx || !row || ctx.state.audiopath !== row.audiopath || !isRadioAudiopath(row.audiopath)) return null;
    const name = ctx.state.station?.trim() || row.station?.trim() || row.title?.trim();
    return name ? { name, logoUrl: songCoverOn(ctx)?.logo || row.coverurl || null } : null;
  }

  public getAllZoneStates(): ZoneState[] {
    const states: ZoneState[] = [];
    for (const ctx of this.zoneRepo.list()) {
      if (ctx.state) {
        states.push(ctx.state);
      }
    }
    return states;
  }

  public getQueue(zoneId: number, start: number, limit: number) {
    return this.queueController.getQueue(zoneId, start, limit);
  }

  /** The queue without the Loxone-facing rewrites; see QueueController.getRawQueue. */
  public getRawQueue(zoneId: number, start: number, limit: number) {
    return this.queueController.getRawQueue(zoneId, start, limit);
  }

  public getZoneVolumes(zoneId: number): ZoneConfig['volumes'] | undefined {
    return this.zoneRepo.get(zoneId)?.config?.volumes;
  }

  /**
   * Keep the level the zone already carries when the next play starts.
   *
   * The fade-in needs this. A gentle wake mutes the room and ramps back up, but the start of
   * playback lands in the middle of that ramp and would otherwise put the zone default on the
   * outputs as its own first act -- the one loud second the fade exists to avoid (#392). Marking
   * the zone says the level is already someone's decision.
   *
   * One-shot: `onPlayerStarted` consumes it. See `ZoneContext.startAtCurrentVolume`.
   */
  public keepVolumeOnNextStart(zoneId: number, keep: boolean): void {
    const ctx = this.zoneRepo.get(zoneId);
    if (ctx) {
      ctx.startAtCurrentVolume = keep ? true : undefined;
    }
  }

  /**
   * Takes a member out of the group made in sonn it is in, the rest of the group as it was, and
   * says whether it is out. The group manager does it, as for a room dropped from the group in the
   * app; a stop on a member uses it (`routeDeviceGroupMemberStop`).
   */
  public setGroupLeaveHook(hook: ((zoneId: number) => boolean) | null): void {
    this.groupLeaveHook = hook;
  }

  /** Puts a room in the group of another, as their speakers were grouped in their own app. */
  public setGroupJoinHook(hook: ((zoneId: number, targetId: number) => void) | null): void {
    this.groupJoinHook = hook;
  }

  /**
   * Takes a room out of its group for now as its speaker goes to an input of its own, and brings
   * the rooms that did back as their group plays again. The group manager does both
   * (`GroupManager.stepOut`, `GroupManager.bringBack`).
   */
  public setGroupStepOutHooks(hooks: GroupStepOutHooks | null): void {
    this.groupStepOutHooks = hooks;
  }

  /**
   * A speaker in a group went to TV audio or a line-in by itself, and left the group on the
   * speakers: Sonos takes a soundbar out of its group when the TV comes on. The room steps out of
   * the group with it until the group plays again (#545), and the group's music stops in the rooms
   * left, which stay together: a group plays one source, and the TV took it over, as when the room
   * the music plays through goes to TV (#430). True when the room stepped out.
   */
  private stepOutForInput(zoneId: number): boolean {
    const group = getGroupByZone(zoneId);
    if (!group || group.members.length < 2 || !this.groupStepOutHooks?.stepOut(zoneId)) {
      return false;
    }
    const rest = group.members.filter((memberId) => memberId !== zoneId);
    this.log.info('group stopped; one of its speakers went to an input of its own', { zoneId, rooms: rest });
    for (const memberId of rest) {
      this.handleCommand(memberId, 'stop', undefined, { groupedTargets: rest });
    }
    return true;
  }

  /**
   * The room's speaker stopped playing sonn's stream for another source and said so itself, as an
   * AirPlay speaker does when its TV input takes it over. Nothing of sonn's is heard in the room
   * any more, so the zone stops saying it plays:
   *
   * - A room that plays alone is paused, as if pause had been pressed on the speaker. Its output
   *   ends the session the speaker gave up, so play sets a new one up, which takes it back.
   * - A room that leads a group goes the way of a Sonos soundbar going to TV (#545): it steps out
   *   of the group, and the group's music stops in the rooms left, which stay together. Unlike
   *   there, the group is stopped first, the leader too, as an AirPlay group's senders stop
   *   with the leader's.
   * - Any other room of a group leaves it, and the rest plays on. A room of a fixed group, which
   *   it cannot leave, steps out of it until the group plays again.
   *
   * What came of it: `stepped_out` leaves the speaker's stream to its output to end, as nothing
   * here stops it.
   */
  public yieldSpeaker(zoneId: number): 'paused' | 'left' | 'stepped_out' | 'none' {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return 'none';
    }
    const group = getGroupByZone(zoneId);
    if (group && group.members.length > 1) {
      if (group.leader === zoneId) {
        // Stopped while the group still stands, so every sender of the group ends with the
        // leader's. Stepped out first, the music was handed to the next room, whose sender became
        // the group's lead before the room had an output of its own to stop: the stop that
        // followed reached nothing, and that sender sent silence for minutes (live test,
        // 1 January 2027). A speaker the TV took gives nothing up to an AirPlay stop.
        const rooms = [zoneId, ...group.members.filter((memberId) => memberId !== zoneId)];
        for (const memberId of rooms) {
          this.handleCommand(memberId, 'stop', undefined, { groupedTargets: rooms });
        }
        if (this.stepOutForInput(zoneId)) {
          this.showStoppedOutOfGroup(zoneId);
          return 'stepped_out';
        }
      } else if (this.groupLeaveHook?.(zoneId)) {
        // The group manager stopped the room as it let it go.
        this.log.info('room left its group; its speaker plays another source', { zoneId, id: group.id });
        return 'left';
      } else if (this.groupStepOutHooks?.stepOut(zoneId)) {
        this.showStoppedOutOfGroup(zoneId);
        return 'stepped_out';
      }
      this.log.warn('room could not leave its group for the source its speaker plays; the group pauses', {
        zoneId,
        id: group.id,
      });
    }
    if (ctx.state.mode !== 'play') {
      return 'none';
    }
    this.handleCommand(zoneId, 'pause');
    return 'paused';
  }

  /** A room out of its group with its speaker elsewhere: it shows its own music, stopped. */
  private showStoppedOutOfGroup(zoneId: number): void {
    this.applyPatch(zoneId, { mode: 'stop' });
    this.showOwnQueueAfterGroup(zoneId);
  }

  public async playContent(
    zoneId: number,
    uri: string,
    type: string,
    metadata?: PlaybackMetadata,
    options?: { startAtSec?: number },
  ): Promise<void> {
    // A BluOS player's preset is played by the player itself; it never reaches sonn's queue. Checked
    // without waiting, so every other play starts exactly as before.
    const bluOsPreset = parseBluOsPresetAudiopath(uri);
    if (bluOsPreset) {
      return this.playPresetOnBluOsPlayer(zoneId, bluOsPreset);
    }
    // Rooms that stepped out of this room's group for an input of their own are back as it plays,
    // this room too: what is chosen in it is for the whole group (#545).
    const started = this.zoneRepo.get(zoneId);
    const onOwnInput = started?.state.audiotype === AudioType.LineIn;
    const back = this.groupStepOutHooks?.bringBack(zoneId, true);
    if (onOwnInput && back?.includes(zoneId)) this.externalStateRouter.keepVolumeAfterInput(zoneId);
    if (started) started.queueHeld = false;
    // Music started in a room of a group is the group's music, played through the room that
    // carries it. Started on the room itself it became a session of the room's own, which its
    // speaker never played: the room showed a track the group was not playing (#409). A Loxone
    // fixed group has no master either: whichever of its players is played, the group plays it
    // (#430), and an item picked again in one player's queue is the group's (#524).
    const carrier = this.musicCarrierOf(zoneId);
    if (carrier !== zoneId) {
      this.log.debug('content started in a group goes to the room that carries its music', { zoneId, carrier, type });
      return this.playbackCoordinator.playContent(carrier, uri, type, metadata, options);
    }
    return this.playbackCoordinator.playContent(zoneId, uri, type, metadata, options);
  }

  private async playPresetOnBluOsPlayer(zoneId: number, preset: { zoneId: number; presetId: number }): Promise<void> {
    const result = await playBluOsPreset(zoneId, preset, {
      followsLeader: this.followedLeader(zoneId) !== null,
      playbackFor: (id) => this.bluOsPlaybacks?.get(id) ?? null,
    });
    if (!result.played) {
      this.log.warn('bluos preset not played', { zoneId, reason: result.reason });
      this.playbackCoordinator.handlePlaybackError(zoneId, result.reason, 'output');
    }
  }

  /**
   * Hand off playback from one zone to another: move the full queue (order +
   * current index) to the target, resume it at the source's elapsed position,
   * then stop and clear the source. Returns false if either zone is unknown,
   * they are the same, or the source has nothing queued.
   */
  public async handoff(sourceId: number, targetId: number): Promise<boolean> {
    if (sourceId === targetId) return false;
    const src = this.zoneRepo.get(sourceId);
    const tgt = this.zoneRepo.get(targetId);
    if (!src || !tgt) return false;
    const items = src.queue.items.slice();
    if (items.length === 0) return false;
    const startIndex = Math.min(Math.max(0, src.queue.currentIndex ?? 0), items.length - 1);
    const startAtSec = Math.max(0, src.state.time ?? 0);
    const cur = items[startIndex];
    if (!cur) return false;

    // Carry the queue + playback flags to the target.
    tgt.queue.shuffle = src.queue.shuffle;
    tgt.queue.repeat = src.queue.repeat;
    tgt.queue.authority = src.queue.authority;
    tgt.queueController.setItems(items, startIndex);

    // Empty the source — silent, queue-less and with a clean now-playing state.
    src.player.stop('handoff');
    src.queueController.setItems([], 0);
    this.applyPatch(
      sourceId,
      { mode: 'stop', title: '', artist: '', album: '', coverurl: '', station: '', duration: 0, time: 0 },
      true,
    );

    // Resume the current track on the target at the same position.
    const metadata: PlaybackMetadata = {
      title: cur.title,
      artist: cur.artist,
      album: cur.album,
      coverurl: cur.coverurl,
      duration: cur.duration,
      audiopath: cur.audiopath,
      station: cur.station,
    };
    await this.playbackCoordinator.startQueuePlayback(tgt, cur.audiopath, metadata, { startAtSec });
    this.log.info('handoff', { from: sourceId, to: targetId, items: items.length, startIndex, startAtSec });
    return true;
  }

  /**
   * Hot-update the configured output latency for a zone. Calls `setLatencyMs` on each
   * live output that supports it. Returns true if at least one output applied the value.
   */
  public setOutputLatency(zoneId: number, latencyMs: number, clientId?: string): boolean {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return false;
    }
    let applied = false;
    for (const output of ctx.outputs) {
      try {
        // A clientId targets a specific Sendspin satellite; otherwise the primary output.
        if (clientId) {
          const setSatellite = (output as { setSatelliteLatencyMs?: (id: string, ms: number) => boolean })
            .setSatelliteLatencyMs;
          if (typeof setSatellite === 'function') {
            applied = setSatellite.call(output, clientId, latencyMs) || applied;
          }
        } else if (typeof output.setLatencyMs === 'function') {
          void output.setLatencyMs(latencyMs);
          applied = true;
        }
      } catch (err) {
        // Keep going; one output failing shouldn't prevent the others.
        this.log.warn('setOutputLatency failed for output', {
          zoneId,
          outputType: output.type,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return applied;
  }

  public renameZone(zoneId: number, name: string): void {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return;
    }
    const trimmed = name.trim();
    if (!trimmed || ctx.name === trimmed) {
      return;
    }
    ctx.name = trimmed;
    const patch: Partial<ZoneState> = { name: trimmed };
    const current = ctx.queueController.current();
    const sourceName = this.audioHelpers.resolveSourceName(
      ctx.state.audiotype ?? this.audioHelpers.getInputAudioType(ctx),
      ctx,
      current,
    );
    if (sourceName) {
      patch.sourceName = sourceName;
    }
    this.applyPatch(zoneId, patch);
    void this.inputsPort.renameAirplayZone(zoneId, trimmed);
    void this.inputsPort.renameSpotifyZone(zoneId, trimmed);
  }

  /**
   * `context.groupedTargets` lists every zone a grouped command (`audio/grouped/...`) is
   * sent to, in the order it goes through them; absent for a command to this zone alone.
   */
  public handleCommand(
    zoneId: number,
    command: string,
    payload?: string,
    context?: { groupedTargets?: readonly number[] },
  ): void {
    const ctx = this.zoneRepo.get(zoneId);
    if (ctx) {
      const transport = command.trim().toLowerCase();
      if (transport === 'stop' || transport === 'off') {
        // A stop is the last word on what is starting: a Spotify start that never got going was
        // followed by the next track, and the next, every 30 s after the zone was stopped (#483).
        ctx.stopCount = (ctx.stopCount ?? 0) + 1;
      } else if (transport === 'pause') {
        // So is a pause, but it keeps the track: a pause a moment after picking one found nothing
        // playing yet to pause, and the track played once its start came through (#486).
        ctx.pauseCount = (ctx.pauseCount ?? 0) + 1;
        ctx.pauseStands = true;
      } else if (transport === 'play' || transport === 'resume') {
        // A room that got music of its own since it stepped out, over AirPlay say, resumes that.
        const resumesOwn = this.groupStepOutHooks?.isAway(zoneId) && this.audioManager.hasOwnSession(ctx.music.key);
        if (!resumesOwn) this.groupStepOutHooks?.bringBack(zoneId);
        ctx.pauseStands = false;
      }
      if (!GROUP_TRANSPORT_COMMANDS.has(command) && this.routeToMusicCarrier(ctx, command, payload, context?.groupedTargets)) {
        return;
      }
      if (this.leaveGroupOnStop(ctx, transport, context?.groupedTargets)) {
        return;
      }
      if (this.routeDeviceGroupMemberTransport(ctx, command, payload, context?.groupedTargets)) {
        return;
      }
      const controllerId = resolveZoneStateControllerId(ctx.config);
      // For routing, a paused session whose engine is still alive must stay with
      // the playback coordinator so resume/next/etc. reuse the engine rather than
      // being deflected to an external state controller that may not own the
      // current output path.
      const hasActiveLocalSession =
        this.audioManager.hasActiveLocalSession(this.audioManager.keyOfRoom(zoneId)) ||
        this.audioManager.hasLocalEngineSession(this.audioManager.keyOfRoom(zoneId));
      const shouldUseExternalController = shouldUseStateControllerForCommand(
        controllerId,
        hasActiveLocalSession,
        command,
      );
      if (shouldUseExternalController && this.stateControllers.handleCommand(zoneId, command, payload)) {
        if (transport === 'stop' || transport === 'off') this.releaseSpotifyRunOnStop(zoneId);
        return;
      }
      if (this.routeGroupMemberTransport(ctx, command, context?.groupedTargets)) {
        return;
      }
      if (this.routeToMusicCarrier(ctx, command, payload, context?.groupedTargets)) {
        return;
      }
    }
    this.playbackCoordinator.handleCommand(zoneId, command, payload);
  }

  /**
   * End the Spotify run of the zone's own queue along with a stop its speaker's controller took.
   *
   * The controller takes the stop once the zone has no session of its own left, as when the
   * session was cleared as stale after the speaker stopped reading our stream. The Spotify run
   * that fed the session plays on regardless, because only the zone's own stop lets go of it. So
   * a stop from Loxone reached the speaker and nothing of ours: the room kept its run, and a pick
   * of the room in the Spotify app was ignored, since the room still played its own queue (#457).
   */
  private releaseSpotifyRunOnStop(zoneId: number): void {
    if (!this.inputsPort.holdsSpotifyTrack(zoneId)) return;
    this.inputsPort.stopSpotifySession(zoneId, 'zone_stopped');
  }

  /**
   * Whether the zone's speaker is in its leader's group on the devices themselves: both zones play
   * through the same protocol, one that groups its speakers by itself (Sonos), and the member is
   * not one of the squeezelite kind that follows the leader's stream (`followsLeaderStream`). Such
   * a speaker plays what the leader's speaker plays, and nothing of its own.
   */
  private playsInLeadersDeviceGroup(zoneId: number): boolean {
    const ctx = this.zoneRepo.get(zoneId);
    const group = getGroupByZone(zoneId);
    if (!ctx || !group || group.leader === zoneId || group.members.length <= 1) return false;
    const leader = this.zoneRepo.get(group.leader);
    if (!leader || followsLeaderStream(ctx.outputs)) return false;
    if (!this.supportsNativeGrouping(zoneId) || !this.supportsNativeGrouping(group.leader)) return false;
    return activeOutputType(ctx) === activeOutputType(leader);
  }

  /**
   * The leader whose speaker this zone's speaker follows on the devices, or null when it plays its
   * own: the leader of its group in sonn when `playsInLeadersDeviceGroup`, or else the zone whose
   * speaker leads the group it was put in from the speakers' own app. The Sonos app groups rooms
   * without sonn knowing, and such a member showed the group's name, its own last cover and a
   * transport flapping between stop, pause and play while it played the group's music (#481).
   */
  private deviceGroupLeaderOf(zoneId: number): number | null {
    if (this.playsInLeadersDeviceGroup(zoneId)) return getGroupByZone(zoneId)!.leader;
    const leader = this.stateControllers.speakerGroupLeaderOf(zoneId);
    return leader !== null && this.zoneRepo.get(leader) ? leader : null;
  }

  /**
   * Transport on a member whose speaker is in its leader's group on the devices is the group's.
   *
   * Its own speaker controller cannot act on the group: play had nothing to resume, it said so and
   * the zone went on to its own queue, which was empty, and a pause was refused by the speaker
   * (`groupCoordinatorChanged`), again after a reconnect, while the group played on (#481). So it
   * goes to the leader, as the Sonos app does for a room in a group. Play is settled as for a
   * member that follows the leader's stream and is not held (`routeGroupMemberTransport`): a
   * playing leader has the member playing already, and otherwise the leader is played. Pause,
   * next, previous and a seek act on the whole group; stop and off take the room out of it
   * (`routeDeviceGroupMemberStop`). A grouped command that reaches the leader by itself is not
   * sent to it again. Only for a zone with a speaker controller of its own: without one, the
   * zone's own play is what starts the group's stream. Volume and mute stay with the room.
   */
  private routeDeviceGroupMemberTransport(
    ctx: ZoneContext,
    command: string,
    payload: string | undefined,
    groupedTargets?: readonly number[],
  ): boolean {
    const isPlay = command === 'play' || command === 'resume';
    const isStop = command === 'stop' || command === 'off';
    if (!isPlay && !isStop && !DEVICE_GROUP_LEADER_COMMANDS.has(command)) return false;
    if (resolveZoneStateControllerId(ctx.config) === 'internal') return false;
    const leader = this.deviceGroupLeaderOf(ctx.id);
    if (leader === null) return false;
    if (isStop) return this.routeDeviceGroupMemberStop(ctx, command, leader, groupedTargets);
    if (groupedTargets?.includes(leader)) return true;
    if (isPlay && this.getState(leader)?.mode === 'play') {
      this.applyPatch(ctx.id, { mode: 'play', clientState: 'on', power: 'on' });
      return true;
    }
    this.log.debug('group member command goes to its leader', { zoneId: ctx.id, leader, command });
    this.handleCommand(leader, command, payload);
    return true;
  }

  /**
   * Stop or off on a member whose speaker is in its leader's group on the devices takes that room
   * out of the group: it goes quiet and the rest of the group plays on. Loxone automations work
   * per room, as a stop when nobody is left in the kitchen, and handed to the leader such a stop
   * silenced every room of the group (#481).
   *
   * A group made in sonn loses the member through the group manager, as when the room is dropped
   * from the group in the app: its speaker leaves the group on the devices, and the zone is
   * stopped and shows its own queue again. A member grouped in the Sonos app has no group of
   * sonn's to leave, so its own speaker is taken out of the group here; once out, it reports its
   * own state again (`ExternalStateRouter`). A room just dropped from a group made in sonn comes
   * that way too, with the stop the group manager gives it while its speaker still follows the
   * leader: the speaker is then asked to leave from here and by the Sonos group controller alike,
   * both of the group it is in, and is out once either is done.
   *
   * A player of a Loxone fixed group cannot leave it from here: only a new config from the
   * Miniserver changes it (#434), and its players always play the same source. So a stop on one
   * still stops the whole group through its leader, and off stays with the room, as before. The
   * same goes for a room the group manager cannot take out, such as one of a fixed group a group
   * made in sonn holds. A grouped stop that reaches the leader stops the whole group by itself,
   * and a grouped off goes on to the room's own, as before.
   */
  private routeDeviceGroupMemberStop(
    ctx: ZoneContext,
    command: string,
    leader: number,
    groupedTargets?: readonly number[],
  ): boolean {
    const isOff = command === 'off';
    if (groupedTargets?.includes(leader)) return !isOff;
    const group = getGroupByZone(ctx.id);
    if (group?.leader === leader) {
      if (group.source !== 'fixed' && this.groupLeaveHook?.(ctx.id)) {
        this.log.debug('stop on a group member takes it out of the group', { zoneId: ctx.id, leader, command });
        // Whatever the group manager's stop made of a zone with nothing of its own playing, the
        // room is quiet once its speaker is out of the group, so it is shown stopped.
        this.applyPatch(ctx.id, { mode: 'stop' });
        return true;
      }
      if (isOff) return false;
      this.log.debug('stop on a group member it cannot leave goes to its leader', { zoneId: ctx.id, leader });
      this.handleCommand(leader, command);
      return true;
    }
    const output = ctx.outputs.find((candidate) => candidate.leaveGroup !== undefined);
    if (!output?.leaveGroup) {
      // Nothing here can take the speaker out. Handing the stop to the leader would silence the
      // whole group, so the room's own stop runs as usual.
      return false;
    }
    this.log.debug('stop on a speaker group member takes it out of the group', { zoneId: ctx.id, leader, command });
    const leave = output.leaveGroup.bind(output);
    void this.runMemberTransport(ctx.id, leave);
    this.releaseSpotifyRunOnStop(ctx.id);
    // Until its speaker says it is out, the zone still shows the group's music; it is quiet now.
    this.applyPatch(ctx.id, { mode: 'stop' });
    this.showOwnQueueAfterGroup(ctx.id);
    return true;
  }

  /**
   * The leader whose stream this zone's speaker plays, or null when it plays its own. See
   * `followsLeaderStream`.
   */
  private followedLeader(zoneId: number): number | null {
    const ctx = this.zoneRepo.get(zoneId);
    const group = getGroupByZone(zoneId);
    if (!ctx || !group || group.leader === zoneId || group.members.length <= 1) {
      return null;
    }
    return followsLeaderStream(ctx.outputs) ? group.leader : null;
  }

  /**
   * Hand a command for the music to the room that carries it, for a room that plays its group's
   * music (`syncMusicToGroups`).
   *
   * The music is the group's, so play, pause, next, a seek or an item picked from the queue in any
   * of its rooms acts on the group, through the room whose outputs the others follow. Run in this
   * room it acted on the room's outputs, which follow that room, and not on the group (#409).
   * Volume and mute stay with the room. A grouped command that reaches the carrying room by itself
   * is not sent there twice: this room's copy is dropped.
   *
   * Stop and off are the room's own: a Loxone automation stops a room nobody is in any more, not
   * the house (#481). So they take the room out of a group made in sonn, and the rest of the group
   * plays on; in the room that carries the music as well (`leaveGroupOnStop`). A room of a fixed
   * group cannot leave it (#434), and its players always play the same source, so there they stop
   * the group.
   *
   * Pause, play and stop of a member with a speaker of its own in a group on the devices, and of
   * a squeezelite member that can sit the group out, are settled before this
   * (`routeDeviceGroupMemberTransport`, `routeGroupMemberTransport`).
   */
  /**
   * A stop or off in the room that carries its group's music takes that room out of the group, as
   * one in any other room of it does (`routeToMusicCarrier`): the music is handed to another room
   * of the group and plays on there. Settled before the room's speaker controller, which would
   * stop the speakers of the whole group.
   *
   * A grouped stop is sent to every room of the group, the one carrying the music too, and stops
   * the group. A room of a fixed group stops it as well, as it cannot leave (#434).
   */
  private leaveGroupOnStop(ctx: ZoneContext, transport: string, groupedTargets: readonly number[] | undefined): boolean {
    if ((transport !== 'stop' && transport !== 'off') || groupedTargets?.length) {
      return false;
    }
    if (this.musicCarrierOf(ctx.id) !== ctx.id) {
      return false;
    }
    const group = getGroupByZone(ctx.id);
    if (!group || group.source === 'fixed' || group.members.length < 2) {
      return false;
    }
    if (!this.groupLeaveHook?.(ctx.id)) {
      return false;
    }
    this.log.debug('stop in the room that carries a group\'s music takes it out of the group', {
      zoneId: ctx.id,
      command: transport,
      carrier: this.musicCarrierOf(ctx.id),
    });
    // The group manager stopped the room as it let it go; it plays its own music, stopped.
    this.applyPatch(ctx.id, { mode: 'stop' });
    return true;
  }

  private routeToMusicCarrier(
    ctx: ZoneContext,
    command: string,
    payload: string | undefined,
    groupedTargets: readonly number[] | undefined,
  ): boolean {
    if (ROOM_COMMANDS.has(command)) {
      return false;
    }
    const carrier = this.musicCarrierOf(ctx.id);
    if (carrier === ctx.id) {
      return false;
    }
    if (groupedTargets?.includes(carrier)) {
      return true;
    }
    const isStop = command === 'stop' || command === 'off';
    if (isStop) {
      const group = getGroupByZone(ctx.id);
      if (group && group.source !== 'fixed' && this.groupLeaveHook?.(ctx.id)) {
        this.log.debug('stop in a group takes the room out of it', { zoneId: ctx.id, carrier, command });
        // The group manager stopped the room as it let it go; it plays its own music, stopped.
        this.applyPatch(ctx.id, { mode: 'stop' });
        return true;
      }
    }
    if ((command === 'play' || command === 'resume') && this.getState(carrier)?.mode === 'play') {
      this.applyPatch(ctx.id, { mode: 'play', clientState: 'on', power: 'on' });
      return true;
    }
    this.log.debug('command in a group goes to the room that carries its music', { zoneId: ctx.id, carrier, command });
    this.handleCommand(carrier, command, payload);
    return true;
  }

  /**
   * Pause and play of one member of a group whose protocol can pause a member alone.
   *
   * Such a member has no session of its own — it plays the leader's stream — so the usual
   * path had nothing to pause and nowhere to send it: the zone reported `pause` while its
   * speaker played on, unless an output happened to be left active from earlier, in which
   * case the output paused the whole group under a leader that kept running. And the
   * leader's next `play` was mirrored straight back onto it at the following track. Play
   * was no better: with no session it went looking in the member's own queue, where the
   * mirrored audiopath of the leader is, instead of back into the group (#409).
   *
   * So a member paused while its leader plays is handed to its output and held: the
   * leader's `play` is no longer mirrored onto it until it is played itself, which brings
   * it back through the same output. The output keeps the hold; this only asks about it.
   *
   * A pause that is not one member stepping out is left alone: one while the leader is not
   * playing, and one that is part of a grouped command over the group — the app sends that
   * to every zone in turn, in its own order, so a member may come before its leader while
   * the leader still plays. Holding it there kept it out of the group play that followed.
   *
   * Whether the leader plays is the leader zone's mode, decided here and handed to the
   * output, so the zone and the protocol cannot disagree about it.
   *
   * Play on a member that is not held is the group's play: the member has nothing of its
   * own to start, so it goes to the leader unless the group already plays or a grouped play
   * reaches the leader by itself.
   */
  private routeGroupMemberTransport(
    ctx: ZoneContext,
    command: string,
    groupedTargets?: readonly number[],
  ): boolean {
    const zoneId = ctx.id;
    const isStop = command === 'stop' || command === 'off';
    const isPlay = command === 'play' || command === 'resume';
    if (command !== 'pause' && !isStop && !isPlay) {
      return false;
    }
    const output = ctx.outputs.find((candidate) => candidate.memberPause?.() != null);
    const control = output?.memberPause?.() ?? null;
    const group = getGroupByZone(zoneId);
    // Only the output knows whether its player follows the leader's stream; it offers the
    // control only then. A session the member still has of its own does not change that:
    // it is what the zone played before it joined (another Spotify account, say, still
    // paused on its own device), and its speaker plays none of it. Sending the member's
    // pause and play there paused the whole group and woke that old session up (#409).
    if (!output || !control || !group || group.leader === zoneId || group.members.length <= 1) {
      return false;
    }
    if (isStop) {
      // A stopped member has nothing left to sit out; the zone's own stop runs as usual.
      if (control.isHeld()) {
        void this.runMemberTransport(zoneId, () => output.stop(null));
      }
      return false;
    }
    const leaderMode = this.getState(group.leader)?.mode;
    const leaderPlaying = leaderMode === 'play';
    if (command === 'pause') {
      if (!leaderPlaying || groupedTargets?.includes(group.leader)) {
        return false;
      }
      void this.runMemberTransport(zoneId, () => control.hold());
      this.applyPatch(zoneId, { mode: 'pause', clientState: 'on', power: 'on' });
      return true;
    }
    if (!control.isHeld()) {
      // A member that is not held is in the group already, and has nothing of its own to
      // play: the zone's own play started whatever its own queue still held, as a session
      // its speaker never played. Play on it is the group's play. A grouped play brings the
      // group back through the leader's own copy, a playing leader has it playing already,
      // and otherwise the leader is played.
      if (groupedTargets?.includes(group.leader)) {
        return true;
      }
      if (leaderPlaying) {
        this.applyPatch(zoneId, { mode: 'play', clientState: 'on', power: 'on' });
        return true;
      }
      this.handleCommand(group.leader, command);
      return true;
    }
    void this.runMemberTransport(zoneId, () => control.release(leaderPlaying));
    // Back in the group, the member is where the group is: playing with a playing leader,
    // otherwise waiting with it for the group's next start.
    this.applyPatch(zoneId, {
      mode: leaderPlaying ? 'play' : (leaderMode ?? 'stop'),
      clientState: 'on',
      power: 'on',
    });
    return true;
  }

  private memberPauseOf(zoneId: number): MemberPauseControl | null {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return null;
    }
    for (const output of ctx.outputs) {
      const control = output.memberPause?.();
      if (control) {
        return control;
      }
    }
    return null;
  }

  private async runMemberTransport(
    zoneId: number,
    action: () => Promise<void> | void,
  ): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.log.warn('group member transport failed', {
        zoneId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  public setPower(zoneId: number, signal: PowerSignal): boolean {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) {
      return false;
    }
    this.powerManager.forceSignal(zoneId, ctx.config, signal);
    return true;
  }

  /** Stops playback and switches the configured physical power action off immediately. */
  public powerOffImmediately(zoneId: number): boolean {
    if (!this.setPower(zoneId, 0)) {
      return false;
    }
    this.handleCommand(zoneId, 'off');
    return true;
  }

  public getPowerState(zoneId: number): {
    power: 'on' | 'off';
    target: 'on' | 'off';
    managed: boolean;
    idleTimeoutMs: number | null;
  } | null {
    const ctx = this.zoneRepo.get(zoneId);
    const state = this.getState(zoneId);
    if (!ctx || !state) {
      return null;
    }
    const snapshot = this.powerManager.getState(zoneId, ctx.config, state.power === 'on' ? 1 : 0);
    return {
      power: snapshot.power === 1 ? 'on' : 'off',
      target: snapshot.target === 1 ? 'on' : 'off',
      managed: snapshot.managed,
      idleTimeoutMs: snapshot.idleTimeoutMs,
    };
  }

  public async startAlert(
    zoneId: number,
    type: string,
    media: AlertMediaResource,
    volume: number,
    startDelayMs = 0,
  ): Promise<void> {
    return this.alertsCoordinator.startAlert(zoneId, type, media, volume, startDelayMs);
  }

  /**
   * Wake-up silence (ms) per zone that makes a multi-zone alert land in every
   * room at the same moment.
   *
   * Two things sit between "the alert started" and "the alert is heard": a cold
   * amp needs its configured wake-up delay before it passes anything, and the
   * output itself holds a buffer — a sendspin or Snapcast client plays what it
   * was handed some hundreds of ms ago. Only the first used to be counted, and
   * only when a zone was cold: with music already playing everywhere no amp is
   * cold, every zone got a floor of 0, and each room rang on its own output's
   * schedule instead of together (#359).
   *
   * So every zone is padded up to the slowest one — prepend `slowest lead minus
   * my own output buffer`, never less than my own amp's wake-up delay. A single
   * zone, or zones whose outputs report the same buffer, resolve to exactly the
   * delay they had before.
   */
  public getAlertStartDelaysMs(zoneIds: number[]): Map<number, number> {
    const leads: AlertZoneLead[] = [];
    for (const zoneId of zoneIds) {
      const ctx = this.zoneRepo.get(zoneId);
      if (!ctx) {
        continue;
      }
      const rawWakeUp = this.isZoneAmpWarm(zoneId)
        ? 0
        : (this.zoneAudioPrefs.getPlaybackPreDelayMs(zoneId) ?? 0);
      const rawLatency = this.playbackCoordinator.getRoomLagMs(ctx);
      leads.push({
        zoneId,
        wakeUpMs: Number.isFinite(rawWakeUp) ? Math.max(0, Math.round(rawWakeUp)) : 0,
        outputLatencyMs: Number.isFinite(rawLatency) ? Math.max(0, Math.round(rawLatency)) : 0,
      });
    }
    return computeAlertStartDelays(leads);
  }

  /**
   * Get an alert for these zones ready to start, and say how much wake-up silence each zone's
   * alert leads with (see `getAlertStartDelaysMs`).
   *
   * Zones whose players can only be kept in step by sharing one stream are set up to play it
   * as one: a Squeezelite player starts a stream of its own whenever it is ready, so two
   * rooms ringing their own alert rang apart (#359). Those zones hear the alert of one of
   * them, with its leading silence, so they all lead with the longest any of them needs —
   * a cold amp in one room is waited for in all of them, as they start together.
   *
   * Every zone still runs an alert of its own — its state, volume, window and restore are
   * untouched by this — and the stream is only what its speaker plays.
   */
  public prepareAlertStart(zoneIds: number[]): Map<number, number> {
    const delays = this.getAlertStartDelaysMs(zoneIds);
    for (const zones of this.prepareSyncedAlerts(zoneIds)) {
      const shared = zones.reduce((max, zoneId) => Math.max(max, delays.get(zoneId) ?? 0), 0);
      for (const zoneId of zones) {
        delays.set(zoneId, shared);
      }
    }
    return delays;
  }

  /** The sets of zones whose outputs took on to play this alert as one stream each. */
  private prepareSyncedAlerts(zoneIds: number[]): number[][] {
    const remaining = [...new Set(zoneIds)];
    const sets: number[][] = [];
    if (remaining.length < 2) {
      return sets;
    }
    const asked = new Set<string>();
    for (const zoneId of [...remaining]) {
      if (!remaining.includes(zoneId) || remaining.length < 2) {
        continue;
      }
      const ctx = this.zoneRepo.get(zoneId);
      for (const output of ctx?.outputs ?? []) {
        if (typeof output.prepareSyncedAlert !== 'function' || asked.has(output.type)) {
          continue;
        }
        // One protocol plans for all its zones at once; asking it again per zone would
        // only replace the plan it just made.
        asked.add(output.type);
        let taken: number[] = [];
        try {
          taken = output.prepareSyncedAlert(remaining).filter((id) => remaining.includes(id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log.debug('alert could not be set up as one stream', { zoneId, message });
        }
        if (taken.length >= 2) {
          sets.push(taken);
          for (const id of taken) {
            remaining.splice(remaining.indexOf(id), 1);
          }
        }
      }
    }
    return sets;
  }

  public async stopAlert(zoneId: number): Promise<void> {
    return this.alertsCoordinator.stopAlert(zoneId);
  }

  public applyPatch(zoneId: number, patch: Partial<ZoneState>, force = false): void {
    const ctx = typeof patch.volume === 'number' ? this.zoneRepo.get(zoneId) : undefined;
    const volumeBefore = ctx?.state.volume;
    this.stateStore.patch(zoneId, patch, force);
    // Loudness follows the volume, so a volume change may move the curve. Only when it really
    // does: the lift moves in half-dB steps, and most volume changes land inside one.
    if (
      ctx?.config.equalizer?.loudness &&
      typeof volumeBefore === 'number' &&
      loudnessContourChanges(volumeBefore, ctx.state.volume)
    ) {
      this.audioManager.equalizerScheduler.schedule(this.audioManager.keyOfRoom(zoneId));
    }
  }

  /** What the zone's transport controls will do right now; null when the zone is unknown. */
  public getTransportCapabilities(zoneId: number): ZoneTransportCapabilities | null {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) return null;
    // While the speaker plays something of its own, its controller says what the controls do;
    // the local queue is not what is playing (#451).
    const ownSession =
      this.audioManager.hasActiveLocalSession(this.audioManager.keyOfRoom(zoneId)) || this.audioManager.hasLocalEngineSession(this.audioManager.keyOfRoom(zoneId));
    if (!ownSession && resolveZoneStateControllerId(ctx.config) !== 'internal') {
      // A member's next, previous and seek go to its leader (`routeDeviceGroupMemberTransport`),
      // so the leader's speaker says what they do. The member's own speaker cannot read the group
      // it is in, and its empty answer left the member with play and pause only (#481).
      const leader = this.deviceGroupLeaderOf(zoneId);
      if (leader !== null && leader !== zoneId) {
        const leaders = this.stateControllers.getTransportCapabilities(leader);
        if (leaders) return leaders;
      }
      const external = this.stateControllers.getTransportCapabilities(zoneId);
      if (external) return external;
    }
    const row = ctx.queueController.current();
    const audiopath = row?.audiopath ?? ctx.state.audiopath ?? '';
    // The queue keeps its row while a phone or another input plays in the room.
    const lineInId = ctx.inputMode === 'linein' || isQueueDrivenInput(ctx.inputMode) ? parseLineInInputId(audiopath) : null;
    return zoneTransportCapabilities(ctx, (authority) => this.queueController.isLocalQueueAuthority(authority), {
      lineIn: lineInId ? { controllable: this.inputsPort.isLineInControllable(lineInId) } : null,
      loneStation:
        ctx.queue.items.length <= 1 && isRadioAudiopath(audiopath)
          ? { tracks: ctx.metadata.radioControllable === true }
          : null,
    });
  }

  /** The alert a zone is playing right now; null when it plays none or is unknown. */
  public getActiveAlertEvent(zoneId: number): AudioEventType | null {
    const alert = this.zoneRepo.get(zoneId)?.alert;
    return alert ? this.audioHelpers.resolveAlertEventType(alert.type) : null;
  }

  /** What a zone is playing from — see {@link readPlayContext}. */
  public getPlayContext(zoneId: number): ZonePlayContext | null {
    return readPlayContext(this.zoneRepo.get(zoneId));
  }

  /** Whether loudness compensation is switched on for a zone; null when the zone is unknown. */
  public getLoudness(zoneId: number): boolean | null {
    const ctx = this.zoneRepo.get(zoneId);
    return ctx ? ctx.config.equalizer?.loudness === true : null;
  }

  /** Switches loudness compensation for a zone and applies it to what is playing. */
  public async setLoudness(zoneId: number, enabled: boolean): Promise<boolean | null> {
    let found = false;
    await this.configPort.updateConfig((cfg) => {
      const zone = cfg.zones.find((entry) => entry.id === zoneId);
      if (!zone) {
        return;
      }
      found = true;
      zone.equalizer = applyLoudnessFlag(zone.equalizer, enabled);
    });
    if (!found) {
      return null;
    }
    const ctx = this.zoneRepo.get(zoneId);
    if (ctx) {
      ctx.config.equalizer = applyLoudnessFlag(ctx.config.equalizer, enabled);
    }
    this.audioManager.equalizerScheduler.schedule(this.audioManager.keyOfRoom(zoneId));
    return enabled;
  }

  /** Whether a zone plays on when its queue runs out; null when the zone is unknown. */
  public getAutoplay(zoneId: number): boolean | null {
    const ctx = this.zoneRepo.get(zoneId);
    return ctx ? ctx.config.playback?.autoplay === true : null;
  }

  /**
   * Sets whether a zone plays on when its queue runs out, and says so to whoever follows the zone.
   *
   * It takes hold on the track that is playing: a queue already on its last track gets its
   * company on the next second of it.
   */
  public async setAutoplay(zoneId: number, enabled: boolean): Promise<boolean | null> {
    let found = false;
    await this.configPort.updateConfig((cfg) => {
      const zone = cfg.zones.find((entry) => entry.id === zoneId);
      if (!zone) {
        return;
      }
      found = true;
      zone.playback = applyAutoplayFlag(zone.playback, enabled);
    });
    if (!found) {
      return null;
    }
    const ctx = this.zoneRepo.get(zoneId);
    if (ctx) {
      ctx.config.playback = applyAutoplayFlag(ctx.config.playback, enabled);
      this.notifier.notifyZoneStateChanged(ctx.state);
    }
    return enabled;
  }

  public async setEqualizerBands(zoneId: number, bands: unknown): Promise<EqualizerUpdateResult | null> {
    const normalized = normalizeEqualizerBands(bands);
    if (!normalized) {
      return null;
    }

    let found = false;
    await this.configPort.updateConfig((cfg) => {
      const zone = cfg.zones.find((entry) => entry.id === zoneId);
      if (!zone) {
        return;
      }
      found = true;
      zone.equalizer = { ...(zone.equalizer ?? {}), bands: [...normalized] };
    });

    if (!found) {
      return null;
    }

    const equalizerSettings = formatEqualizerSettings(normalized);
    const ctx = this.zoneRepo.get(zoneId);
    if (ctx) {
      ctx.config.equalizer = { ...(ctx.config.equalizer ?? {}), bands: [...normalized] };
    }
    this.applyPatch(zoneId, { eq: [...normalized] as EqualizerBands }, true);

    if (ctx?.config.equalizer?.provider === 'builtin') {
      this.audioManager.equalizerScheduler.schedule(this.audioManager.keyOfRoom(zoneId));
    }

    return {
      zoneId,
      bands: [...normalized] as EqualizerBands,
      equalizerSettings,
    };
  }

  /**
   * Returns the EQ bands to bake into the ffmpeg pipeline for this zone, or null when EQ
   * handling is off or delegated to a forwarder.
   */
  private resolveBuiltinEqualizerBands(zoneId: number): ReadonlyArray<number> | null {
    const ctx = this.zoneRepo.get(zoneId);
    const eq = ctx?.config.equalizer;
    const bands = eq && eq.provider === 'builtin' && Array.isArray(eq.bands) ? eq.bands : null;
    // Loudness is ours to apply whoever applies the equalizer — see `ZoneEqualizerConfig.loudness`.
    if (ctx && eq?.loudness) {
      return withLoudness(bands, ctx.state.volume);
    }
    return bands;
  }

  /**
   * A member that just left its group shows its own music again (#409). While it followed the
   * leader it mirrored the leader's track, and after the group was dissolved it kept showing
   * that, although play on it restores the queue it had before it joined. It shows that queue's
   * current item now, stopped, as play will pick it up.
   */
  public showOwnQueueAfterGroup(zoneId: number): void {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx || getGroupByZone(zoneId)) {
      return;
    }
    const current = ctx.queueController.current();
    if (!current) {
      this.applyPatch(zoneId, {
        title: '',
        artist: '',
        album: '',
        coverurl: '',
        audiopath: '',
        station: '',
        time: 0,
        duration: 0,
      });
      return;
    }
    const audiotype = this.audioHelpers.getStateAudiotype(ctx, current);
    const sourceName = this.audioHelpers.resolveSourceName(audiotype, ctx, current);
    this.applyPatch(zoneId, {
      title: current.title,
      artist: current.artist,
      album: current.album,
      coverurl: current.coverurl,
      audiopath: current.audiopath,
      station: current.station,
      qindex: ctx.queueController.currentIndex(),
      qid: current.unique_id,
      time: 0,
      duration: current.duration ?? 0,
      ...(audiotype != null ? { audiotype } : {}),
      ...(sourceName ? { sourceName } : {}),
    });
  }

  /**
   * Give every room the music its group says it plays.
   *
   * A group plays one music, which the room leading it on the devices carries: its outputs are
   * what the others follow. Every other room of the group refers to that music, so whatever is
   * started, stepped or paused in any of them is the group's. A room that is in no group plays a
   * music of its own: the one it had before it joined, stopped, or else a new one. The room that
   * carries a music is the one that keeps it when a group comes apart.
   *
   * Called after every change of the groups. While the group manager takes a group down to put
   * it up again around another room, nothing is undone here: the rooms go on sharing the music
   * until the new group says who carries it.
   */
  public syncMusicToGroups(): void {
    for (const group of getAllGroups()) {
      const carrier = this.zoneRepo.get(group.leader);
      if (!carrier) continue;
      if (carrier.music.room !== carrier.id) {
        this.carryMusic(carrier);
      }
      for (const memberId of group.members) {
        const member = memberId === carrier.id ? undefined : this.zoneRepo.get(memberId);
        // A room playing an alert on a music of its own comes back once it is over.
        if (member && member.music !== carrier.music && !this.alertStepOuts.has(memberId)) {
          this.shareMusic(member, carrier.music);
        }
      }
    }
    for (const ctx of this.zoneRepo.list()) {
      if (ctx.music.room !== ctx.id && !getGroupByZone(ctx.id)) {
        this.playOwnMusic(ctx);
      }
    }
    const leaders = getAllGroups().map(({ leader }) => leader);
    this.sourceSharing.updateAll(leaders);
    for (const leader of leaders) this.speakerFollowing.update(leader);
  }

  /**
   * Have a room that plays its group's music play an alert on a music of its own, so the group's
   * music goes on in the other rooms: played on the group's player, the alert stopped the group
   * and took it over. The room's own music, if it has one waiting, is kept aside meanwhile. The
   * room that carries the music plays the alert on it, as a room playing alone does.
   */
  private stepOutForAlert(zoneId: number): void {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx || ctx.music.room === ctx.id || this.alertStepOuts.has(zoneId)) {
      return;
    }
    this.alertStepOuts.set(zoneId, ctx.ownMusic);
    delete ctx.ownMusic;
    ctx.music = this.createMusic(ctx.id, allocateMusicKey());
    registerPlayer(ctx.id, ctx.music.player);
    this.log.debug('room steps out of its group\'s music for an alert', { zoneId });
  }

  /** Put a room that stepped out for an alert back in its group's music (`stepOutForAlert`). */
  private stepBackAfterAlert(zoneId: number): void {
    if (!this.alertStepOuts.has(zoneId)) {
      return;
    }
    const own = this.alertStepOuts.get(zoneId);
    this.alertStepOuts.delete(zoneId);
    this.syncMusicToGroups();
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx || !own) {
      return;
    }
    if (ctx.music.room !== ctx.id) {
      // Back in the group: the music of its own it had before is what it keeps aside.
      ctx.ownMusic = own;
    } else if (ctx.music.player.getState().mode === 'stopped') {
      // Out of the group by now: it plays the music it had of its own again.
      own.room = ctx.id;
      ctx.music = own;
      registerPlayer(ctx.id, own.player);
    }
    if (ctx.music.room !== ctx.id) {
      this.groupingCoordinator.syncMemberToLeader(ctx.id, ctx.music.room);
    }
  }

  /**
   * The rooms of a group, besides `ctx`, whose outputs play the music `ctx` carries themselves.
   *
   * Most of a group's rooms hear its music through the protocol of the room carrying it: their
   * players join its stream on the devices. A room that no protocol of that room reaches plays it
   * on its own outputs instead, each of them reading the music's session from the engine: a room
   * on another protocol; and a room on a protocol
   * that cannot group at all (DLNA, Cast, Music Assistant), which has no other way to hear it.
   */
  public roomsPlayingOnOwnOutputs(ctx: ZoneContext): ZoneContext[] {
    if (ctx.music?.room !== ctx.id) {
      return [];
    }
    const rooms: ZoneContext[] = [];
    for (const room of this.zoneRepo.list()) {
      if (room !== ctx && room.music === ctx.music && this.playsOnOwnOutputs(ctx.id, room.id)) {
        rooms.push(room);
      }
    }
    return rooms;
  }

  private playsOnOwnOutputs(carrierId: number, roomId: number): boolean {
    const protocolOf = (zoneId: number): string => {
      const snapshot = this.getTechnicalSnapshot(zoneId);
      return snapshot?.activeOutput ?? snapshot?.transports[0] ?? 'unknown';
    };
    const carrierProtocol = protocolOf(carrierId);
    const roomProtocol = protocolOf(roomId);
    if (carrierProtocol === 'unknown' || roomProtocol === 'unknown') {
      return false;
    }
    return carrierProtocol !== roomProtocol || !this.supportsNativeGrouping(carrierId);
  }

  /** The room that carries the music `zoneId` plays: itself, or the room its group plays through. */
  public musicCarrierOf(zoneId: number): number {
    const room = this.zoneRepo.get(zoneId)?.music?.room;
    return room !== undefined && this.zoneRepo.get(room) ? room : zoneId;
  }

  /**
   * Make `ctx` the room its music plays through, as the room that carried it leaves the group. A
   * music that is playing goes on: its session is handed to this room's outputs as it is.
   */
  private carryMusic(ctx: ZoneContext): void {
    const from = ctx.music.room;
    ctx.music.room = ctx.id;
    // An input is a room's: the one the music came in through goes on feeding it from there.
    if (ctx.music.inputRoom === undefined && fedByInput(ctx.music)) {
      ctx.music.inputRoom = from;
    }
    if (ctx.music.inputRoom === ctx.id) {
      delete ctx.music.inputRoom;
    }
    delete ctx.ownMusic;
    const session = this.audioManager.getSession(ctx.music.key);
    this.log.info('room carries its group\'s music now', { zoneId: ctx.id, from, session: session?.state ?? null });
    if (!session || session.state === 'stopped' || isHeardAlong(session)) {
      return;
    }
    if (ctx.outputs.some((output) => output.carryGroup)) {
      void this.takeOverDevices(ctx, from);
      return;
    }
    this.startCarriedMusic(ctx, session);
  }

  /**
   * Have the outputs of a room that now carries its group's music take the group's devices over
   * from the room that drove them, the music playing on: a Sonos speaker becomes the coordinator
   * of the speaker group as it plays. Outputs that cannot are given the session to start.
   */
  private async takeOverDevices(ctx: ZoneContext, from: number): Promise<void> {
    const stops = ctx.stopCount ?? 0;
    const pauses = ctx.pauseCount ?? 0;
    // Whether the music is still this room's to carry, and still plays. The same breath can stop
    // it: a group whose leader's speaker went to TV is handed on and stopped at once, and the
    // music started after that stop kept the next room's sender sending silence (live test,
    // 1 January 2027).
    const playing = (): PlaybackSession | null => {
      const now = this.audioManager.getSession(ctx.music.key);
      return ctx.music.room === ctx.id &&
        (ctx.stopCount ?? 0) === stops &&
        (ctx.pauseCount ?? 0) === pauses &&
        now?.state === 'playing'
        ? now
        : null;
    };
    // After the rest of the group change, which the protocols are told of in the same breath.
    await Promise.resolve();
    if (!playing()) {
      this.log.debug('group\'s music stopped as it was handed on; nothing to take over', { zoneId: ctx.id, from });
      return;
    }
    for (const output of ctx.outputs) {
      try {
        if (output.carryGroup && (await output.carryGroup(from))) {
          ctx.activeOutput = output.type;
          ctx.activeOutputTypes = new Set([output.type]);
          this.log.info('group\'s devices play on under another room', { zoneId: ctx.id, from, output: output.type });
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('taking a group\'s devices over failed', { zoneId: ctx.id, from, message });
      }
    }
    const now = playing();
    if (now) {
      this.startCarriedMusic(ctx, now);
    }
  }

  /** Start a running session on the outputs of the room that carries it now. */
  private startCarriedMusic(ctx: ZoneContext, session: PlaybackSession): void {
    if (session.state !== 'playing') {
      return;
    }
    this.outputRouter.dispatchOutputs(ctx, ctx.outputs, 'play', session);
    // A room that played the music through the room that carried it may now play it on its own
    // outputs, on another protocol than this room's. One already playing it there goes on.
    for (const room of this.roomsPlayingOnOwnOutputs(ctx)) {
      if (!room.activeOutput) {
        this.outputRouter.dispatchOutputs(room, room.outputs, 'play', session);
      }
    }
  }

  /**
   * Have `ctx` play `music`, the music of the group it joined. What the room played on its own is
   * ended and kept, stopped, for when it leaves again.
   */
  private shareMusic(ctx: ZoneContext, music: MusicContext): void {
    if (ctx.music.room === ctx.id) {
      this.endOwnSession(ctx, 'joined_group');
      ctx.ownMusic = ctx.music;
    }
    ctx.music = music;
    registerPlayer(ctx.id, music.player);
    this.log.debug('room plays its group\'s music', { zoneId: ctx.id, carrier: music.room, key: music.key });
    const carrier = this.zoneRepo.get(music.room);
    const session = this.audioManager.getSession(music.key);
    // What a speaker plays by itself is started anew for all who hear it (`sourceSharing`).
    if (isHeardAlong(session)) return;
    if (carrier && session?.state === 'playing' && this.playsOnOwnOutputs(carrier.id, ctx.id)) {
      this.outputRouter.dispatchOutputs(ctx, ctx.outputs, 'play', session);
    }
  }

  /**
   * Give a room out of its group a music of its own again: the one it had, stopped, or a new one.
   * The group's music stays with the room that carries it.
   */
  private playOwnMusic(ctx: ZoneContext): void {
    const own = ctx.ownMusic ?? this.createMusic(ctx.id, allocateMusicKey());
    delete ctx.ownMusic;
    own.room = ctx.id;
    ctx.music = own;
    registerPlayer(ctx.id, own.player);
    this.log.debug('room plays its own music again', { zoneId: ctx.id, key: own.key });
  }

  /**
   * Bring a group's rooms in line with the room that carries its music, as the group is formed or
   * changed: they play its music (`syncMusicToGroups`) and show its state.
   *
   * Whatever a room played on its own is ended as it joins (#409). Nothing did that before: a room
   * that had another Spotify account on, paused on its own Connect device, kept that session after
   * it joined. It played to nobody, but it was still the room's — its pause and play went there
   * instead of to the group, and minutes later Soloist could pick it up again and play it into the
   * speaker that was meant to follow the group.
   */
  public syncGroupMembersToLeader(leaderId: number): void {
    this.syncMusicToGroups();
    this.groupingCoordinator.syncGroupMembersToLeader(leaderId);
  }

  /**
   * A leader whose speaker went to a source of its own (#430: a soundbar going to TV audio) takes
   * its group's other speakers down with it. Sonos hands a group whose coordinator leaves it to
   * the next speaker, which went on playing the leader's music on its own. The group stands for
   * one source; when that source is taken over the rest of the group goes quiet too.
   */
  private stopFollowersAfterTakeover(leaderId: number): void {
    const group = getGroupByZone(leaderId);
    if (!group || group.leader !== leaderId) {
      return;
    }
    for (const member of group.members) {
      if (member === leaderId || !this.zoneRepo.get(member)) continue;
      const sent = this.stateControllers.handleCommand(member, 'stop');
      this.log.info('group member stopped; its leader went to another source', {
        zoneId: member,
        leaderId,
        sent,
      });
    }
  }

  /**
   * End a zone's own playback — the engine session and the input that fed it — without
   * touching its speaker, which is now somebody else's: a member about to follow the leader's
   * stream, or a speaker that switched itself to another source (#430). The zone's own stop
   * would have stopped that player too, and it is not the zone's to stop any more.
   *
   * Only what is the zone's own: a line-in is not released by its audiopath here, since
   * a member mirrors its leader's and the source would be the group's.
   *
   * Returns false when the zone had no session or input of its own to end.
   *
   * The `switch_to_` reason makes an AirPlay receiver restart and drop its sender, so a phone
   * streaming into a speaker that went to another source falls back to its own speaker.
   */
  private endOwnSession(ctx: ZoneContext, reason: 'joined_group' | 'switch_to_external'): boolean {
    const input = ctx.activeInput ?? ctx.inputMode;
    if (reason === 'switch_to_external') {
      // The speaker is somebody else's now. The queue stays as the listener left it but does not
      // walk on by itself, and a start still on its way gives up: a queue advance took a Sonos
      // back minutes after it had gone to a Spotify session started from the app (#452).
      ctx.queueHeld = true;
      ctx.yieldCount = (ctx.yieldCount ?? 0) + 1;
    }
    if (!this.audioManager.getSession(this.audioManager.keyOfRoom(ctx.id)) && !input) {
      if (reason === 'switch_to_external') {
        // Our session can have ended just before the speaker went elsewhere, and still leave the
        // Spotify run that fed it alive, holding the account and moving on to the next track.
        this.inputsPort.stopSpotifySession(ctx.id, reason);
      }
      return false;
    }
    if (reason === 'joined_group') {
      this.log.info('zone joined a group it follows; ending its own session', { zoneId: ctx.id, input });
    }
    // Nothing of the zone's own goes to the speaker from here on, so the stop below is not
    // dispatched to it either.
    ctx.activeOutput = null;
    ctx.activeOutputTypes = new Set();
    if (input === 'airplay') {
      this.inputsPort.stopAirplaySession(ctx.id, reason);
    }
    if (input === 'beolink') {
      this.inputsPort.leaveBeolink(ctx.id);
    }
    if (input === 'musicassistant') {
      void this.inputsPort.switchAway(ctx.id).catch(() => undefined);
    }
    // Whether the zone played Spotify as an input or from its own queue, a run or a Connect
    // session of its own is let go of: it holds the account, and a Connect device left
    // active is one the account can wake up again later.
    this.inputsPort.stopSpotifySession(ctx.id, reason);
    ctx.queue.authority = 'local';
    this.playbackCoordinator.setInputMode(ctx, null);
    ctx.player.stop();
    return true;
  }

  public getMetadata(zoneId: number): Record<string, unknown> | undefined {
    return this.stateStore.getMetadata(zoneId);
  }

  public getTechnicalSnapshot(zoneId: number): {
    inputMode: ZoneContext['inputMode'];
    queueAuthority: QueueAuthority | null;
    activeInput: string | null;
    activeOutput: string | null;
    transports: string[];
    outputs: string[];
  } | null {
    return this.stateStore.getTechnicalSnapshot(zoneId);
  }

  public getOutputCapabilities(zoneId: number): Record<string, unknown> | null {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) return null;
    const output =
      ctx.outputs.find((candidate) => candidate.type === ctx.activeOutput) ?? ctx.outputs[0];
    return output ? this.outputsPort.getCapabilities(output).protocolCapabilities ?? null : null;
  }

  /**
   * The speaker system whose own source this zone plays, outside this server; null when what it
   * plays is ours, or nothing. See `speakerSourceSystem`. A zone that follows a leader, in a group
   * of this server's or one made on the speakers themselves, plays what its leader plays.
   */
  public speakerSourceOf(zoneId: number): string | null {
    const playsAs = this.deviceGroupLeaderOf(zoneId) ?? getGroupByZone(zoneId)?.leader ?? zoneId;
    const ctx = this.zoneRepo.get(playsAs);
    if (!ctx || !this.zoneRepo.get(zoneId)) return null;
    const session = this.audioManager.getSession(this.audioManager.keyOfRoom(playsAs));
    return speakerSourceSystem({
      controllerId: resolveZoneStateControllerId(ctx.config),
      mode: ctx.state?.mode,
      hasSession: session !== null && !isHeardAlong(session),
      input: ctx.activeInput ?? ctx.inputMode,
      audiopath: ctx.state?.audiopath,
    });
  }

  /**
   * Which zones play as one, or null when this zone plays on its own.
   *
   * From the group tracker — the same authority the grouping commands and the Loxone projection use —
   * and else from the speakers, for a group made in their own app. It is deliberately not read off
   * `ZoneState`: `syncedzones` is typed there but never assigned, so anything trusting it reports
   * "not grouped" for every zone forever.
   */
  public getGroupMembership(zoneId: number): ApiGroup | null {
    const group = getGroupByZone(zoneId);
    if (group && group.members.length > 1) {
      const kind = group.source === 'fixed' ? 'fixed' : 'sonn';
      return this.toApiGroup(group.id, kind, group.leader, group.members);
    }
    // Grouped in the speakers' own app: shown as it plays, though the speakers own it.
    const coordinator = this.stateControllers.speakerGroupLeaderOf(zoneId) ?? zoneId;
    const members = this.stateControllers
      .speakerGroupMembersOf(coordinator)
      .filter((memberId) => memberId !== coordinator && this.zoneRepo.get(memberId));
    if (!members.length || !this.zoneRepo.get(coordinator)) {
      return null;
    }
    return this.toApiGroup(`speaker-${coordinator}`, 'speaker', coordinator, [coordinator, ...members]);
  }

  private toApiGroup(id: string, kind: ApiGroup['kind'], origin: number, members: readonly number[]): ApiGroup {
    const rooms = [...new Set(members)].sort((a, b) => a - b);
    return {
      id,
      kind,
      members: rooms,
      origin,
      volume: groupVolume(rooms.map((memberId) => this.zoneRepo.get(memberId)?.state.volume ?? 0)),
    };
  }

  /**
   * Whether this zone's active output can hold a group together by itself.
   *
   * False for a protocol that just hands bytes to one renderer — DLNA, Cast, Music
   * Assistant. Grouping such a zone needs the mixed group controller to feed each member,
   * which is why this is asked per zone rather than assumed from the protocol name.
   */
  public supportsNativeGrouping(zoneId: number): boolean {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) return false;
    const output =
      ctx.outputs.find((candidate) => candidate.type === ctx.activeOutput) ?? ctx.outputs[0];
    return output?.supportsNativeGrouping?.() === true;
  }

  /**
   * How the active output is timed against its device, or null when the protocol cannot say.
   *
   * The active output rather than all of them: a zone plays through one, and reporting a list
   * would imply a choice the caller does not have. See [[OutputSyncStatus]] for what it carries.
   */
  public getOutputSyncStatus(zoneId: number): OutputSyncStatus | null {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) return null;
    const output =
      ctx.outputs.find((candidate) => candidate.type === ctx.activeOutput) ?? ctx.outputs[0];
    return output?.getSyncStatus?.() ?? null;
  }

  /**
   * Whether the active output's device is connected, or null when the protocol holds no
   * connection to speak of. See [[OutputDeviceLink]].
   */
  public getOutputDeviceLink(zoneId: number): OutputDeviceLink | null {
    const ctx = this.zoneRepo.get(zoneId);
    if (!ctx) return null;
    const output =
      ctx.outputs.find((candidate) => candidate.type === ctx.activeOutput) ?? ctx.outputs[0];
    return output?.getDeviceLink?.() ?? null;
  }

  private registerZone(config: ZoneConfig, musicKey?: SessionKey): void {
    this.zoneAudioPrefs.setPlaybackPreDelayMs(
      config.id,
      normalizePlaybackPreDelayMs(config.powerManager?.playbackPreDelayMs),
    );
    const outputs = this.outputsPort.buildOutputs(config);
    const music = this.createMusic(config.id, musicKey ?? zoneSessionKey(config.id));
    const context = createZoneContext(
      {
        id: config.id,
        name: config.name,
        sourceMac: config.sourceMac,
        config,
        state: buildInitialState(config),
        outputs,
        outputTimingActive: false,
        lastOutputTimingAt: 0,
        lastZoneBroadcastAt: 0,
        lastMetadataDispatchAt: 0,
        activeOutputTypes: new Set(),
        activeOutput: null,
        alert: undefined,
      },
      music,
    );
    this.zoneRepo.set(config.id, context);
    registerPlayer(config.id, music.player);
    this.stateStore.setInitial(config.id, context.state);
    void this.restoreQueue(context);
  }

  /**
   * Make a music, stopped and empty, that plays through `room`.
   *
   * Everything it calls back goes to the room it plays through at that moment (`music.room`), not
   * to the room it was made for: a group's music outlives the room it started in.
   */
  private createMusic(room: number, key: SessionKey): MusicContext {
    const roomCtx = (): ZoneContext | undefined => this.zoneRepo.get(music.room);
    const player = new ZonePlayer(
      this.audioManager,
      key,
      '',
      '',
      () => this.zoneRepo.list().some((ctx) => ctx.music === music && this.outputsRequirePcm(ctx.outputs)),
    );
    // A music that no room plays any more (one a room put aside, or left behind) tells nobody.
    this.playbackCoordinator.setupPlayerListeners(player, () =>
      this.zoneRepo.list().some((ctx) => ctx.music === music) ? music.room : null,
    );
    const queue: QueueState = {
      items: [],
      shuffle: false,
      repeat: 0,
      currentIndex: 0,
      authority: 'local',
    };
    const queueController = new PlaybackQueueNavigator(queue);
    const inputAdapter = new InputAdapter({
      player,
      setVolume: (level) => this.playbackCoordinator.setRoomVolume(music.room, level),
      get zoneName() {
        return roomCtx()?.name ?? '';
      },
      get sourceMac() {
        return roomCtx()?.sourceMac ?? '';
      },
      replaceQueue: (items, startIndex = 0) => {
        queueController.setItems(items, startIndex);
        queue.shuffle = false;
        // Repeat stays, for the same reason it stays across a queue built here: it belongs to the
        // zone rather than to the list, and the client is never told it was cleared. See #371.
        return queueController.current();
      },
      applyPatch: (patch) => this.applyPatch(music.room, patch),
      getDefaultSpotifyAccountId: () => this.contentPort.getDefaultSpotifyAccountId(),
    });
    const spotifyAdapter = new SpotifyInputAdapter(inputAdapter, {
      startPlayback: (_zoneId, label, source, metadata) =>
        this.playbackCoordinator.playInputSource(music.room, label, source, metadata),
      updateMetadata: (_zoneId, metadata) => this.playbackCoordinator.updateInputMetadata(music.room, metadata),
      updateCover: (_zoneId, cover) => this.playbackCoordinator.updateInputCover(music.room, cover),
      updateVolume: (_zoneId, volume) => this.playbackCoordinator.updateInputVolume(music.room, volume),
      updateTiming: (_zoneId, elapsed, duration) =>
        this.playbackCoordinator.updateInputTiming(music.room, elapsed, duration),
      pausePlayback: () => this.playbackCoordinator.pauseInputSource(music.room),
      resumePlayback: () => this.playbackCoordinator.resumeInputSource(music.room),
      stopPlayback: () => this.playbackCoordinator.stopInputSource(music.room),
    }, room);
    const music: MusicContext = {
      key,
      room,
      queue,
      queueController,
      player,
      inputAdapter,
      spotifyAdapter,
      metadata: {},
      inputMode: null,
      activeInput: null,
      lastPositionUpdateAt: 0,
      lastPositionValue: 0,
      lastPlaybackErrorAt: 0,
      lastPlaybackErrorReason: undefined,
    };
    return music;
  }

  /**
   * Give a zone back the queue it had before the server stopped or the zone was reconfigured.
   *
   * The zone comes back stopped, showing the track it was on at the position it had reached, so
   * Play carries on from there — that is what Play does with a stopped zone that has a queue. A
   * zone somebody has already started something on by the time the file is read keeps what it has.
   */
  private async restoreQueue(ctx: ZoneContext): Promise<void> {
    const stored = await this.queuePersistence.load(ctx.id);
    if (!stored || this.zoneRepo.get(ctx.id) !== ctx || ctx.queue.items.length > 0 || ctx.state.mode === 'play') {
      return;
    }
    ctx.queueController.setItems(stored.items, stored.currentIndex);
    ctx.queue.shuffle = stored.shuffle;
    ctx.queue.repeat = stored.repeat;
    ctx.metadata.queueShuffled = stored.shuffled;
    const current = ctx.queueController.current();
    if (!current) {
      return;
    }
    const isRadio = this.audioHelpers.isRadioAudiopath(current.audiopath, current.audiotype);
    this.applyPatch(ctx.id, {
      ...buildQueueItemPlaybackPatch(ctx, current, ctx.queueController.currentIndex(), this.audioHelpers),
      time: isRadio ? 0 : stored.positionSec,
      plshuffle: stored.shuffle ? 1 : 0,
      plrepeat: stored.repeat,
      queueAuthority: ctx.queue.authority,
    });
    this.notifier.notifyQueueUpdated(ctx.id, ctx.queue.items.length);
    this.log.info('queue restored', {
      zoneId: ctx.id,
      items: stored.items.length,
      index: stored.currentIndex,
      positionSec: stored.positionSec,
    });
  }

  /**
   * A zone in a shared power group waits for the group's amp, so it takes the group's wake-up
   * delay — or its own, when that is longer. Before, a group had no wake-up delay at all (#402).
   */
  private applyWakeUpDelays(): void {
    for (const ctx of this.zoneRepo.list()) {
      const own = normalizePlaybackPreDelayMs(ctx.config.powerManager?.playbackPreDelayMs) ?? 0;
      const group = this.sharedPowerGroupManager.getZoneWakeUpMs(ctx.id);
      this.zoneAudioPrefs.setPlaybackPreDelayMs(ctx.id, Math.max(own, group) || null);
    }
  }

  /**
   * Whether every amp the zone plays through is already on, so it needs no wake-up silence.
   * A zone in a shared group plays through the group's amp, not through its own power state,
   * which without switching actions of its own only mirrors whether the zone itself is playing:
   * the second room to start on an amp that was already on used to wait for it anyway.
   */
  private isZoneAmpWarm(zoneId: number): boolean {
    const groupOn = this.sharedPowerGroupManager.isZoneGroupOn(zoneId);
    if (groupOn === null) {
      return this.powerManager.isSignalOn(zoneId);
    }
    if (!groupOn) {
      return false;
    }
    const config = this.zoneRepo.get(zoneId)?.config.powerManager ?? null;
    const hasOwnAmp = normalizePowerManagerConfig(config).actions.length > 0;
    return hasOwnAmp ? this.powerManager.isSignalOn(zoneId) : true;
  }

  private disposeAllOutputs(): void {
    this.outputRouter.disposeAllOutputs(this.zoneRepo);
  }

  private clearZoneContexts(): void {
    for (const ctx of this.zoneRepo.list()) {
      this.zoneAudioPrefs.setPlaybackPreDelayMs(ctx.id, null);
      this.zoneRepo.delete(ctx.id);
    }
  }

  private notifyOutputMetadata(
    zoneId: number,
    ctx: ZoneContext,
    patch: Partial<ZoneState>,
  ): void {
    this.outputRouter.notifyOutputMetadata(zoneId, ctx, patch);
  }

  private updateQueueFromOutput(zoneId: number, items: QueueItem[], currentIndex: number): void {
    this.queueController.updateQueueFromOutput(zoneId, items, currentIndex);
  }

  private async stopOutputs(
    outputs: ZoneOutput[],
    session: PlaybackSession | null | undefined,
  ): Promise<void> {
    await this.outputRouter.stopOutputs(outputs, session);
  }

}

/** The playback config with autoplay set; the key is dropped rather than stored as false. */
function applyAutoplayFlag(playback: ZoneConfig['playback'], enabled: boolean): ZoneConfig['playback'] {
  const { autoplay: _previous, ...rest } = playback ?? {};
  if (enabled) {
    return { ...rest, autoplay: true };
  }
  return Object.keys(rest).length > 0 ? rest : null;
}

/** The equalizer config with the loudness switch set; the key is dropped rather than stored as false. */
function applyLoudnessFlag(
  equalizer: ZoneConfig['equalizer'],
  enabled: boolean,
): ZoneConfig['equalizer'] {
  const { loudness: _previous, ...rest } = equalizer ?? {};
  if (enabled) {
    return { ...rest, loudness: true };
  }
  return Object.keys(rest).length > 0 ? rest : null;
}

/** The output a zone plays through: its active one, or its first. */
function activeOutputType(ctx: ZoneContext): string | undefined {
  return (ctx.outputs.find((output) => output.type === ctx.activeOutput) ?? ctx.outputs[0])?.type;
}
