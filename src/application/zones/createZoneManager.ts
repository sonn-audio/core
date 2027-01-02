import type { AlbumLookup } from '@/shared/appleAlbumLookup';
import type { BeolinkProducts } from '@/application/zones/state/BeoLinkStateController';
import type { NotifierPort } from '@/ports/NotifierPort';
import type { InputsPort } from '@/ports/InputsPort';
import type { OutputsPort } from '@/ports/OutputsPort';
import type { ContentPort } from '@/ports/ContentPort';
import type { ConfigPort } from '@/ports/ConfigPort';
import { ZoneManager } from '@/application/zones/zoneManager';
import type { AudioManager } from '@/application/playback/audioManager';
import type { ZoneAudioPreferences } from '@/application/playback/ZoneAudioPreferences';
import type { RecentsManager } from '@/application/zones/recents/recentsManager';
import type { QueueFiles } from '@/application/zones/queue/queuePersistence';
import type { BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';

export type ZoneManagerFacade = Pick<
  ZoneManager,
  | 'initialize'
  | 'shutdown'
  | 'replaceAll'
  | 'replaceZones'
  | 'getState'
  | 'getAllZoneStates'
  | 'getZoneState'
  | 'getQueue'
  | 'getRawQueue'
  | 'getMetadata'
  | 'getTechnicalSnapshot'
  | 'getOutputCapabilities'
  | 'getOutputSyncStatus'
  | 'getOutputDeviceLink'
  | 'supportsNativeGrouping'
  | 'getGroupMembership'
  | 'speakerSourceOf'
  | 'getZoneVolumes'
  | 'keepVolumeOnNextStart'
  | 'getOutputHandlers'
  | 'applyPatch'
  | 'applySourceDuration'
  | 'setEqualizerBands'
  | 'getPlayContext'
  | 'getActiveAlertEvent'
  | 'getTransportCapabilities'
  | 'getLoudness'
  | 'setLoudness'
  | 'getAutoplay'
  | 'setAutoplay'
  | 'handleCommand'
  | 'setPower'
  | 'powerOffImmediately'
  | 'getPowerState'
  | 'inputs'
  | 'queue'
  | 'playContent'
  | 'setGroupLeaveHook'
  | 'setGroupJoinHook'
  | 'setGroupStepOutHooks'
  | 'handoff'
  | 'renameZone'
  | 'setOutputLatency'
  | 'startAlert'
  | 'getAlertStartDelaysMs'
  | 'prepareAlertStart'
  | 'stopAlert'
  | 'syncGroupMembersToLeader'
  | 'syncMusicToGroups'
  | 'musicCarrierOf'
  | 'roomsPlayingOnOwnOutputs'
  | 'showOwnQueueAfterGroup'
  | 'yieldSpeaker'
  | 'refreshContentProviders'
  | 'setNotifier'
  | 'removeZone'
  | 'stationOf'
>;

export type ZoneManagerDeps = {
  notifier: NotifierPort;
  inputs: InputsPort;
  outputs: OutputsPort;
  content: ContentPort;
  config: ConfigPort;
  recents: RecentsManager;
  audioManager: AudioManager;
  zoneAudioPrefs: ZoneAudioPreferences;
  /** Where zone queues are kept between runs. Leave out and they are not kept. */
  queueFiles?: QueueFiles;
  /** The BluOS controllers that follow a player, shared with the `bluos` output and the presets. */
  bluOsPlaybacks?: BluOsZonePlaybacks;
  beolinkProducts?: BeolinkProducts;
  /** Where the cover of a song on the radio is found. Leave out and stations keep their logo. */
  songLookup?: Pick<AlbumLookup, 'albumsWith'>;
};

export function createZoneManager(deps: ZoneManagerDeps): ZoneManagerFacade {
  return new ZoneManager(
    deps.notifier,
    deps.inputs,
    deps.outputs,
    deps.content,
    deps.config,
    deps.recents,
    deps.audioManager,
    deps.zoneAudioPrefs,
    deps.queueFiles ?? null,
    deps.bluOsPlaybacks ?? null,
    deps.beolinkProducts,
    deps.songLookup,
  );
}
