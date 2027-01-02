import type { AirplayGroupCoordinator } from '@/application/outputs/airplayGroupController';
import type { AirplayRemotePort } from '@/adapters/outputs/airplay/airplayRemoteControl';
import type { OutputStreamEventsPort } from '@/ports/OutputStreamEventsPort';
import type { SnapcastCorePort } from '@/ports/SnapcastCorePort';
import type { SnapcastGroupCoordinator } from '@/application/outputs/snapcastGroupController';
import type { SendspinGroupCoordinator } from '@/application/outputs/sendspinGroupController';
import type { SonosGroupCoordinator } from '@/application/outputs/sonosGroupController';
import type { SqueezeliteGroupCoordinator } from '@/application/outputs/squeezeliteGroupController';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { EnginePort } from '@/ports/EnginePort';
import type { GroupTrackerPort } from '@/ports/GroupTrackerPort';
import type { PlaybackErrorOrigin } from '@/ports/types/playback';
import type { SendspinHookRegistryPort } from '@/adapters/outputs/sendspin/sendspinHookRegistry';
import type { SendspinClientConnector } from '@/adapters/outputs/sendspin/sendspinClientConnector';
import type { SpotifyServiceManagerProvider } from '@/adapters/content/providers/spotifyServiceManager';
import type { SpotifyDeviceRegistry } from '@/adapters/outputs/spotify/deviceRegistry';
import type { SqueezeliteCore } from '@/adapters/outputs/squeezelite/squeezeliteCore';
import type { QueueItem } from '@/ports/types/queueTypes';
import type { AudioManager } from '@/application/playback/audioManager';
import type { ZoneAudioPreferences } from '@/application/playback/ZoneAudioPreferences';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { GroupManager } from '@/application/groups/groupManager';
import type { AudioAnalysisService } from '@/application/audio/audioAnalysisService';
import type { BeolinkNetwork } from '@/adapters/outputs/beolink/beolinkNetwork';
import type { BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';

type OutputState = {
  status?: 'playing' | 'paused' | 'stopped';
  position?: number;
  duration?: number;
  uri?: string;
};

type OutputHandlers = {
  onQueueUpdate: (zoneId: number, items: QueueItem[], currentIndex: number) => void;
  onOutputError: (zoneId: number, reason?: string, origin?: PlaybackErrorOrigin) => void;
  onOutputState: (zoneId: number, state: OutputState) => void;
  /** A player says what delay it has, set on the player itself. True when the room keeps it. */
  onOutputDelay?: (zoneId: number, delayMs: number) => boolean;
};

type AudioManagerHandle = Pick<
  AudioManager,
  'getSession' | 'getOutputSettings' | 'startExternalPlayback' | 'keyOfRoom'
>;

type ZoneAudioPrefsHandle = Pick<ZoneAudioPreferences, 'getEffectiveOutputSettings'>;

type ZoneManagerHandle = Pick<ZoneManagerFacade, 'getZoneState' | 'handleCommand' | 'applyPatch' | 'yieldSpeaker'> & {
  // Outputs only drive shuffle/repeat/seek; the queue-edit ops are not exposed here.
  queue: Pick<
    ZoneManagerFacade['queue'],
    'setShuffle' | 'setPendingShuffle' | 'setRepeatMode' | 'seekInQueue'
  >;
};

type GroupManagerHandle = Pick<GroupManager, 'setGroupVolume' | 'getGroupVolume' | 'leave'>;

export type OutputPorts = {
  engine: EnginePort;
  audioAnalysis: AudioAnalysisService;
  audioManager: AudioManagerHandle;
  zoneAudioPrefs: ZoneAudioPrefsHandle;
  outputStreamEvents: OutputStreamEventsPort;
  airplayGroup: AirplayGroupCoordinator;
  /** Where AirPlay receivers report changes made on the receiver itself (#504). */
  airplayRemote: AirplayRemotePort;
  snapcastCore: SnapcastCorePort;
  snapcastGroup: SnapcastGroupCoordinator;
  sendspinGroup: SendspinGroupCoordinator;
  sendspinHooks: SendspinHookRegistryPort;
  sendspinConnector: SendspinClientConnector;
  sonosGroup: SonosGroupCoordinator;
  squeezeliteGroup: SqueezeliteGroupCoordinator;
  squeezeliteCore: SqueezeliteCore;
  zoneManager: ZoneManagerHandle;
  groupManager: GroupManagerHandle;
  groupTracker: GroupTrackerPort;
  outputHandlers: OutputHandlers;
  config: ConfigPort;
  spotifyManagerProvider: SpotifyServiceManagerProvider;
  spotifyDeviceRegistry: SpotifyDeviceRegistry;
  /** The BluOS controllers that follow a player, which the `bluos` output plays through. */
  bluOsPlaybacks: BluOsZonePlaybacks;
  /** This server on the BeoLink network, for the rooms that play on a B&O product. */
  beolink: Pick<BeolinkNetwork, 'open' | 'take' | 'takeChosen' | 'hasChosen' | 'pressed' | 'reach' | 'addressOf' | 'sessions' | 'queues' | 'showQueueOf'>;
};
