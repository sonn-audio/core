import { zoneSessionKey } from '../src/ports/types/SessionKey';
import 'tsconfig-paths/register';
import './offlineLookups';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, tests, type TestFn } from './testHarness';
import './sessionKey.test';
import './listeningLog.test';
import './forNow.test';
import './buildChannel.test';
import './installAndDataDirs.test';
import './coreUpdate.test';
import './componentUpdate.test';
import './coreLauncher.test';
import './hostLogLevel.test';
import './problemLog.test';
import './outputDeviceLink.test';
import './standingConditions.test';
import './hostSettings.test';
import './speakerMerge.test';
import './authSetup.test';
import './adminLogin.test';
import './playerSignIn.test';
import './hostMiniserver.test';
import './apiEventsRoomGone.test';
import './homeAssistant.test';
import './somaFmProvider.test';
import './startWithTimeout.test';
import './loxoneServiceFolders.test';
import './loxoneItemType.test';
import './loxoneScanStatus.test';
import './loxoneMediaFolder.test';
import './loxoneServiceFolderWhole.test';
import './serviceNativeIdentity.test';
import './trackIdentity.test';
import './appleMusicNewReleases.test';
import './appleMusicProvider.test';
import './appleMusicPurchase.test';
import './serviceNativeBoundary.test';
import './spotifyAccountRouting.test';
import './streamingServicesMigration.test';
import './engine/rollingBuffer.test';
import './engine/pcmFrameAligner.test';
import './engine/codecPolicy.test';
import './engine/firstChunkBarrier.test';
import './engine/outputPacer.test';
import './engine/subscriberFanout.test';
import './engine/pcmCrossfade.test';
import './engine/gaplessAppender.test';
import './engine/ffmpegArgs.test';
import './engine/ffmpegBinary.test';
import './engine/audioSessionRestart.test';
import './engine/audioSessionLateSubscriber.test';
import './engine/audioSessionExitDrain.test';
import './engine/pcmDsp.test';
import './engine/engineDspSession.test';
import './bitPerfectPlayback.test';
import './sendspinFormatReuse.test';
import './sendspinGroupFormat.test';
import './sendspinProtocol.test';
import './sendspinNoise.test';
import './sendspinRc2Wire.test';
import './sendspinPcmChunker.test';
import './flacFrameSplitter.test';
import './engine/pipeSourceAdapter.test';
import './playbackRefactorSeams.test';
import './playbackCoordinator.characterization.test';
import './playRequestProviderTraits.test';
import './alertClipDuration.test';
import './parseTrackAudiopath.test';
import './bootstrapWiring.test';
import './webdavPaths.test';
import './webdavAuth.test';
import './beoremoteMenu.test';
import './beoremoteApi.test';
import './sonnClientApi.test';
import './beoremoteKeys.test';
import './nodeVersionGuard.test';
import './localLibraryStore.rollup.test';
import './trackPosition.test';
import './folderCover.test';
import './rateLimit.test';
import './soundcloudTranscodings.test';
import './subsonicSource.test';
import './jellyfinSource.test';
import './groupVolumeBalance.test';
import './sourceRatePolicy.test';
import './tidalNativeFormat.test';
import './airplayAdvertisement.test';
import './airplaySessionEnd.test';
import './bareSpotifyId.test';
import './airplayLane.test';
import './airplayStopWhileOpening.test';
import './airplayPcmRing.test';
import './airplayRaopSession.test';
import './airplayGroupEnd.test';
import './mdnsAdvertisedAddresses.test';
import './lineInCommandQueue.test';
import './lineInActivationService.test';
import './lineInDeckService.test';
import './appleAlbumLookup.test';
import './radioSongCovers.test';
import './albumCover.test';
import './discMemory.test';
import './recordMemory.test';
import './editionCover.test';
import './recordSides.test';
import './platterSpeed.test';
import './recordSound.test';
import './coverRevision.test';
import './libraryUploadFiling.test';
import './adminApiJsonBody.test';
import './transportsDiscovery.test';
import './ytMusicAdminRoutes.test';
import './integrationAdminRoutes.test';
import './sendspinGroupController.test';
import './sonosGroupController.test';
import './appleMusicStreamHelpers.test';
import './amazonMusic.test';
import './widevineArtifacts.test';
import './amazonMusicCommunityPlaylists.test';
import './amazonMusicServiceSave.test';
import './tidalAuth.test';
import './oauthHelpers.test';
import './tidalPages.test';
import './tidalNavigation.test';
import './audioServersAndBearer.test';
import './outputFactory.airplay.test';
import './outputFactory.sendspin.test';
import './sendspinVisualizer.test';
import './sendspinClientConnector.test';
import './sendspinHookRegistry.test';
import './sendspinRc1Output.test';
import './sendspinCapacity.test';
import './sendspinSatelliteRebuild.test';
import './sendspinRebuildPlaying.test';
import './sendspinReportedId.test';
import './outputFactory.streamFormat.test';
import './airplayPcmStream.test';
import './airplayVolumeAssert.test';
import './airplayReceiverVolume.test';
import './airplayCover.test';
import './airplayByAddress.test';
import './airplayDiscovery.test';
import './airplayPauseFlush.test';
import './airplayStreamSession.test';
import './airplayHardwareAddress.test';
import './airplayInputPcm.test';
import './audioStreamHandlerIcy.test';
import './audioProxyIcyStream.test';
import './audioProxyLiveReconnect.test';
import './audioProxyResume.test';
import './audioProxyPlaylist.test';
import './queueAuthority.test';
import './queueMutations.test';
import './queuePersistence.test';
import './gaplessController.test';
import './autoplay.test';
import './playlistAnyService.test';
import './queueEditIntake.test';
import './ytmusicNative.mock.test';
import './spotifyAccountProvider.playlists.test';
import './spotifyAccountProvider.artist.test';
import './spotifyAccountProvider.followedArtists.test';
import './spotifyWebTokens.test';
import './soloistBackend.test';
import './soloistArchive.test';
import './soloistBuilds.test';
import './soloistBuildSwitch.test';
import './soloistKeyChange.test';
import './subscriberFanout.test';
import './soloistStores.test';
import './pulseSoundCard.test';
import './pulseSoundCardWire.test';
import './soloistTransport.test';
import './soloistConnectControls.test';
import './deezerRetryStream.test';
import './subsonicIds.test';
import './subsonicResponse.test';
import './subsonicStreamRange.test';
import './subsonicStreamLength.test';
import './seekableMp3.test';
import './localUsers.test';
import './subsonicAuth.test';
import './subsonicApi.test';
import './jellyfinApi.test';
import './subsonicWindow.test';
import './catalogPlace.test';
import './subsonicAdminApi.test';
import './outsideListeners.test';
import './inputSenders.test';
import './localLibraryStore.search.test';
import './localLibraryStore.delete.test';
import './localLibraryStore.sourceFormat.test';
import './localLibraryProvider.folders.test';
import './localLibraryProvider.mp4.test';
import './localLibraryResolveItem.test';
import './zonePlayerEndGuard.test';
import './zonePlayerPreDelayClock.test';
import './durationRegression.test';
import './sourceDurationLearned.test';
import './radioBrowserSearch.test';
import './runtimeShutdown.test';
import './sourceResolver.test';
import './beolinkStateController.test';
import './speakerFollowing.test';
import './speakerSourceSharing.test';
import './bluosStatus.test';
import './bluosReadClient.test';
import './bluosStatusMonitor.test';
import './bluosCommands.test';
import './bluosCommandClient.test';
import './beolinkOutput.test';
import './beolinkAppRooms.test';
import './beolinkInputService.test';
import './beolinkLineInService.test';
import './inputSignals.test';
import './mixedGroup.test';
import './sendspinCastDelay.test';
import './beolinkSharedSources.test';
import './pcmResampler.test';
import './bluosDiscovery.test';
import './bluosOwnership.test';
import './bluosStateController.test';
import './bluosPresets.test';
import './bluosAdmin.test';
import './sonosEndpointResolution.test';
import './sonosAmpMulti.test';
import './sonosDiscovery.test';
import './sonosTransportResilience.test';
import './sonosFirstAudio.test';
import './externalStateRouter.test';
import './storageMountOptions.test';
import './sonosExternalTakeover.test';
import './sonosSpeakerVolume.test';
import './sonosPosition.test';
import './sonosSpeakerGroup.test';
import './sonosExternalSeek.test';
import './sonosOwnStreamUrl.test';
import './sonosOwnStreamState.test';
import './snapcastStartRace.test';
import './spotifyAccountProvider.track.test';
import './spotifyAccountProvider.playback.test';
import './soloistTrackRunStart.test';
import './soloistTrackRunTakeover.test';
import './queueStepUnplayable.test';
import './airplayPacketClock.test';
import './loxoneConnectZoneSnapshot.test';
import './soloistRefusedTrack.test';
import './soloistOverlappingStarts.test';
import './soloistLineUp.test';
import './soloistTakeOver.test';
import './soloistOutsidePlayback.test';
import './outsideTracks.test';
import './mediaServerSearch.test';
import './soloistProcessHost.test';
import './radioParadiseBlockTicker.test';
import './radioParadiseChannels.test';
import './radioParadiseSkipLast.test';
import './urlForLog.test';
import './sendspinStartWhileStarting.test';
import './localLibraryCoverReadOnly.test';
import './queueHeldAfterTakeover.test';
import './equalizerRestartScheduler.test';
import './zoneHeartbeatService.test';
import './inputSourceConfigurator.test';
import './bluetoothInput.test';
import './stateControllerPolicies.test';
import './zoneStateStore.test';
import './isRadioAudiopath.test';
import './inferAudiotype.test';
import './playlistTrackParentContext.test';
import './audioManager.playbackPreDelay.test';
import './audioManager.pauseResumeSession.test';
import './sendspinLineInService.test';
import './audioMeter.test';
import './zoneArtworkColors.test';
import './analysisFeed.test';
import './powerManager.test';
import './sharedPowerGroupManager.test';
import './configClear.test';
import './configImport.test';
import './serverName.test';
import './mdnsService.test';
import './sonnClientClaim.test';
import './configHandlers.volume.test';
import './contentManagerConfigIdentity.test';
import './configHandlers.system.test';
import './equalizer.test';
import './zoneHandlers.serviceplay.test';
import './alertHandlers.playeventfile.test';
import './alertHandlers.zoneRoutes.test';
import './alertStartAlignment.test';
import './alertsCoordinator.test';
import './alertStreamTail.test';
import './streamSpansTracks.test';
import './playbackErrorOrigin.test';
import './alertsManager.volume.test';
import './ttsProviders.test';
import './loxberryTtsProvider.test';
import './zoneHandlers.roomfavs.test';
import './fadeBuzzerWake.test';
import './favoritesManager.compat.test';
import './favoritesPrimeZones.test';
import './recentsManager.compat.test';
import './contentMetadataHarvestCache.test';
import './contentProviderDispatch.test';
import './queueBuilderArtistFlatten.test';
import './nowPlayingMetadata.test';
import './publicApi.test';
import './collection.test';
import './discover.test';
import './dlnaRendererReflection.test';
import './dlnaRendererCast.test';
import './googleCastReconnect.test';
import './googleCastSupersededLoad.test';
import './dlnaLineInService.test';
import './zoneMute.test';
import './zoneVolumeResume.test';
import './variableStartVolume.test';
import './sonnCoreDiscovery.test';
import './itemAbout.test';
import './browseContainerIdentity.test';
import './outputDelay.test';
import './outputStreamFormat.test';
import './musicAssistantAnnouncement.test';
import './musicAssistantBridges.test';
import './musicAssistantStreamClear.test';
import './musicAssistantPodcasts.test';
import './dlnaPlaybackReadiness.test';
import './dlnaVolumeEcho.test';
import './waveform.test';
import './serverHealth.test';
import './mqttTopics.test';
import './contentItemKind.test';
import './folderPage.test';
import './providerCapabilities.test';
import './loxoneProjectionBoundary.test';
import './loxoneServiceEntries.test';
import './loxoneClientSchemas.test';
import './loxoneClientEvents.test';
import './loxoneHeartbeat.test';
import './miniserverAlertEvents.test';
import './loxoneCoverProxy.test';
import './radioParadiseRecentCover.test';
import './loxoneDiscovery.test';
import './loxoneSettings.test';
import './loxoneSecureForget.test';
import './loxoneClientCommands.test';
import './loudness.test';
import './loxoneClientLists.test';
import './customRadioCover.test';
import './adminCustomRadio.test';
import './loxoneDefaultAccount.test';
import './loxonePlayContext.test';
import './loxoneDialogs.test';
import './loxoneTransport.test';
import './queueRowPick.test';
import './loxoneFavoriteOpen.test';
import './browseRef.test';
import './libraryProjectionSource.test';
import './streamFormat.test';
import './playbackSourceMapping.test';
import './audioAnalysisService.test';
import './audioMeter.metering.test';
import './sendspinBrowserLead.test';
import './sendspinBrowserZoneLife.test';
import './browserZoneNaming.test';
import './mqttCommands.test';
import './squeezeliteReconnect.test';
import './squeezeliteMixedGroup.test';
import './squeezeliteMemberPause.test';
import './squeezelitePlaybackStart.test';
import './squeezeliteAlertSync.test';
import './squeezeliteMaxRate.test';
import './loxoneZoneProjection.test';
import './loxoneConnectGroupSnapshot.test';
import './loxoneFixedGroups.test';
import './groupQuickChanges.test';
import './groupIdentity.test';
import './loxoneSetConfig.test';
import './adminZonesUpdateLoxone.test';
import './loxonePlayerCfg.test';
import './bluosOwnStreamState.test';
import './adminZoneStates.test';
import './adminInfo.test';
import './bundleCompat.test';
import './updateCheck.test';
import './coverArtTuneIn.test';
import './tuneinPresets.test';
import './tuneinProvider.test';
import './tuneinStreams.test';
import './mountDiagnostics.test';
import './groupingCoordinator.test';
import type { ZoneConfig } from '../src/domain/config/types';
import { applyZonePatch } from '../src/domain/zones/reducer';
import type { ZoneState } from '../src/domain/zones/zoneState';
import type { QueueItem } from '../src/ports/types/queueTypes';
import type { PlaybackSession } from '../src/ports/types/playback';
import { StorageAdapter } from '../src/adapters/storage/StorageAdapter';
import type { AirplayGroupCoordinator } from '../src/application/outputs/airplayGroupController';
import { makeOutputPortsFake, noopAirplayGroupController } from './fakes/outputPorts';
import type { ContentPort } from '../src/ports/ContentPort';
import type { NotifierPort } from '../src/ports/NotifierPort';
import { makeNotifierFake } from './fakes/notifierPort';
import { makePlaybackServiceFake } from './fakes/playbackService';
import { PlaybackService } from '../src/application/playback/PlaybackService';
import type { EnginePort, EngineSessionStats } from '../src/ports/EnginePort';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import { createRecentsManager } from '../src/application/zones/recents/recentsManager';
import type { GroupManager } from '../src/application/groups/groupManager';
import { buildBridgeRegistry } from '../src/domain/zones/bridgeIdentity';
import { BluOsZonePlaybacks, type BluOsZonePlayback } from '../src/shared/bluos/bluosOwnStream';

/** The zone harness's BluOS register, as bootstrap's. */
const HARNESS_BLUOS_PLAYBACKS = new BluOsZonePlaybacks();

type ZoneHarness = {
  tempDir: string;
  zoneManager: ZoneManagerFacade;
  updateQueueFromOutput: (zoneId: number, items: QueueItem[], currentIndex: number) => void;
  setNotifier: (notifier: NotifierPort) => void;
  noopNotifier: NotifierPort;
  airplayGroupController: AirplayGroupCoordinator;
  noopAirplayGroupController: AirplayGroupCoordinator;
  groupManager: GroupManager;
  groupTracker: typeof import('../src/application/groups/groupTracker');
  audioManager: import('../src/application/playback/audioManager').AudioManager;
  cleanup: () => Promise<void>;
};

const noopContentPort: ContentPort = {
  resolveStationStream: async () => null,
  getDefaultSpotifyAccountId: () => null,
  listBrowsableServices: () => [],
  globalSearch: async () => ({ result: {}, user: 'nouser', providerId: 'unknown' }),
  getBridgeRegistry: () => buildBridgeRegistry([]),
  resolveFolder: async () => null,
  resolveMetadata: async () => null,
  resolvePlaybackSource: async () => ({ playbackSource: null, provider: 'library' }),
  configureProviders: () => {},
  providerForAudiopath: () => null,
  getMediaFolder: async () => null,
  getServiceTrack: async () => null,
  getServiceFolder: async () => null,
  buildQueueForUri: async () => [],
};

let zoneHarnessPromise: Promise<ZoneHarness> | null = null;
const noopNotifier = makeNotifierFake();

function purgeModule(modulePath: string): void {
  const resolved = require.resolve(modulePath, { paths: [__dirname] });
  delete require.cache[resolved];
}

function freshRequire<T>(modulePath: string): T {
  purgeModule(modulePath);
  return require(modulePath) as T;
}

async function createZoneHarness(): Promise<ZoneHarness> {
  const originalCwd = process.cwd();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-core-tests-'));
  process.chdir(tempDir);
  try {
    purgeModule('../src/application/config/configRepository');
    purgeModule('../src/application/playback/audioManager');
    purgeModule('../src/application/zones/zoneManager');
    purgeModule('../src/application/zones/createZoneManager');
    purgeModule('../src/application/groups/groupManager');
    purgeModule('../src/application/groups/groupTracker');
    // Reads the tracker directly: a copy loaded before this purge kept the old tracker.
    purgeModule('../src/application/zones/GroupingCoordinator');
    purgeModule('../src/adapters/inputs/InputsAdapter');
    purgeModule('../src/adapters/inputs/spotify/spotifyInputService');
    purgeModule('../src/adapters/inputs/musicassistant/musicAssistantStreamService');
    purgeModule('../src/adapters/inputs/linein/lineInMetadataService');
    purgeModule('../src/adapters/inputs/linein/sendspinLineInService');
    purgeModule('../src/adapters/loxone/services/loxoneConfigService');
    purgeModule('../src/adapters/outputs/OutputsAdapter');

    const configRepositoryModule = require('../src/application/config/configRepository') as typeof import('../src/application/config/configRepository');
    const configAdapterModule = require('../src/adapters/config/ConfigAdapter') as typeof import('../src/adapters/config/ConfigAdapter');
    const storage = new StorageAdapter();
    const configRepository = new configRepositoryModule.ConfigRepository(storage);
    const configPort = new configAdapterModule.ConfigAdapter(configRepository);
    await configPort.load();
    const spotifyManagerModule = require('../src/adapters/content/providers/spotifyServiceManager') as typeof import('../src/adapters/content/providers/spotifyServiceManager');
    const spotifyManagerProvider = new spotifyManagerModule.SpotifyServiceManagerProvider(configPort);
    const spotifyDeviceRegistryModule = require('../src/adapters/outputs/spotify/deviceRegistry') as typeof import('../src/adapters/outputs/spotify/deviceRegistry');
    const spotifyDeviceRegistry = new spotifyDeviceRegistryModule.SpotifyDeviceRegistry();

    let zoneManagerRef: ZoneManagerFacade | null = null;
    const requireZoneManager = (): ZoneManagerFacade => {
      if (!zoneManagerRef) {
        throw new Error('zone manager not configured');
      }
      return zoneManagerRef;
    };
    let outputHandlers: ReturnType<ZoneManagerFacade['getOutputHandlers']> | null = null;
    const requireOutputHandlers = (): ReturnType<ZoneManagerFacade['getOutputHandlers']> => {
      if (!outputHandlers) {
        throw new Error('output handlers not configured');
      }
      return outputHandlers;
    };
    const outputHandlersProxy: ReturnType<ZoneManagerFacade['getOutputHandlers']> = {
      onQueueUpdate: (zoneId, items, currentIndex) => {
        requireOutputHandlers().onQueueUpdate(zoneId, items, currentIndex);
      },
      onOutputError: (zoneId, reason) => {
        requireOutputHandlers().onOutputError(zoneId, reason);
      },
      onOutputState: (zoneId, state) => {
        requireOutputHandlers().onOutputState(zoneId, state);
      },
    };
    const outputNotifier = {
      notifyOutputError: outputHandlersProxy.onOutputError,
      notifyOutputState: outputHandlersProxy.onOutputState,
      notifySourceDuration: (zoneId: number, durationSec: number) =>
        requireZoneManager().applySourceDuration(zoneId, durationSec),
    };
    const { AudioManager } = require('../src/application/playback/audioManager') as typeof import('../src/application/playback/audioManager');
    const { ZoneAudioPreferences } = require('../src/application/playback/ZoneAudioPreferences') as typeof import('../src/application/playback/ZoneAudioPreferences');
    const zoneAudioPrefs = new ZoneAudioPreferences();
    const audioManager = new AudioManager(makePlaybackServiceFake(), outputNotifier, zoneAudioPrefs);

    const lineInRegistryModule = require('../src/adapters/inputs/linein/lineInIngestRegistry') as typeof import('../src/adapters/inputs/linein/lineInIngestRegistry');
    const lineInRegistry = new lineInRegistryModule.LineInIngestRegistry();

    const musicAssistantStreamServiceModule = require('../src/adapters/inputs/musicassistant/musicAssistantStreamService') as typeof import('../src/adapters/inputs/musicassistant/musicAssistantStreamService');
    const musicAssistantStreamService = new musicAssistantStreamServiceModule.MusicAssistantStreamService(
      outputHandlersProxy,
      configPort,
    );
    const musicAssistantInputServiceModule = require('../src/adapters/inputs/musicassistant/musicAssistantInputService') as typeof import('../src/adapters/inputs/musicassistant/musicAssistantInputService');
    const musicAssistantInputService = new musicAssistantInputServiceModule.MusicAssistantInputService(musicAssistantStreamService);

    const spotifyInputServiceModule = require('../src/adapters/inputs/spotify/spotifyInputService') as typeof import('../src/adapters/inputs/spotify/spotifyInputService');
    const airplayInputServiceModule = require('../src/adapters/inputs/airplay/airplayInputService') as typeof import('../src/adapters/inputs/airplay/airplayInputService');
    let airplayInputService: import('../src/adapters/inputs/airplay/airplayInputService').AirplayInputService | null = null;
    const noopPlayerRegistry = { getPlayer: () => null };
    const spotifyInputService = new spotifyInputServiceModule.SpotifyInputService(configPort);
    // No responder in tests: nothing here starts a receiver, so publishing is a no-op.
    const noopMdns = {
      publish: () => ({ stop: () => {} }),
      browse: () => ({ stop: () => {} }),
      shutdown: () => {},
    };
    airplayInputService = new airplayInputServiceModule.AirplayInputService(
      (zoneId, reason) => {
        spotifyInputService.stopActiveSession(zoneId, reason);
      },
      noopPlayerRegistry,
      noopMdns,
    );
    if (!airplayInputService) {
      throw new Error('airplay input service not initialized');
    }

    const lineInMetadataServiceModule = require('../src/adapters/inputs/linein/lineInMetadataService') as typeof import('../src/adapters/inputs/linein/lineInMetadataService');
    const lineInMetadataService = new lineInMetadataServiceModule.LineInMetadataService(lineInRegistry);

    const sendspinHookRegistryModule = require('../src/adapters/outputs/sendspin/sendspinHookRegistry') as typeof import('../src/adapters/outputs/sendspin/sendspinHookRegistry');
    const sendspinHookRegistry = new sendspinHookRegistryModule.SendspinHookRegistry();

    const sendspinLineInServiceModule = require('../src/adapters/inputs/linein/sendspinLineInService') as typeof import('../src/adapters/inputs/linein/sendspinLineInService');
    const sendspinLineInService = new sendspinLineInServiceModule.SendspinLineInService(
      lineInRegistry,
      sendspinHookRegistry,
      configPort,
    );

    const { createZoneManager } = require('../src/application/zones/createZoneManager') as typeof import('../src/application/zones/createZoneManager');
    const { createInputsAdapter } = require('../src/adapters/inputs/InputsAdapter') as typeof import('../src/adapters/inputs/InputsAdapter');
    const { createOutputsAdapter } = require('../src/adapters/outputs/OutputsAdapter') as typeof import('../src/adapters/outputs/OutputsAdapter');
    const groupManagerModule = require('../src/application/groups/groupManager') as typeof import('../src/application/groups/groupManager');
    const inputsAdapter = createInputsAdapter({
      airplay: airplayInputService,
      spotify: spotifyInputService,
      musicAssistant: musicAssistantInputService,
      sendspinLineIn: sendspinLineInService,
      // DLNA became a first-class input after this harness was written. It is a
      // required dep, but the harness loads the adapter through `require`, so the
      // omission type-checked and only surfaced as `undefined.configure` at run
      // time. These zone tests never exercise DLNA, so a no-op is the right stub.
      dlna: {
        configure: () => {},
        syncZones: () => {},
        shutdown: () => {},
      },
      // Same story as DLNA: a zone can have a Bluetooth radio in the room, but none of these tests
      // put a phone in it.
      beolink: { configure: () => undefined, syncZones: () => undefined, control: () => undefined, leave: () => undefined } as any,
      bluetooth: {
        configure: () => {},
        syncZones: () => {},
        shutdown: () => {},
      },
    } as unknown as Parameters<typeof createInputsAdapter>[0]);
    const airplayGroupController: AirplayGroupCoordinator = {
      ...noopAirplayGroupController,
    };
    const outputPorts = makeOutputPortsFake(configPort, {
      spotifyManagerProvider,
      spotifyDeviceRegistry,
    });
    outputPorts.airplayGroup = airplayGroupController;
    const outputsAdapter = createOutputsAdapter(outputPorts);
    const recentsManager = createRecentsManager({ notifier: noopNotifier, contentPort: noopContentPort });
    const zoneManager = createZoneManager({
      notifier: noopNotifier,
      inputs: inputsAdapter,
      outputs: outputsAdapter,
      content: noopContentPort,
      config: configPort,
      recents: recentsManager,
      audioManager,
      zoneAudioPrefs,
      bluOsPlaybacks: HARNESS_BLUOS_PLAYBACKS,
    });
    lineInMetadataService.initOnce({ zoneManager, configPort });
    const groupManager = groupManagerModule.createGroupManager({
      notifier: noopNotifier,
      configPort,
      airplayGroup: airplayGroupController,
    });
    const groupTracker = require('../src/application/groups/groupTracker') as typeof import('../src/application/groups/groupTracker');
    groupManager.initOnce({ zoneManager });
    zoneManager.setGroupLeaveHook((zoneId) => groupManager.removeMember(zoneId));
    zoneManager.setGroupStepOutHooks({
      stepOut: (zoneId) => groupManager.stepOut(zoneId),
      bringBack: (zoneId, chosen) => groupManager.bringBack(zoneId, chosen),
      isAway: (zoneId) => groupManager.isAway(zoneId),
    });
    zoneManagerRef = zoneManager;
    outputHandlers = zoneManager.getOutputHandlers();
    const updateQueueFromOutput = outputHandlers.onQueueUpdate;

    return {
      tempDir,
      zoneManager,
      updateQueueFromOutput,
      setNotifier: (notifier: NotifierPort) => {
        zoneManager.setNotifier(notifier);
        groupManager.setNotifier(notifier);
      },
      noopNotifier,
      airplayGroupController,
      noopAirplayGroupController,
      groupManager,
      groupTracker,
      audioManager,
      cleanup: async () => {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      },
    };
  } finally {
    process.chdir(originalCwd);
  }
}

async function getZoneHarness(): Promise<ZoneHarness> {
  if (!zoneHarnessPromise) {
    zoneHarnessPromise = createZoneHarness();
  }
  return zoneHarnessPromise;
}

function createZoneConfig(id: number, name: string): ZoneConfig {
  return {
    id,
    name,
    sourceMac: `00:11:22:33:44:${String(id).padStart(2, '0')}`,
    transports: [],
    volumes: {
      default: 30,
      alarm: 50,
      fire: 50,
      bell: 50,
      buzzer: 50,
      tts: 50,
      volstep: 2,
      fading: 0,
      maxVolume: 100,
    },
    inputs: {
      airplay: { enabled: false },
      spotify: { enabled: false },
      musicassistant: { enabled: false },
      lineIn: { enabled: false },
    },
  };
}

let queueItemCounter = 0;
function makeQueueItem(overrides: Partial<QueueItem>): QueueItem {
  queueItemCounter += 1;
  return {
    album: '',
    artist: '',
    audiopath: '',
    audiotype: 0,
    coverurl: '',
    duration: 0,
    qindex: 0,
    station: '',
    title: '',
    unique_id: `queue-${queueItemCounter}`,
    user: 'nouser',
    ...overrides,
  };
}

async function withTempCwd<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-core-tests-'));
  process.chdir(tempDir);
  try {
    return await fn(tempDir);
  } finally {
    process.chdir(originalCwd);
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}


class FakeProcess extends EventEmitter {
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly stdin = new PassThrough();
  public killed = false;
  public readonly signals: string[] = [];

  constructor(private readonly exitOnKill: boolean) {
    super();
  }

  public kill(signal: string): boolean {
    this.signals.push(signal);
    if (signal === 'SIGKILL') {
      this.killed = true;
    }
    if (this.exitOnKill && signal === 'SIGTERM') {
      this.emit('exit', 0, null);
    }
    return true;
  }

  public override removeAllListeners(): this {
    super.removeAllListeners();
    return this;
  }
}

const childProcess = require('node:child_process') as typeof import('node:child_process');
const originalSpawn = childProcess.spawn;
let spawnImpl: (...args: any[]) => FakeProcess = () => new FakeProcess(true);

// Only mock ffmpeg spawns. Other subprocesses (e.g. yt-dlp) should run normally.
childProcess.spawn = ((command: any, ...rest: any[]) => {
  const cmd = typeof command === 'string' ? command : '';
  const base = cmd ? path.basename(cmd).toLowerCase() : '';
  if (base.startsWith('ffmpeg')) {
    return spawnImpl(command, ...rest) as any;
  }
  return (originalSpawn as any)(command, ...rest);
}) as any;

const { AudioSession } = require('../src/engine/audioSession') as typeof import('../src/engine/audioSession');
const { audioOutputSettings } = require('../src/engine/audioFormat') as typeof import('../src/engine/audioFormat');

test('audio session stats report zero subscribers', () => {
  const session = new AudioSession(
    zoneSessionKey(1),
    { kind: 'file', path: '/tmp/fake.wav' },
    'mp3',
    () => undefined,
    audioOutputSettings,
  );
  const stats = session.getStats();
  assert.equal(stats.subscribers, 0);
});

test('pipe source listeners are detached after stop', () => {
  const source = new PassThrough();
  const baseDataListeners = source.listenerCount('data');
  const baseErrorListeners = source.listenerCount('error');
  spawnImpl = () => new FakeProcess(true);
  const session = new AudioSession(
    zoneSessionKey(1),
    { kind: 'pipe', path: '/tmp/fake.pcm', stream: source, format: 's24le' },
    'pcm',
    () => undefined,
    audioOutputSettings,
  );
  session.start();
  assert.ok(source.listenerCount('data') > baseDataListeners);
  assert.ok(source.listenerCount('error') > baseErrorListeners);
  session.stop();
  assert.equal(source.listenerCount('data'), baseDataListeners);
  assert.equal(source.listenerCount('error'), baseErrorListeners);
});

test('ffmpeg stop issues SIGKILL after timeout', async () => {
  const source = new PassThrough();
  let proc: FakeProcess | null = null;
  spawnImpl = () => {
    proc = new FakeProcess(false);
    return proc;
  };
  const session = new AudioSession(
    zoneSessionKey(1),
    { kind: 'pipe', path: '/tmp/fake.pcm', stream: source, format: 's24le' },
    'pcm',
    () => undefined,
    audioOutputSettings,
  );
  session.start();
  session.stop();
  await new Promise((resolve) => setTimeout(resolve, 2200));
  if (!proc) {
    throw new Error('ffmpeg process not captured');
  }
  const captured = proc as unknown as { signals: string[] };
  assert.deepEqual(captured.signals, ['SIGTERM', 'SIGKILL']);
});

test('audio manager active local session detection ignores stale no-subscriber sessions', () => {
  let hasEngineSession = true;
  const stats: EngineSessionStats[] = [
    {
      startedAt: 0,
      profile: 'mp3',
      sampleRate: 44100,
      channels: 2,
      pcmBitDepth: 16,
      bitPerfect: false,
      dspApplied: false,
      bps: null,
      bufferedBytes: 0,
      totalBytes: 0,
      lastUpdated: null,
      subscribers: 0,
      restarts: 0,
      lastError: null,
      lastErrorAt: null,
      lastStderr: null,
      lastStderrAt: null,
      lastExitCode: null,
      lastExitSignal: null,
      lastExitAt: null,
      subscriberDrops: 0,
      lastSubscriberDropAt: null,
    },
  ];
  const engine: EnginePort = {
    start: () => {},
    startWithHandoff: () => {},
    stop: () => {},
    createStream: () => null,
    createLocalSession: () => ({
      start: () => {},
      stop: () => {},
      createSubscriber: () => null,
    }),
    waitForFirstChunk: async () => false,
    hasSession: () => hasEngineSession,
    getSessionStats: () => stats,
    setSessionTerminationHandler: () => {},
    restartZoneForEqualizer: () => false,
    inlineCrossfade: async () => false,
  };
  const { AudioManager } = require('../src/application/playback/audioManager') as typeof import('../src/application/playback/audioManager');
  const { ZoneAudioPreferences } = require('../src/application/playback/ZoneAudioPreferences') as typeof import('../src/application/playback/ZoneAudioPreferences');
  const manager = new AudioManager(new PlaybackService(engine), {
    notifyOutputError: () => {},
    notifyOutputState: () => {},
    notifySourceDuration: () => {},
  }, new ZoneAudioPreferences());

  manager.startPlayback(zoneSessionKey(1), 'https://example.com/test.mp3', {
    title: 'Track',
    artist: 'Artist',
    album: 'Album',
  });
  const session = manager.getSession(zoneSessionKey(1));
  assert.ok(session);
  if (!session) {
    return;
  }

  session.playbackStartedAt = Date.now() - 10_000;
  session.startedAt = Date.now() - 10_000;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), false);

  stats[0]!.subscribers = 1;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), true);

  stats[0]!.subscribers = 0;
  session.playbackStartedAt = Date.now() - 1000;
  session.startedAt = Date.now() - 1000;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), true);

  // A speaker reconnecting, long after the start: the session stays its own for a moment (#486).
  session.playbackStartedAt = Date.now() - 60_000;
  session.startedAt = Date.now() - 60_000;
  stats[0]!.lastEmptiedAt = Date.now() - 100;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), true);

  // Nobody came back: stale after all.
  stats[0]!.lastEmptiedAt = Date.now() - 10_000;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), false);

  hasEngineSession = false;
  assert.equal(manager.hasActiveLocalSession(zoneSessionKey(1)), false);
});

test('spotify pipe track change after pause restarts engine instead of continuing same source', () => {
  const pipe = new PassThrough();
  let hasSession = false;
  let startCalls = 0;
  const stopCalls: Array<{ zoneId: number; reason?: string }> = [];
  const engine: EnginePort = {
    start: () => {
      hasSession = true;
      startCalls += 1;
    },
    startWithHandoff: () => {},
    stop: (zoneId, reason) => {
      hasSession = false;
      stopCalls.push({ zoneId, reason });
    },
    createStream: () => null,
    createLocalSession: () => ({
      start: () => {},
      stop: () => {},
      createSubscriber: () => null,
    }),
    waitForFirstChunk: async () => true,
    hasSession: () => hasSession,
    getSessionStats: () => [],
    setSessionTerminationHandler: () => {},
    restartZoneForEqualizer: () => false,
    inlineCrossfade: async () => false,
  };
  const { AudioManager } = require('../src/application/playback/audioManager') as typeof import('../src/application/playback/audioManager');
  const { ZoneAudioPreferences } = require('../src/application/playback/ZoneAudioPreferences') as typeof import('../src/application/playback/ZoneAudioPreferences');
  const manager = new AudioManager(new PlaybackService(engine), {
    notifyOutputError: () => {},
    notifyOutputState: () => {},
    notifySourceDuration: () => {},
  }, new ZoneAudioPreferences());

  const playbackSource = {
    kind: 'pipe' as const,
    path: 'spotify-pipe',
    format: 's16le' as const,
    sampleRate: 44100,
    channels: 2 as const,
    stream: pipe,
  };

  manager.startExternalPlayback(zoneSessionKey(1), 'spotify', playbackSource, {
    title: 'Old Track',
    artist: 'Artist',
    album: 'Album',
  });
  manager.pausePlayback(zoneSessionKey(1));
  manager.startExternalPlayback(zoneSessionKey(1), 'spotify', playbackSource, {
    title: 'New Track',
    artist: 'Artist',
    album: 'Album',
  });

  assert.equal(startCalls, 2);
  assert.equal(stopCalls.length, 2);
  assert.equal(stopCalls[0]?.reason, 'switch');
  assert.equal(stopCalls[1]?.reason, 'switch');
});

test('spotify explicit serviceplay restarts same pipe when request uri changed before start', () => {
  const pipe = new PassThrough();
  let hasSession = false;
  let startCalls = 0;
  const stopCalls: Array<{ zoneId: number; reason?: string }> = [];
  const engine: EnginePort = {
    start: () => {
      hasSession = true;
      startCalls += 1;
    },
    startWithHandoff: () => {},
    stop: (zoneId, reason) => {
      hasSession = false;
      stopCalls.push({ zoneId, reason });
    },
    createStream: () => null,
    createLocalSession: () => ({
      start: () => {},
      stop: () => {},
      createSubscriber: () => null,
    }),
    waitForFirstChunk: async () => true,
    hasSession: () => hasSession,
    getSessionStats: () => [],
    setSessionTerminationHandler: () => {},
    restartZoneForEqualizer: () => false,
    inlineCrossfade: async () => false,
  };
  const { AudioManager } = require('../src/application/playback/audioManager') as typeof import('../src/application/playback/audioManager');
  const { ZoneAudioPreferences } = require('../src/application/playback/ZoneAudioPreferences') as typeof import('../src/application/playback/ZoneAudioPreferences');
  const manager = new AudioManager(new PlaybackService(engine), {
    notifyOutputError: () => {},
    notifyOutputState: () => {},
    notifySourceDuration: () => {},
  }, new ZoneAudioPreferences());

  const playbackSource = {
    kind: 'pipe' as const,
    path: 'spotify-pipe',
    format: 's16le' as const,
    sampleRate: 44100,
    channels: 2 as const,
    stream: pipe,
  };

  manager.markPlayRequest(zoneSessionKey(1), { type: 'serviceplay', uri: 'spotify:track:old' });
  manager.startExternalPlayback(zoneSessionKey(1), 'spotify', playbackSource, {
    title: 'Old Track',
    artist: 'Artist',
    album: 'Album',
    audiopath: 'spotify:track:old',
  });

  manager.updateSessionMetadata(zoneSessionKey(1), {
    title: 'New Track',
    artist: 'Artist',
    album: 'Album',
    audiopath: 'spotify:track:new',
  });

  manager.markPlayRequest(zoneSessionKey(1), { type: 'serviceplay', uri: 'spotify:track:new' });
  manager.startExternalPlayback(zoneSessionKey(1), 'spotify', playbackSource, {
    title: 'New Track',
    artist: 'Artist',
    album: 'Album',
    audiopath: 'spotify:track:new',
  });

  assert.equal(startCalls, 2);
  assert.equal(stopCalls.length, 2);
  assert.equal(stopCalls[0]?.reason, 'switch');
  assert.equal(stopCalls[1]?.reason, 'switch');
});

test('applyZonePatch merges fields', () => {
  const state: ZoneState = {
    album: 'Old Album',
    artist: 'Old Artist',
    audiopath: 'spotify:track:old',
    audiotype: 0,
    clientState: 'on',
    muted: false,
    coverurl: '',
    duration: 120,
    eq: [0,0,0,0,0,0,0,0,0,0],
    mode: 'play',
    name: 'Living',
    id: 1,
    plrepeat: 0,
    plshuffle: 0,
    power: 'on',
    qindex: 0,
    queueAuthority: 'local',
    sourceName: 'src',
    station: '',
    time: 0,
    title: 'Old Title',
    type: 3,
    volume: 20,
  };
  const next = applyZonePatch(state, { title: 'New Title', volume: 30 });
  assert.equal(next.title, 'New Title');
  assert.equal(next.volume, 30);
  assert.equal(next.artist, 'Old Artist');
});

test('applyZonePatch does not mutate inputs', () => {
  const state: ZoneState = {
    album: '',
    artist: '',
    audiopath: '',
    audiotype: 0,
    clientState: 'on',
    muted: false,
    coverurl: '',
    duration: 0,
    eq: [0,0,0,0,0,0,0,0,0,0],
    mode: 'stop',
    name: 'Zone',
    id: 2,
    plrepeat: 0,
    plshuffle: 0,
    power: 'on',
    qindex: 0,
    queueAuthority: 'local',
    sourceName: 'src',
    station: '',
    time: 0,
    title: '',
    type: 3,
    volume: 10,
  };
  const patch = { title: 'Now Playing' };
  const next = applyZonePatch(state, patch);
  assert.equal(state.title, '');
  assert.equal(patch.title, 'Now Playing');
  assert.notEqual(next, state);
});

test('zone queue transitions update state and notify', async () => {
  const harness = await getZoneHarness();
  const {
    zoneManager,
    updateQueueFromOutput,
    setNotifier,
    noopNotifier,
  } = harness;

  const notifications: {
    queue: Array<{ zoneId: number; size: number }>;
    states: Array<{ zoneId: number; audiopath?: string; qindex?: number }>;
  } = { queue: [], states: [] };

  const notifier: NotifierPort = {
    ...noopNotifier,
    notifyQueueUpdated: (zoneId, queueSize) => notifications.queue.push({ zoneId, size: queueSize }),
    notifyZoneStateChanged: (state) =>
      notifications.states.push({ zoneId: state.id, audiopath: state.audiopath, qindex: state.qindex }),
  };
  setNotifier(notifier);

  await zoneManager.replaceAll([createZoneConfig(1, 'Living')], {
    spotify: {},
  });

  const initial = [
    makeQueueItem({ audiopath: 'spotify:track:one', title: 'One', artist: 'Artist', duration: 180, qindex: 0 }),
    makeQueueItem({ audiopath: 'spotify:track:two', title: 'Two', artist: 'Artist', duration: 200, qindex: 1 }),
  ];
  updateQueueFromOutput(1, initial, 0);
  assert.equal(zoneManager.getQueue(1, 0, 10).totalitems, 2);
  assert.equal(zoneManager.getState(1)?.audiopath, 'spotify:track:one');
  assert.equal(notifications.queue.at(-1)?.size, 2);

  const added = [
    ...initial,
    makeQueueItem({ audiopath: 'spotify:track:three', title: 'Three', artist: 'Artist', duration: 120, qindex: 2 }),
  ];
  updateQueueFromOutput(1, added, 1);
  assert.equal(zoneManager.getQueue(1, 0, 10).totalitems, 3);
  assert.equal(zoneManager.getState(1)?.audiopath, 'spotify:track:two');
  assert.equal(notifications.queue.at(-1)?.size, 3);

  const reordered = [
    makeQueueItem({ ...added[2], qindex: 0 }),
    makeQueueItem({ ...added[0], qindex: 1 }),
  ];
  updateQueueFromOutput(1, reordered, 0);
  assert.equal(zoneManager.getQueue(1, 0, 10).totalitems, 2);
  assert.equal(zoneManager.getState(1)?.audiopath, 'spotify:track:three');
  assert.equal(notifications.queue.at(-1)?.size, 2);

  const merge = [
    makeQueueItem({ ...reordered[1], title: 'One (Updated)', qindex: 1 }),
  ];
  updateQueueFromOutput(1, merge, 1);
  const queue = zoneManager.getQueue(1, 0, 10);
  assert.equal(queue.totalitems, 2);
  assert.equal(zoneManager.getState(1)?.audiopath, 'spotify:track:one');
  assert.ok(queue.items.some((item) => item.title === 'One (Updated)'));

  setNotifier(noopNotifier);
});

test('a zone that plays on through a config change keeps its queue, state and clock (#480)', async () => {
  const harness = await getZoneHarness();
  const { zoneManager, updateQueueFromOutput } = harness;
  const manager = zoneManager as any;
  await zoneManager.replaceAll([createZoneConfig(7, 'Living')], { spotify: {} });
  updateQueueFromOutput(
    7,
    [
      makeQueueItem({ audiopath: 'library:track:one', title: 'One', artist: 'A', duration: 180, qindex: 0 }),
      makeQueueItem({ audiopath: 'library:track:two', title: 'Two', artist: 'A', duration: 200, qindex: 1 }),
    ],
    1,
  );
  manager.applyPatch(7, { mode: 'play', title: 'Two', time: 42 });
  const oldPlayer = manager.zoneRepo.get(7).player;
  oldPlayer.state = { mode: 'playing', time: 42, duration: 200, playbackSource: null };
  const audio = manager.audioManager;
  const realGetSession = audio.getSession.bind(audio);
  audio.getSession = (id: number) => (id === 7 ? { state: 'playing' } : realGetSession(id));
  try {
    // Loxone Config added a zone: the Miniserver pushes a changed config and every zone is rebuilt.
    await zoneManager.replaceAll([createZoneConfig(7, 'Living'), createZoneConfig(8, 'Kitchen')], { spotify: {} });
    const state = zoneManager.getState(7);
    assert.equal(state?.mode, 'play');
    assert.equal(state?.title, 'Two');
    assert.equal(state?.time, 42);
    assert.equal(zoneManager.getQueue(7, 0, 10).totalitems, 2, 'the next track is still there');
    const newPlayer = manager.zoneRepo.get(7).player;
    assert.notEqual(newPlayer, oldPlayer);
    assert.equal(newPlayer.getState().mode, 'playing', 'the clock goes on');
    assert.equal(newPlayer.getState().time, 42);
    newPlayer.stopTicker();
    assert.equal(zoneManager.getState(8)?.mode, 'stop', 'a zone that was not playing starts as it always did');
  } finally {
    audio.getSession = realGetSession;
  }
});

test('queue update with foreign audiopath is rejected while another source plays', async () => {
  const harness = await getZoneHarness();
  const { zoneManager, updateQueueFromOutput, setNotifier, noopNotifier } = harness;

  await zoneManager.replaceAll([createZoneConfig(2, 'Living')], {
    spotify: {},
  });

  // Establish a radio stream as the active state.
  const radioItem = makeQueueItem({
    audiopath: 'tunein:station:abc',
    title: '',
    artist: '',
    qindex: 0,
  });
  updateQueueFromOutput(2, [radioItem], 0);
  zoneManager.applyPatch(2, { title: 'Bayern 1: Cloud Number Nine', artist: 'BAYERN 1' });

  const titleBefore = zoneManager.getState(2)?.title;
  const audiopathBefore = zoneManager.getState(2)?.audiopath;
  assert.equal(titleBefore, 'Bayern 1: Cloud Number Nine');
  assert.equal(audiopathBefore, 'tunein:station:abc');

  // A stale Spotify Connect poll arrives with a track unrelated to the
  // tunein audiopath and not present in the current queue.
  const stalePoll = [
    makeQueueItem({
      audiopath: 'spotify:track:stalefromspotify',
      title: 'High Hopes',
      artist: 'Pink Floyd',
      qindex: 0,
    }),
  ];
  updateQueueFromOutput(2, stalePoll, 0);

  assert.equal(zoneManager.getState(2)?.title, titleBefore);
  assert.equal(zoneManager.getState(2)?.audiopath, audiopathBefore);

  setNotifier(noopNotifier);
});

test('queue refresh of current item does not wipe live metadata', async () => {
  const harness = await getZoneHarness();
  const { zoneManager, updateQueueFromOutput, setNotifier, noopNotifier } = harness;

  await zoneManager.replaceAll([createZoneConfig(3, 'Living')], {
    spotify: {},
  });

  // Initial queue with full metadata.
  const initial = makeQueueItem({
    audiopath: 'tunein:station:def',
    title: '',
    artist: '',
    qindex: 0,
  });
  updateQueueFromOutput(3, [initial], 0);
  // ICY-like live metadata applied externally.
  zoneManager.applyPatch(3, {
    title: 'Live Track',
    artist: 'Live Artist',
    coverurl: 'http://cdn/live.jpg',
    station: 'Live Station',
  });

  // A refresh poll re-asserts the same audiopath but with empty metadata.
  const refresh = makeQueueItem({
    audiopath: 'tunein:station:def',
    title: '',
    artist: '',
    coverurl: '',
    station: '',
    qindex: 0,
  });
  updateQueueFromOutput(3, [refresh], 0);

  const state = zoneManager.getState(3);
  assert.equal(state?.title, 'Live Track');
  assert.equal(state?.artist, 'Live Artist');
  assert.equal(state?.coverurl, 'http://cdn/live.jpg');
  assert.equal(state?.station, 'Live Station');

  setNotifier(noopNotifier);
});

/**
 * Stand in for the squeezelite protocol under the zone tests below: the member-pause
 * control is offered to a group's members, keeps its hold in a set the way the group
 * controller does, and the transport calls are only recorded.
 */
function stubSqueezeliteMemberPause() {
  const { SqueezeliteOutput } = require('../src/adapters/outputs/squeezelite/squeezeliteOutput') as typeof import('../src/adapters/outputs/squeezelite/squeezeliteOutput');
  const proto = SqueezeliteOutput.prototype as unknown as Record<string, unknown>;
  const names = ['pause', 'resume', 'stop', 'memberPause'] as const;
  const original = Object.fromEntries(names.map((name) => [name, proto[name]]));
  const calls: string[] = [];
  const held = new Set<number>();
  proto.pause = async function (this: { zoneId: number }) {
    calls.push(`${this.zoneId}:pause`);
  };
  proto.resume = async function (this: { zoneId: number }) {
    calls.push(`${this.zoneId}:resume`);
  };
  proto.stop = async function (this: { zoneId: number }) {
    calls.push(`${this.zoneId}:stop`);
    held.delete(this.zoneId);
  };
  proto.memberPause = function (this: { zoneId: number }) {
    const zoneId = this.zoneId;
    // As the protocol does: only a member of a group, never its leader. Looked up on the
    // tracker the zone harness loaded, which replaces the one loaded before it.
    const { getGroupByZone } = require('../src/application/groups/groupTracker') as typeof import('../src/application/groups/groupTracker');
    const group = getGroupByZone(zoneId);
    if (!group || group.leader === zoneId) {
      return null;
    }
    return {
      isHeld: () => held.has(zoneId),
      hold: async () => {
        held.add(zoneId);
        calls.push(`${zoneId}:hold`);
      },
      release: async (leaderPlaying: boolean) => {
        held.delete(zoneId);
        calls.push(`${zoneId}:release(${leaderPlaying ? 'leader playing' : 'leader idle'})`);
      },
    };
  };
  return {
    calls,
    held,
    restore: () => {
      for (const name of names) proto[name] = original[name];
    },
  };
}

async function setUpSqueezeliteGroup(leader: number, member: number, id: string) {
  const harness = await getZoneHarness();
  const zone = (id: number, name: string): ZoneConfig => ({
    ...createZoneConfig(id, name),
    transports: [{ id: 'squeezelite', playerId: `aa:bb:cc:00:00:${id}` } as never],
  });
  await harness.zoneManager.replaceAll([zone(leader, 'Living'), zone(member, 'Kitchen')], { spotify: {} });
  harness.groupTracker.upsertGroup({
    leader,
    members: [member],
    id,
    source: 'manual',
  });
  return harness;
}

test('the zone manager lets every room of a synced alert wait for the coldest amp (#359)', async () => {
  // Loaded the way the zone harness loads it, so no stale module graph is left behind.
  await getZoneHarness();
  const { ZoneManager } = require('../src/application/zones/zoneManager') as typeof import('../src/application/zones/zoneManager');
  const asked: number[][] = [];
  const syncing = {
    type: 'squeezelite',
    prepareSyncedAlert: (zoneIds: readonly number[]) => {
      asked.push([...zoneIds]);
      return zoneIds.filter((zoneId) => zoneId !== 3);
    },
  };
  const outputsByZone: Record<number, unknown[]> = {
    1: [syncing],
    2: [syncing],
    3: [{ type: 'sendspin' }],
  };
  const manager = {
    zoneRepo: { get: (zoneId: number) => ({ outputs: outputsByZone[zoneId] ?? [] }) },
    log: { debug: () => undefined },
    getAlertStartDelaysMs: () =>
      new Map([
        [1, 0],
        [2, 1500],
        [3, 200],
      ]),
    prepareSyncedAlerts: (ZoneManager.prototype as unknown as { prepareSyncedAlerts: unknown }).prepareSyncedAlerts,
  };
  const prepare = (ZoneManager.prototype as unknown as {
    prepareAlertStart: (zoneIds: number[]) => Map<number, number>;
  }).prepareAlertStart;

  const delays = prepare.call(manager, [1, 2, 3]);
  // The hall shares the kitchen's stream, so it leads with the kitchen's wake-up silence;
  // the sendspin room keeps its own.
  assert.deepEqual([...delays], [
    [1, 1500],
    [2, 1500],
    [3, 200],
  ]);
  assert.deepEqual(asked, [[1, 2, 3]], 'the protocol is asked once, for every zone');

  // One zone has nothing to be in step with.
  asked.length = 0;
  prepare.call(manager, [1]);
  assert.deepEqual(asked, []);
});

test('a squeezelite member paused on its own stays paused through the next track (#409)', async () => {
  // A member of a squeezelite group has no session: it plays the leader's stream. Its
  // pause used to find nothing of its own to pause (or paused the whole group), and the
  // leader's `play` at the next track was mirrored straight back onto it.
  const LEADER = 31;
  const MEMBER = 32;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409');
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'the member follows the leader');

    zoneManager.handleCommand(MEMBER, 'pause');
    assert.deepEqual(stub.calls, [`${MEMBER}:hold`], 'the member alone is paused and held');
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause');
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play', 'the leader plays on');

    // The next track starts on the leader.
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'Two' }, true);
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause', 'the member stays paused');
    assert.equal(zoneManager.getState(MEMBER)?.title, 'Two', 'while still showing the group');

    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(
      stub.calls,
      [`${MEMBER}:hold`, `${MEMBER}:release(leader playing)`],
      'play brings it back',
    );
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');

    // Back in the group: the leader's state is mirrored again.
    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause');
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');
  } finally {
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a pause of the whole squeezelite group is not a member stepping out', async () => {
  // The grouped pause sends pause to every zone in turn. By the time the member's pause
  // arrives the leader is paused, so the member must not be held out of the group play
  // that follows.
  const LEADER = 33;
  const MEMBER = 34;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409b');
  try {
    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    zoneManager.handleCommand(MEMBER, 'pause');
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(stub.held.size, 0);
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'the group play reaches the member');
  } finally {
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a grouped pause that reaches a member before its leader does not hold it (#409)', async () => {
  // The app sends the grouped pause to its zones in its own order. A member that comes
  // before the leader finds the leader still playing; that is the group pausing, not the
  // member stepping out, and holding it kept it out of the grouped play that followed.
  const LEADER = 35;
  const MEMBER = 36;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409c');
  const { createGroupHandlers } = require('../src/adapters/loxone/commands/handlers/groupHandlers') as typeof import('../src/adapters/loxone/commands/handlers/groupHandlers');
  const handlers = createGroupHandlers(zoneManager, {} as never, {} as never);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });

    await handlers.audioGroupedPlayback(`audio/grouped/pause/${MEMBER},${LEADER}`);
    assert.equal(stub.held.size, 0, 'nothing is held');
    assert.ok(!stub.calls.includes(`${MEMBER}:hold`), 'the member was not stepped out');

    // However the zones got there, the leader is paused now. When it plays again the
    // member is part of it, not sitting it out.
    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'the leader play reaches the member');

    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    await handlers.audioGroupedPlayback(`audio/grouped/play/${MEMBER},${LEADER}`);
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'and so does the grouped play');
  } finally {
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a held member played while its leader is not playing waits with the group (#409)', async () => {
  // Playing a held member rejoins it only when the leader plays; otherwise the output
  // drops its stale buffer and it comes along with the group's next start. The zone must
  // say so rather than report `play` for a room that is silent.
  const LEADER = 37;
  const MEMBER = 38;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409d');
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    zoneManager.handleCommand(MEMBER, 'pause');
    assert.ok(stub.held.has(MEMBER));

    // The leader pauses by a path that did not end the hold.
    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    zoneManager.handleCommand(MEMBER, 'play');
    assert.equal(stub.calls.at(-1), `${MEMBER}:release(leader idle)`);
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause', 'waiting with its paused leader');

    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'and playing with it again');
  } finally {
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('the group mirrors the hold the protocol keeps (#409)', async () => {
  // The hold lives in one place, the protocol. When it ends there — the whole group was
  // paused or stopped — the leader's next `play` reaches the member again.
  const LEADER = 39;
  const MEMBER = 40;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409e');
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    zoneManager.handleCommand(MEMBER, 'pause');
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'Two' }, true);
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause');

    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    stub.held.delete(MEMBER); // the group pause released it
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');
  } finally {
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a member still holding a session of its own is paused and played as a member (#409)', async () => {
  // A room that played another Spotify account on its own before it joined keeps that
  // account's paused session: nothing ends it when the account plays elsewhere. That
  // session sent the member's pause down the zone's own path, which paused the whole
  // group, and its play woke the old account up instead of rejoining the group.
  const LEADER = 41;
  const MEMBER = 42;
  const stub = stubSqueezeliteMemberPause();
  const harness = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409f');
  const { zoneManager, groupTracker, audioManager } = harness;
  const ownSession = { zoneId: MEMBER, state: 'paused', source: 'spotify:track:other' };
  const realGetSession = audioManager.getSession.bind(audioManager);
  (audioManager as unknown as { getSession: (zoneId: number) => unknown }).getSession = (zoneId) =>
    zoneId === MEMBER ? ownSession : realGetSession(zoneSessionKey(zoneId));
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });

    zoneManager.handleCommand(MEMBER, 'pause');
    assert.deepEqual(stub.calls, [`${MEMBER}:hold`], 'only the member is paused');
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play', 'the leader plays on');

    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(
      stub.calls,
      [`${MEMBER}:hold`, `${MEMBER}:release(leader playing)`],
      'play brings it back into the group, not to its old session',
    );
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');
  } finally {
    delete (audioManager as unknown as { getSession?: unknown }).getSession;
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

/**
 * Record what reaches the zones' playback after the zone manager has routed a command, and
 * keep it from doing anything: these tests are about where a command goes, not what it does.
 */
function spyZonePlayback(zoneManager: ZoneHarness['zoneManager']) {
  const coordinator = (zoneManager as unknown as {
    playbackCoordinator: {
      handleCommand: (zoneId: number, command: string, payload?: string) => void;
      playContent: (zoneId: number, uri: string, type: string) => Promise<void>;
    };
  }).playbackCoordinator;
  const original = { handleCommand: coordinator.handleCommand, playContent: coordinator.playContent };
  const calls: string[] = [];
  coordinator.handleCommand = (zoneId, command, payload) => {
    calls.push(`${zoneId}:${command}${payload !== undefined ? `(${payload})` : ''}`);
  };
  coordinator.playContent = async (zoneId, uri, type) => {
    calls.push(`${zoneId}:playContent(${uri},${type})`);
  };
  return {
    calls,
    restore: () => {
      coordinator.handleCommand = original.handleCommand;
      coordinator.playContent = original.playContent;
    },
  };
}

test('next, seek, shuffle and repeat on a squeezelite member steer the group through its leader (#409)', async () => {
  // Next on a member stepped the queue the member kept from before it joined and started
  // that track as a session of its own. Its speaker plays the leader's stream, so the room
  // sounded unchanged while it showed another track until the leader moved on.
  const LEADER = 43;
  const MEMBER = 44;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409g');
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });
    for (const [command, payload] of [
      ['queueplus', undefined],
      ['queueminus', undefined],
      ['next', undefined],
      ['previous', undefined],
      ['position', '42'],
      ['shuffle', 'on'],
      ['repeat', 'all'],
    ] as const) {
      zoneManager.handleCommand(MEMBER, command, payload);
    }
    assert.deepEqual(spy.calls, [
      `${LEADER}:queueplus`,
      `${LEADER}:queueminus`,
      `${LEADER}:next`,
      `${LEADER}:previous`,
      `${LEADER}:position(42)`,
      `${LEADER}:shuffle(on)`,
      `${LEADER}:repeat(all)`,
    ]);

    spy.calls.length = 0;
    zoneManager.handleCommand(MEMBER, 'volume_set', '30');
    zoneManager.handleCommand(MEMBER, 'mute', 'on');
    assert.deepEqual(spy.calls, [`${MEMBER}:volume_set(30)`, `${MEMBER}:mute(on)`], 'the room keeps its own level');

    spy.calls.length = 0;
    zoneManager.handleCommand(LEADER, 'queueplus');
    assert.deepEqual(spy.calls, [`${LEADER}:queueplus`], 'the leader steps its own queue');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a grouped command that reaches the leader is not sent to it again by a member (#409)', async () => {
  const LEADER = 45;
  const MEMBER = 46;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409h');
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    zoneManager.handleCommand(MEMBER, 'queueplus', undefined, { groupedTargets: [MEMBER, LEADER] });
    assert.deepEqual(spy.calls, [], "the member's copy is dropped");
    zoneManager.handleCommand(MEMBER, 'queueplus', undefined, { groupedTargets: [MEMBER] });
    assert.deepEqual(spy.calls, [`${LEADER}:queueplus`], 'without the leader among the targets it goes there');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a held squeezelite member stays held when next is pressed on it (#409)', async () => {
  const LEADER = 47;
  const MEMBER = 48;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409i');
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });
    zoneManager.handleCommand(MEMBER, 'pause');
    zoneManager.handleCommand(MEMBER, 'queueplus');
    assert.deepEqual(spy.calls, [`${LEADER}:queueplus`]);
    assert.ok(stub.held.has(MEMBER), 'still held');
    assert.ok(!stub.calls.some((call) => call.includes('release')), 'its hold was not released');

    // The leader starts the next track.
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'Two' }, true);
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause', 'the member sits it out');
    assert.equal(zoneManager.getState(MEMBER)?.title, 'Two', 'showing the track the group plays');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('content started on a squeezelite member is started on its leader (#409)', async () => {
  // Another Spotify account picked on the member started a session of the member's own,
  // which its speaker never played.
  const LEADER = 49;
  const MEMBER = 50;
  const stub = stubSqueezeliteMemberPause();
  const harness = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409j');
  const { zoneManager, groupTracker } = harness;
  const spy = spyZonePlayback(zoneManager);
  try {
    await zoneManager.playContent(MEMBER, 'spotify:track:abc', 'serviceplay');
    assert.deepEqual(spy.calls, [`${LEADER}:playContent(spotify:track:abc,serviceplay)`]);

    // A queue row picked on the member: the member shows the group's queue, so the row is
    // picked in it and the group plays it, through its leader.
    spy.calls.length = 0;
    const repo = (zoneManager as unknown as {
      zoneRepo: { get: (id: number) => import('../src/application/zones/internal/zoneTypes').ZoneContext | undefined };
    }).zoneRepo;
    repo.get(MEMBER)!.queueController.setItems(
      [
        { audiopath: 'spotify:track:one', title: 'One', unique_id: 'u1' },
        { audiopath: 'spotify:track:two', title: 'Two', unique_id: 'u2' },
      ] as never,
      0,
    );
    assert.ok(zoneManager.queue.seekInQueue(MEMBER, 'u2'));
    assert.equal(repo.get(LEADER)!.queueController.current()?.unique_id, 'u2', 'one queue for the group');
    zoneManager.handleCommand(MEMBER, 'queueplaycurrent');
    assert.deepEqual(spy.calls, [`${LEADER}:queueplaycurrent`]);

    groupTracker.removeGroupByLeader(LEADER);
    spy.calls.length = 0;
    await zoneManager.playContent(MEMBER, 'spotify:track:abc', 'serviceplay');
    assert.deepEqual(spy.calls, [`${MEMBER}:playContent(spotify:track:abc,serviceplay)`], 'once it left, on itself');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('play on a squeezelite member that is not held is the group play (#409)', async () => {
  // Its own play started whatever the member's own queue still held, as a session its
  // speaker never played.
  const LEADER = 51;
  const MEMBER = 52;
  const stub = stubSqueezeliteMemberPause();
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409k');
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(spy.calls, [`${LEADER}:play`], 'a paused group is played through its leader');

    spy.calls.length = 0;
    zoneManager.handleCommand(MEMBER, 'resume', undefined, { groupedTargets: [MEMBER, LEADER] });
    assert.deepEqual(spy.calls, [], "a grouped play reaches the leader by its own copy");

    zoneManager.applyPatch(LEADER, { mode: 'play' });
    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(spy.calls, [], 'a playing group has the member playing already');
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a stop or off from outside counts, so a start on its way gives up (#483)', async () => {
  const ZONE = 63;
  const harness = await getZoneHarness();
  const { zoneManager } = harness;
  await zoneManager.replaceAll([createZoneConfig(ZONE, 'Hall')], { spotify: {} });
  const ctx = (zoneManager as any).zoneRepo.get(ZONE);
  const before = ctx.stopCount ?? 0;
  zoneManager.handleCommand(ZONE, 'stop');
  zoneManager.handleCommand(ZONE, 'off');
  zoneManager.handleCommand(ZONE, 'volume', '20');
  assert.equal(ctx.stopCount, before + 2);
});

test('a pause from outside counts and stands until a play, so a start on its way comes up paused (#486)', async () => {
  const ZONE = 64;
  const harness = await getZoneHarness();
  const { zoneManager } = harness;
  await zoneManager.replaceAll([createZoneConfig(ZONE, 'Study')], { spotify: {} });
  const ctx = (zoneManager as any).zoneRepo.get(ZONE);
  const before = ctx.pauseCount ?? 0;
  zoneManager.handleCommand(ZONE, 'pause');
  assert.equal(ctx.pauseCount, before + 1);
  assert.equal(ctx.pauseStands, true);
  zoneManager.handleCommand(ZONE, 'volume', '20');
  assert.equal(ctx.pauseStands, true);
  zoneManager.handleCommand(ZONE, 'play');
  assert.equal(ctx.pauseStands, false);
  assert.equal(ctx.pauseCount, before + 1);
});

test("a sonos group member keeps the group's state, and play on it is the group's play (#481)", async () => {
  // The member's own connection reports an idle player: every volume step on it put the zone at
  // stop under the group's name while the room played, and play on it went to its own empty queue.
  const LEADER = 61;
  const MEMBER = 62;
  const harness = await getZoneHarness();
  const { zoneManager, groupTracker } = harness;
  await zoneManager.replaceAll([createZoneConfig(LEADER, 'Kitchen'), createZoneConfig(MEMBER, 'Dining')], { spotify: {} });
  const manager = zoneManager as any;
  for (const id of [LEADER, MEMBER]) {
    const ctx = manager.zoneRepo.get(id);
    ctx.outputs = [{ type: 'sonos', supportsNativeGrouping: () => true }];
    ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
  }
  groupTracker.upsertGroup({ leader: LEADER, members: [MEMBER], id: 'group-481', source: 'manual' });
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'Song' });
    manager.externalStateRouter.onStatePatch(MEMBER, {
      mode: 'stop',
      title: 'Kitchen + 1',
      audiopath: '',
      audiotype: 0,
      volume: 30,
    });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'the member plays with its group');
    assert.equal(zoneManager.getState(MEMBER)?.title, 'Song');
    assert.equal(zoneManager.getState(MEMBER)?.volume, 30, 'its level is its own');

    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(spy.calls, [`${LEADER}:play`], 'a paused group is played through its leader');

    spy.calls.length = 0;
    zoneManager.applyPatch(LEADER, { mode: 'play' });
    zoneManager.handleCommand(MEMBER, 'play');
    assert.deepEqual(spy.calls, [], 'a playing group has the member playing already');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
  }
});

test('a track picked in the sonos app does not keep the album sonn played from (#491)', async () => {
  // Loxone shows the album or playlist a queue was started from in place of the album, so a track
  // without an album, picked in the Sonos app, was shown under the last queue's playlist name.
  const ZONE = 64;
  const harness = await getZoneHarness();
  const { zoneManager } = harness;
  await zoneManager.replaceAll([createZoneConfig(ZONE, 'Kinderzimmer')], { spotify: {} });
  const manager = zoneManager as any;
  const ctx = manager.zoneRepo.get(ZONE);
  ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
  ctx.inputMode = 'queue';
  ctx.activeInput = 'queue';
  ctx.metadata.playContext = { path: 'applemusic:p0gngd:playlist:b64_SGVy', name: 'Herzbeben', inputMode: 'queue' };
  zoneManager.applyPatch(ZONE, { mode: 'play', title: 'Atemlos', artist: 'Helene Fischer', album: 'Herzbeben' });
  const realNotify = manager.notifier.notifyZoneStateChanged.bind(manager.notifier);
  const announced: Array<{ title: string; context: unknown }> = [];
  manager.notifier.notifyZoneStateChanged = (state: ZoneState) => {
    if (state.id === ZONE) announced.push({ title: state.title, context: zoneManager.getPlayContext(ZONE) });
    return realNotify(state);
  };
  try {
    // A position from the speaker says nothing about what it plays.
    manager.externalStateRouter.onStatePatch(ZONE, { time: 40 });
    assert.equal(zoneManager.getPlayContext(ZONE)?.name, 'Herzbeben');

    manager.externalStateRouter.onStatePatch(ZONE, {
      audiopath: '',
      mode: 'play',
      title: 'High',
      artist: 'Lighthouse Family',
      album: '',
      time: 0,
    });
    assert.equal(zoneManager.getState(ZONE)?.album, '');
    assert.equal(zoneManager.getPlayContext(ZONE), null, 'the playlist is not shown in place of the album');
    assert.deepEqual(announced.at(-1), { title: 'High', context: null });
  } finally {
    manager.notifier.notifyZoneStateChanged = realNotify;
  }
});

/**
 * Two Sonos zones whose state controllers report the speaker groups given by `groups` (zone id to
 * its speaker and that speaker's group leader), as grouped in the Sonos app: sonn has no group.
 */
async function setUpSpeakerGroup(
  zones: Array<[number, string]>,
  groups: Map<number, { playerId: string; coordinatorId: string }>,
) {
  const harness = await getZoneHarness();
  const { zoneManager } = harness;
  await zoneManager.replaceAll(zones.map(([id, name]) => createZoneConfig(id, name)), { spotify: {} });
  const manager = zoneManager as any;
  // What reaches each zone's speaker controller.
  const commands: string[] = [];
  for (const [id] of zones) {
    const ctx = manager.zoneRepo.get(id);
    ctx.outputs = [{ type: 'sonos', supportsNativeGrouping: () => true }];
    ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
    manager.stateControllers.controllers.set(id, {
      start: () => {},
      stop: () => {},
      handleCommand: (command: string, payload?: string) => {
        commands.push(`${id}:${command}${payload !== undefined ? `(${payload})` : ''}`);
        return true;
      },
      getSpeakerGroup: () => groups.get(id) ?? null,
    });
  }
  return { zoneManager, manager, commands };
}

test('a zone grouped in the Sonos app shows what its group leader plays (#481)', async () => {
  // Room A joined room B's group in the Sonos app. A's own connection knows nothing of what the
  // group plays, so its zone showed the group's name, its own last cover and duration, and stop,
  // pause and play in turn while the room played B's track.
  const LEADER = 63;
  const MEMBER = 64;
  const groups = new Map([
    [LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_B' }],
    [MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_A' }],
  ]);
  const { zoneManager, manager } = await setUpSpeakerGroup([[LEADER, 'Room B'], [MEMBER, 'Room A']], groups);
  const router = manager.externalStateRouter;
  router.onStatePatch(MEMBER, { mode: 'play', title: 'Not One Of Us', coverurl: 'http://a/old.jpg', duration: 322, volume: 20 });
  router.onStatePatch(LEADER, { mode: 'play', title: 'Biko', artist: 'Peter Gabriel', coverurl: 'http://b/biko.jpg', duration: 414, time: 241 });

  groups.set(MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' });
  router.onStatePatch(MEMBER, { mode: 'pause', title: 'Sonos Room B + 1', artist: '', audiotype: 0, time: 0, volume: 30 });
  let member = zoneManager.getState(MEMBER);
  assert.equal(member?.mode, 'play', 'the member plays with its group');
  assert.equal(member?.title, 'Biko');
  assert.equal(member?.artist, 'Peter Gabriel');
  assert.equal(member?.coverurl, 'http://b/biko.jpg', 'not its own last cover');
  assert.equal(member?.duration, 414, 'not its own last duration');
  assert.equal(member?.time, 241);
  assert.equal(member?.volume, 30, 'its level is its own');

  router.onStatePatch(LEADER, { mode: 'pause' });
  router.onStatePatch(MEMBER, { mode: 'stop', title: 'Sonos Room B + 1', time: 0 });
  assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause', "the leader's pause, not the member's own reading");

  groups.set(MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_A' });
  router.onStatePatch(MEMBER, { mode: 'play', title: 'Solsbury Hill', coverurl: 'http://a/hill.jpg', duration: 260 });
  member = zoneManager.getState(MEMBER);
  assert.equal(member?.title, 'Solsbury Hill', 'out of the group it shows its own again');
  assert.equal(member?.mode, 'play');
  router.onStatePatch(LEADER, { mode: 'play' });
  assert.equal(zoneManager.getState(MEMBER)?.title, 'Solsbury Hill', "and the leader's changes stay off it");
});

test('a group made in the Sonos app is shown, as the speakers own it (#538)', async () => {
  // It played together and the API said `group: null` for both rooms.
  const LEADER = 65;
  const MEMBER = 66;
  const groups = new Map([
    [LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_B' }],
    [MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' }],
  ]);
  const { zoneManager } = await setUpSpeakerGroup([[LEADER, 'Room B'], [MEMBER, 'Room A']], groups);
  const shown = {
    id: `speaker-${LEADER}`,
    kind: 'speaker',
    members: [LEADER, MEMBER].sort((x, y) => x - y),
    origin: LEADER,
    volume: zoneManager.getGroupMembership(LEADER)?.volume,
  };
  assert.deepEqual(zoneManager.getGroupMembership(MEMBER), shown);
  assert.deepEqual(zoneManager.getGroupMembership(LEADER), shown, 'the same group from either room');

  groups.set(MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_A' });
  assert.equal(zoneManager.getGroupMembership(MEMBER), null, 'apart again');
  assert.equal(zoneManager.getGroupMembership(LEADER), null);
});

test("a zone grouped in the Sonos app offers its leader's controls (#481)", async () => {
  // The member's own speaker cannot read the group it is in, and its empty answer left the member
  // with play and pause only, while its next, previous and seek go to the leader.
  const LEADER = 67;
  const MEMBER = 68;
  const groups = new Map([
    [LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_B' }],
    [MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' }],
  ]);
  const { zoneManager, manager } = await setUpSpeakerGroup([[LEADER, 'Room B'], [MEMBER, 'Room A']], groups);
  const leaderCaps = { skip: true, seek: true, shuffle: false, repeat: false };
  const ownCaps = { skip: false, seek: false, shuffle: false, repeat: false };
  manager.stateControllers.controllers.get(LEADER).getTransportCapabilities = () => leaderCaps;
  manager.stateControllers.controllers.get(MEMBER).getTransportCapabilities = () => ownCaps;

  assert.deepEqual(zoneManager.getTransportCapabilities(MEMBER), leaderCaps);
  assert.deepEqual(zoneManager.getTransportCapabilities(LEADER), leaderCaps);

  groups.set(MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_A' });
  assert.deepEqual(zoneManager.getTransportCapabilities(MEMBER), ownCaps, 'out of the group it offers its own again');
});

test('transport on a zone grouped in the Sonos app acts on its group, through its leader (#481)', async () => {
  // A pause on the member went to its own speaker, which refused it with groupCoordinatorChanged,
  // again after a reconnect, while the group played on.
  const LEADER = 65;
  const MEMBER = 66;
  const groups = new Map([
    [LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_B' }],
    [MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' }],
  ]);
  const { zoneManager, manager, commands } = await setUpSpeakerGroup([[LEADER, 'Room B'], [MEMBER, 'Room A']], groups);
  manager.externalStateRouter.onStatePatch(LEADER, { mode: 'play', title: 'Biko' });

  for (const [command, payload] of [['pause'], ['next'], ['previous'], ['position', '120']] as const) {
    zoneManager.handleCommand(MEMBER, command, payload);
  }
  assert.deepEqual(commands, [
    `${LEADER}:pause`,
    `${LEADER}:next`,
    `${LEADER}:previous`,
    `${LEADER}:position(120)`,
  ]);

  commands.length = 0;
  zoneManager.handleCommand(MEMBER, 'play');
  assert.deepEqual(commands, [], 'a playing group has the member playing already');
  manager.externalStateRouter.onStatePatch(LEADER, { mode: 'pause' });
  zoneManager.handleCommand(MEMBER, 'play');
  assert.deepEqual(commands, [`${LEADER}:play`], 'a paused group is played through its leader');

  commands.length = 0;
  zoneManager.handleCommand(MEMBER, 'pause', undefined, { groupedTargets: [MEMBER, LEADER] });
  assert.deepEqual(commands, [], 'a grouped pause reaches the leader by itself');

  // While Sonos regroups, each speaker can name the other as its leader for a moment.
  groups.set(LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_A' });
  zoneManager.handleCommand(MEMBER, 'pause');
  assert.deepEqual(commands, [`${MEMBER}:pause`], 'a leader that does not lead is not handed the command');
});

test('stop on a zone grouped in the Sonos app takes only that room out of the group (#481)', async () => {
  // Loxone automations work per room ("nobody in the kitchen, stop"); handed to the leader, a stop
  // on one room silenced the whole group.
  const LEADER = 67;
  const MEMBER = 68;
  const groups = new Map([
    [LEADER, { playerId: 'RINCON_B', coordinatorId: 'RINCON_B' }],
    [MEMBER, { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' }],
  ]);
  const { zoneManager, manager, commands } = await setUpSpeakerGroup([[LEADER, 'Room B'], [MEMBER, 'Room A']], groups);
  let leaves = 0;
  manager.zoneRepo.get(MEMBER).outputs[0].leaveGroup = async () => {
    leaves += 1;
  };
  manager.externalStateRouter.onStatePatch(LEADER, { mode: 'play', title: 'Biko' });
  manager.externalStateRouter.onStatePatch(MEMBER, { volume: 20 });
  assert.equal(zoneManager.getState(MEMBER)?.title, 'Biko');

  zoneManager.handleCommand(MEMBER, 'stop');
  assert.equal(leaves, 1, "the member's speaker leaves its group");
  assert.deepEqual(commands, [], 'nothing goes to the leader');
  assert.equal(zoneManager.getState(MEMBER)?.mode, 'stop');
  assert.equal(zoneManager.getState(MEMBER)?.title, '', "it no longer shows the group's music");
  assert.equal(zoneManager.getState(LEADER)?.mode, 'play', 'the rest of the group plays on');

  zoneManager.handleCommand(MEMBER, 'off');
  assert.equal(leaves, 2, 'off takes the room out as stop does');
  assert.deepEqual(commands, []);

  zoneManager.handleCommand(MEMBER, 'stop', undefined, { groupedTargets: [LEADER, MEMBER] });
  assert.equal(leaves, 2, 'a grouped stop over the whole group stops it together');
});

/**
 * A Sonos leader playing and its members, in a group of sonn's of the `source` given. The members'
 * own speakers report nothing of the group, as a speaker without its S2 connection.
 */
async function setUpSonnSonosGroup(leader: number, members: number[], source: 'manual' | 'fixed') {
  const harness = await getZoneHarness();
  const { zoneManager, groupTracker } = harness;
  const zones = [leader, ...members];
  await zoneManager.replaceAll(zones.map((id) => createZoneConfig(id, `Room ${id}`)), { spotify: {} });
  const manager = zoneManager as any;
  for (const id of zones) {
    const ctx = manager.zoneRepo.get(id);
    ctx.outputs = [{ type: 'sonos', supportsNativeGrouping: () => true }];
    ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
  }
  groupTracker.upsertGroup({ leader, members: zones, id: `group-${leader}`, source });
  zoneManager.applyPatch(leader, { mode: 'play', title: 'Song' });
  zoneManager.syncGroupMembersToLeader(leader);
  return { zoneManager, groupTracker, spy: spyZonePlayback(zoneManager) };
}

test('stop on a member of a sonos group made in sonn takes only that room out of it (#481)', async () => {
  const LEADER = 69;
  const KITCHEN = 70;
  const DINING = 71;
  const { zoneManager, groupTracker, spy } = await setUpSonnSonosGroup(LEADER, [KITCHEN, DINING], 'manual');
  try {
    assert.equal(zoneManager.getState(KITCHEN)?.title, 'Song');
    zoneManager.handleCommand(KITCHEN, 'pause');
    assert.deepEqual(spy.calls, [`${LEADER}:pause`], 'pause on a member still pauses the group');

    spy.calls.length = 0;
    zoneManager.handleCommand(KITCHEN, 'stop');
    assert.deepEqual(groupTracker.getGroupByLeader(LEADER)?.members, [LEADER, DINING], 'the rest stay grouped');
    assert.equal(groupTracker.getGroupByZone(KITCHEN), undefined);
    assert.ok(!spy.calls.includes(`${LEADER}:stop`), 'nothing stops the leader');
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play', 'the leader keeps playing');
    assert.equal(zoneManager.getState(KITCHEN)?.mode, 'stop');
    assert.equal(zoneManager.getState(KITCHEN)?.title, '', "it no longer shows the group's music");

    spy.calls.length = 0;
    zoneManager.handleCommand(DINING, 'off');
    assert.equal(groupTracker.getGroupByLeader(LEADER), undefined, 'a group left with one zone is dissolved');
    assert.ok(!spy.calls.some((call) => call.startsWith(`${LEADER}:`)), 'off leaves the leader alone too');
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play');
    assert.equal(zoneManager.getState(DINING)?.mode, 'stop');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
  }
});

/**
 * A room joins a playing Loxone fixed group and leaves it again before its speaker has joined on
 * the devices, so the stop it gets finds no speaker group to go by.
 */
async function joinAndLeaveFixedGroup(leader: number, partner: number, guest: number, controller: 'sonos' | 'internal') {
  const { zoneManager, groupManager, groupTracker, audioManager } = await getZoneHarness();
  const zones = [leader, partner, guest];
  await zoneManager.replaceAll(zones.map((id) => createZoneConfig(id, `Room ${id}`)), { spotify: {} });
  const manager = zoneManager as any;
  for (const id of zones) {
    const ctx = manager.zoneRepo.get(id);
    ctx.outputs = [{ type: controller === 'sonos' ? 'sonos' : 'airplay', supportsNativeGrouping: () => true }];
    if (controller === 'sonos') ctx.config = { ...ctx.config, state: { controller } };
  }
  groupManager.reconcileFixedGroups([{ id: `fixed-${leader}`, leader, members: [leader, partner] }]);
  zoneManager.applyPatch(leader, { mode: 'play', title: 'Song' });
  zoneManager.syncGroupMembersToLeader(leader);
  const audio = audioManager as any;
  const real = audio.hasActiveLocalSession;
  // The fixed group plays the radio through sonn, under the key of its leader's music.
  audio.hasActiveLocalSession = (key: number) => key === leader;
  const spy = spyZonePlayback(zoneManager);
  try {
    assert.equal(groupManager.join(guest, partner).ok, true);
    assert.equal(groupManager.leave(guest).ok, true);
    assert.ok(!spy.calls.includes(`${leader}:stop`), `the fixed group is not stopped: ${spy.calls.join()}`);
    assert.equal(zoneManager.getState(leader)?.mode, 'play');
    assert.equal(zoneManager.getState(partner)?.mode, 'play');
    assert.equal(groupTracker.getGroupByZone(guest), undefined);
    assert.equal(groupTracker.getGroupByZone(partner)?.source, 'fixed');
    assert.equal(manager.zoneRepo.get(guest).music.room, guest, 'the room has music of its own again');
    assert.equal(manager.zoneRepo.get(partner).music.room, leader, "the partner still plays the group's");
  } finally {
    spy.restore();
    audio.hasActiveLocalSession = real;
    groupManager.reconcileFixedGroups([]);
    for (const group of groupTracker.getAllGroups()) groupManager.removeGroup(group.id);
  }
}

test('a sonos room that leaves a fixed group right after joining it does not stop the group (#554)', () =>
  joinAndLeaveFixedGroup(701, 702, 703, 'sonos'));

test('a room without a speaker group that leaves a fixed group does not stop the group (#554)', () =>
  joinAndLeaveFixedGroup(704, 705, 706, 'internal'));

/**
 * AirPlay rooms, `leader` playing a song through sonn: alone when `members` is empty, else in a
 * group made in sonn or a Loxone fixed group. `spy` holds what reached the rooms' playback.
 */
async function setUpAirplayRooms(leader: number, members: number[], source: 'manual' | 'fixed') {
  const { zoneManager, groupManager, groupTracker, audioManager } = await getZoneHarness();
  const zones = [leader, ...members];
  await zoneManager.replaceAll(zones.map((id) => createZoneConfig(id, `Room ${id}`)), { spotify: {} });
  const manager = zoneManager as any;
  for (const id of zones) {
    manager.zoneRepo.get(id).outputs = [{ type: 'airplay', supportsNativeGrouping: () => true }];
  }
  if (members.length && source === 'fixed') {
    groupManager.reconcileFixedGroups([{ id: `fixed-${leader}`, leader, members: zones }]);
  } else {
    for (const member of members) assert.equal(groupManager.join(member, leader).ok, true);
  }
  zoneManager.applyPatch(leader, { mode: 'play', title: 'Song' });
  zoneManager.syncGroupMembersToLeader(leader);
  const audio = audioManager as any;
  const real = audio.hasActiveLocalSession;
  audio.hasActiveLocalSession = (key: number) => key === leader;
  const spy = spyZonePlayback(zoneManager);
  const cleanUp = () => {
    spy.restore();
    audio.hasActiveLocalSession = real;
    groupManager.reconcileFixedGroups([]);
    for (const group of groupTracker.getAllGroups()) groupManager.removeGroup(group.id);
  };
  return { zoneManager, groupManager, groupTracker, spy, cleanUp };
}

test('an AirPlay room playing alone whose speaker is taken over is paused', async () => {
  // A Sonos with a TV: the TV took it, and the room went on showing the album as playing.
  const ROOM = 901;
  const { zoneManager, spy, cleanUp } = await setUpAirplayRooms(ROOM, [], 'manual');
  try {
    assert.equal(zoneManager.yieldSpeaker(ROOM), 'paused');
    assert.deepEqual(spy.calls, [`${ROOM}:pause`]);

    spy.calls.length = 0;
    zoneManager.applyPatch(ROOM, { mode: 'pause' });
    assert.equal(zoneManager.yieldSpeaker(ROOM), 'none', 'a room that is not playing is left as it is');
    assert.deepEqual(spy.calls, []);
  } finally {
    cleanUp();
  }
});

test('a member of an AirPlay group whose speaker is taken over leaves the group, and the rest plays on', async () => {
  const LEADER = 902;
  const SOUNDBAR = 903;
  const KITCHEN = 904;
  const { zoneManager, groupTracker, spy, cleanUp } = await setUpAirplayRooms(LEADER, [SOUNDBAR, KITCHEN], 'manual');
  try {
    assert.equal(zoneManager.yieldSpeaker(SOUNDBAR), 'left');
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined, 'out of the group');
    assert.deepEqual(groupTracker.getGroupByZone(LEADER)?.members, [LEADER, KITCHEN], 'the rest stays together');
    assert.ok(!spy.calls.some((call) => call.startsWith(`${LEADER}:`)), `the group plays on: ${spy.calls.join()}`);
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play');
    assert.ok(spy.calls.includes(`${SOUNDBAR}:stop`), 'the group manager stops the room as it lets it go');
  } finally {
    cleanUp();
  }
});

test('a member of a fixed AirPlay group whose speaker is taken over steps out of it, and the rest plays on', async () => {
  const LEADER = 905;
  const SOUNDBAR = 906;
  const KITCHEN = 907;
  const { zoneManager, groupManager, groupTracker, spy, cleanUp } = await setUpAirplayRooms(
    LEADER,
    [SOUNDBAR, KITCHEN],
    'fixed',
  );
  try {
    assert.equal(zoneManager.yieldSpeaker(SOUNDBAR), 'stepped_out');
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined, 'out of the group for now');
    assert.equal(groupManager.isAway(SOUNDBAR), true, 'back as the group plays again');
    assert.deepEqual(groupTracker.getGroupByZone(LEADER)?.members, [LEADER, KITCHEN]);
    assert.ok(!spy.calls.some((call) => call.startsWith(`${LEADER}:`)), `the group plays on: ${spy.calls.join()}`);
    assert.equal(zoneManager.getState(LEADER)?.mode, 'play');
    assert.equal(zoneManager.getState(SOUNDBAR)?.mode, 'stop');
  } finally {
    cleanUp();
  }
});

test('the leader of an AirPlay group whose speaker is taken over steps out, and the group stops (#545)', async () => {
  // As a Sonos soundbar going to TV does: the group played through the soundbar, and the TV took it.
  const SOUNDBAR = 908;
  const KITCHEN = 909;
  const DINING = 910;
  const { zoneManager, groupTracker, spy, cleanUp } = await setUpAirplayRooms(SOUNDBAR, [KITCHEN, DINING], 'manual');
  // Live test, 1 January 2027: stepped out first, the group's music was handed to the next room,
  // whose stop then reached no output, and its sender sent silence. The group is stopped while it
  // still stands, through the leader, whose AirPlay senders stop every sender of the group.
  const coordinator = (zoneManager as any).playbackCoordinator;
  const recordStop = coordinator.handleCommand;
  let groupAtLeaderStop: number[] | undefined;
  coordinator.handleCommand = (zoneId: number, command: string, payload?: string) => {
    if (zoneId === SOUNDBAR && command === 'stop') {
      groupAtLeaderStop = [...(groupTracker.getGroupByZone(SOUNDBAR)?.members ?? [])].sort();
    }
    recordStop(zoneId, command, payload);
  };
  try {
    assert.equal(zoneManager.yieldSpeaker(SOUNDBAR), 'stepped_out');
    assert.deepEqual(groupAtLeaderStop, [SOUNDBAR, KITCHEN, DINING], 'the leader is stopped while the group stands');
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined, 'out of the group');
    assert.deepEqual(
      [...(groupTracker.getGroupByZone(KITCHEN)?.members ?? [])].sort(),
      [KITCHEN, DINING],
      'the rest stays together',
    );
    const carrier = groupTracker.getGroupByZone(KITCHEN)?.leader;
    assert.ok(spy.calls.includes(`${carrier}:stop`), `the group's music stops: ${spy.calls.join()}`);
    assert.equal(zoneManager.getState(SOUNDBAR)?.mode, 'stop');
  } finally {
    cleanUp();
  }
});

test('the leader of an AirPlay group stepping out for TV leaves no room playing the handed-on music', async () => {
  // Live test, 1 January 2027: Bedroom led Bathroom, the TV took Bedroom. The group's music was
  // handed to Bathroom and stopped there, and then its start arrived after the stop: Bathroom's
  // sender sent silence for minutes while the app showed it stopped.
  const SOUNDBAR = 911;
  const BATHROOM = 912;
  const { zoneManager, spy, cleanUp } = await setUpAirplayRooms(SOUNDBAR, [BATHROOM], 'manual');
  const { audioManager } = await getZoneHarness();
  const manager = zoneManager as any;
  for (const id of [SOUNDBAR, BATHROOM]) {
    // The AirPlay output: it carries a group only when its sender already plays it, in step.
    manager.zoneRepo.get(id).outputs = [{ type: 'airplay', supportsNativeGrouping: () => true, carryGroup: async () => false }];
  }
  const audio = audioManager as any;
  const realGetSession = audio.getSession;
  audio.getSession = () => ({ state: 'playing', stream: { id: 'album' } });
  const router = manager.outputRouter;
  const realDispatch = router.dispatchOutputs;
  const dispatched: string[] = [];
  router.dispatchOutputs = (ctx: { id: number }, _outputs: unknown, action: string) => {
    dispatched.push(`${ctx.id}:${action}`);
  };
  try {
    assert.equal(zoneManager.yieldSpeaker(SOUNDBAR), 'stepped_out');
    assert.ok(spy.calls.includes(`${BATHROOM}:stop`), `the group's music stops: ${spy.calls.join()}`);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      dispatched.filter((entry) => entry.endsWith(':play')),
      [],
      `nothing is started after the stop: ${dispatched.join()}`,
    );
  } finally {
    router.dispatchOutputs = realDispatch;
    audio.getSession = realGetSession;
    cleanUp();
  }
});

test('stop on a player of a Loxone fixed group of sonos speakers still stops the group (#481)', async () => {
  // A fixed group changes only with the Miniserver's config, and its players always play together.
  const LEADER = 72;
  const MEMBER = 73;
  const { zoneManager, groupTracker, spy } = await setUpSonnSonosGroup(LEADER, [MEMBER], 'fixed');
  try {
    zoneManager.handleCommand(MEMBER, 'stop');
    assert.deepEqual(spy.calls, [`${LEADER}:stop`], 'the stop goes to the leader');
    assert.deepEqual(groupTracker.getGroupByLeader(LEADER)?.members, [LEADER, MEMBER], 'the group stays');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(LEADER);
  }
});

/**
 * A Loxone fixed group of Sonos rooms, `leader` playing a song for it; the speakers report the
 * group they are in on the devices (`getSpeakerGroup`). `goToTv` is a soundbar the TV takes out
 * of the speakers' group ("Ungroup on Autoplay").
 */
async function setUpTvGroup(leader: number, members: number[]) {
  const harness = await getZoneHarness();
  const { zoneManager, groupTracker, groupManager } = harness;
  const zones = [leader, ...members];
  await zoneManager.replaceAll(zones.map((id) => createZoneConfig(id, `Room ${id}`)), { spotify: {} });
  const manager = zoneManager as any;
  for (const id of zones) {
    const ctx = manager.zoneRepo.get(id);
    ctx.outputs = [{ type: 'sonos', supportsNativeGrouping: () => true }];
    ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
  }
  const id = `fixed-${leader}`;
  groupManager.reconcileFixedGroups([{ id, leader, members: zones }]);
  const speakers = new Map<number, { playerId: string; coordinatorId: string }>();
  for (const zoneId of zones) speakers.set(zoneId, { playerId: `RINCON_${zoneId}`, coordinatorId: `RINCON_${leader}` });
  const commands: string[] = [];
  for (const zoneId of zones) {
    manager.stateControllers.controllers.set(zoneId, {
      start: () => {},
      stop: () => {},
      handleCommand: (command: string) => {
        commands.push(`${zoneId}:${command}`);
        return true;
      },
      getSpeakerGroup: () => speakers.get(zoneId) ?? null,
    });
  }
  zoneManager.applyPatch(leader, { mode: 'play', title: 'Song' });
  zoneManager.syncGroupMembersToLeader(leader);
  const goToTv = (zoneId: number): void => {
    // Sonos takes the soundbar out of the speakers' group, and a group it led goes on around
    // another of its speakers.
    const next = zones.find((other) => other !== zoneId && speakers.get(other)?.coordinatorId === `RINCON_${zoneId}`);
    for (const other of zones) {
      if (next !== undefined && speakers.get(other)?.coordinatorId === `RINCON_${zoneId}`) {
        speakers.set(other, { playerId: `RINCON_${other}`, coordinatorId: `RINCON_${next}` });
      }
    }
    speakers.set(zoneId, { playerId: `RINCON_${zoneId}`, coordinatorId: `RINCON_${zoneId}` });
    manager.externalStateRouter.onExternalTakeover(zoneId, {
      mediaUrl: `x-sonos-htastream:RINCON_${zoneId}:spdif`,
      sourceName: 'TV',
      input: true,
    });
    manager.externalStateRouter.onStatePatch(zoneId, {
      mode: 'play',
      title: 'TV',
      sourceName: 'TV',
      audiotype: 3,
      audiopath: '',
      duration: 0,
    });
  };
  const cleanUp = () => {
    groupManager.reconcileFixedGroups([]);
    for (const group of groupTracker.getAllGroups()) groupManager.removeGroup(group.id);
  };
  return { zoneManager, manager, groupManager, groupTracker, commands, goToTv, cleanUp, spy: spyZonePlayback(zoneManager) };
}

test("a soundbar in a fixed group that goes to TV steps out of it, and the group's music stops (#545)", async () => {
  // As lars909 has it: a Loxone fixed group of three Sonos rooms plays the radio, the TV comes on,
  // and Sonos takes the soundbar out of the speakers' group. sonn takes its room out of the group
  // with it, in sonn and in the Loxone app, rather than go on showing the radio there; and the
  // radio stops in the other rooms, one space with the TV, which stay together.
  const LEADER = 77;
  const SOUNDBAR = 78;
  const UTILITY = 79;
  const { zoneManager, groupManager, groupTracker, commands, goToTv, cleanUp, spy } = await setUpTvGroup(LEADER, [
    SOUNDBAR,
    UTILITY,
  ]);
  try {
    goToTv(SOUNDBAR);
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined, 'out of the group');
    assert.deepEqual(groupTracker.getGroupByZone(LEADER)?.members, [LEADER, UTILITY], 'the rest stays together');
    assert.equal(zoneManager.getState(SOUNDBAR)?.title, 'TV', 'the room shows what its speaker plays');
    assert.equal(zoneManager.getState(SOUNDBAR)?.mode, 'play');
    assert.deepEqual(commands, [`${LEADER}:stop`], 'the group stops through the room its music plays through');
    commands.length = 0;

    // The group played again while the TV is on: the soundbar stays with the TV.
    zoneManager.handleCommand(LEADER, 'play');
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined);
    assert.equal(zoneManager.getState(SOUNDBAR)?.title, 'TV');

    // The TV is off, and the group plays: in every room of it.
    zoneManager.applyPatch(SOUNDBAR, { mode: 'stop' });
    await zoneManager.playContent(UTILITY, 'tunein:station:s1', 'favorite');
    assert.deepEqual(
      [...(groupTracker.getGroupByZone(SOUNDBAR)?.members ?? [])].sort(),
      [LEADER, SOUNDBAR, UTILITY],
      'back in its group',
    );
    assert.equal(groupManager.isAway(SOUNDBAR), false);
  } finally {
    spy.restore();
    cleanUp();
  }
});

test('music chosen in the soundbar room after the TV plays in the whole fixed group (#545)', async () => {
  // As lars909 has it: the TV goes off, Sonos still reports TV audio, and the radio is started in
  // the soundbar's room straight away. It played there alone.
  const LEADER = 86;
  const SOUNDBAR = 87;
  const UTILITY = 88;
  const { zoneManager, manager, groupManager, groupTracker, goToTv, cleanUp, spy } = await setUpTvGroup(LEADER, [
    SOUNDBAR,
    UTILITY,
  ]);
  const coordinator = manager.playbackCoordinator;
  const realPlay = coordinator.playContent;
  const played: number[] = [];
  coordinator.playContent = async (zoneId: number) => void played.push(zoneId);
  const realOwn = manager.audioManager.hasOwnSession;
  try {
    goToTv(SOUNDBAR);
    // A bare play is not a choice of music: the TV may still be on.
    zoneManager.handleCommand(SOUNDBAR, 'play');
    assert.equal(groupManager.isAway(SOUNDBAR), true);

    await zoneManager.playContent(SOUNDBAR, 'tunein:station:s1', 'favorite');
    assert.deepEqual([...(groupTracker.getGroupByZone(SOUNDBAR)?.members ?? [])].sort(), [LEADER, SOUNDBAR, UTILITY]);
    assert.deepEqual(played, [LEADER], 'once, through the room that carries the music of the group');

    // The soundbar takes the volume Loxone sent while it is still on TV, and jumps to 25 by itself
    // as it leaves the TV. The reports are those of lars909's log.
    const volumes: number[] = [];
    manager.zoneRepo.get(SOUNDBAR).outputs = [
      { type: 'sonos', supportsNativeGrouping: () => true, setVolume: (level: number) => void volumes.push(level) },
    ];
    const says = (volume: number, audiotype: number) =>
      manager.externalStateRouter.onStatePatch(SOUNDBAR, { mode: 'play', title: 'x', audiotype, volume });
    zoneManager.applyPatch(SOUNDBAR, { volume: 10 });
    says(14, 3); // from before the 10
    says(10, 3);
    says(10, 0);
    assert.deepEqual(volumes, [], 'nothing to set while it is on TV or as asked');
    says(25, 0);
    assert.deepEqual(volumes, [10]);
    assert.equal(zoneManager.getState(SOUNDBAR)?.volume, 10, 'and Loxone never sees the 25');

    // With the TV known to be off, a bare play brings the room back too, unless it resumes music of
    // its own.
    goToTv(SOUNDBAR);
    zoneManager.applyPatch(SOUNDBAR, { mode: 'stop' });
    manager.audioManager.hasOwnSession = () => true;
    zoneManager.handleCommand(SOUNDBAR, 'play');
    assert.equal(groupManager.isAway(SOUNDBAR), true);
    // Another room of the group does bring it back, whatever session the group has.
    zoneManager.handleCommand(UTILITY, 'play');
    assert.equal(groupManager.isAway(SOUNDBAR), false);
    manager.audioManager.hasOwnSession = realOwn;
    goToTv(SOUNDBAR);
    zoneManager.applyPatch(SOUNDBAR, { mode: 'stop' });
    zoneManager.handleCommand(SOUNDBAR, 'play');
    assert.equal(groupManager.isAway(SOUNDBAR), false);
  } finally {
    manager.audioManager.hasOwnSession = realOwn;
    coordinator.playContent = realPlay;
    spy.restore();
    cleanUp();
  }
});

test('the soundbar a fixed group plays through goes to TV: the music stops in the other rooms (#545)', async () => {
  const SOUNDBAR = 83;
  const KITCHEN = 84;
  const UTILITY = 85;
  const { zoneManager, manager, groupTracker, commands, goToTv, cleanUp, spy } = await setUpTvGroup(SOUNDBAR, [
    KITCHEN,
    UTILITY,
  ]);
  try {
    goToTv(SOUNDBAR);
    assert.equal(groupTracker.getGroupByZone(SOUNDBAR), undefined);
    assert.deepEqual([...(groupTracker.getGroupByZone(KITCHEN)?.members ?? [])].sort(), [KITCHEN, UTILITY]);
    assert.equal(manager.musicCarrierOf(UTILITY), KITCHEN, 'the music is handed on');
    assert.equal(zoneManager.getState(SOUNDBAR)?.title, 'TV');
    assert.deepEqual(commands, [`${KITCHEN}:stop`], 'the group stops there, and the TV plays on');
  } finally {
    spy.restore();
    cleanUp();
  }
});

test('a zone joining a squeezelite group ends its own session but not its player (#409)', async () => {
  // A room that had another Spotify account on, paused on its own Connect device, kept
  // that session after it joined. Minutes later Soloist picked it up again and played it
  // into the speaker that was meant to follow the leader.
  const LEADER = 53;
  const MEMBER = 54;
  const stub = stubSqueezeliteMemberPause();
  const harness = await getZoneHarness();
  const { zoneManager, groupTracker, audioManager } = harness;
  const zone = (id: number, name: string): ZoneConfig => ({
    ...createZoneConfig(id, name),
    transports: [{ id: 'squeezelite', playerId: `aa:bb:cc:00:00:${id}` } as never],
  });
  await zoneManager.replaceAll([zone(LEADER, 'Kitchen'), zone(MEMBER, 'Utility')], { spotify: {} });
  const repo = (zoneManager as unknown as {
    zoneRepo: { get: (id: number) => import('../src/application/zones/internal/zoneTypes').ZoneContext | undefined };
  }).zoneRepo;
  const inputs = (zoneManager as unknown as {
    inputsPort: { stopSpotifySession: (zoneId: number, reason?: string) => void };
  }).inputsPort;
  const realStopSpotify = inputs.stopSpotifySession;
  const spotifyStops: string[] = [];
  inputs.stopSpotifySession = (zoneId, reason) => {
    spotifyStops.push(`${zoneId}:${reason}`);
  };
  let ownSession: { zoneId: number; state: string; source: string } | null = {
    zoneId: MEMBER,
    state: 'paused',
    source: 'spotify-connect',
  };
  const realGetSession = audioManager.getSession.bind(audioManager);
  (audioManager as unknown as { getSession: (zoneId: number) => unknown }).getSession = (zoneId) =>
    zoneId === MEMBER ? ownSession : realGetSession(zoneSessionKey(zoneId));
  const member = repo.get(MEMBER)!;
  const playerStops: number[] = [];
  const realPlayerStop = member.player.stop.bind(member.player);
  member.player.stop = (reason?: string) => {
    playerStops.push(MEMBER);
    ownSession = null;
    return realPlayerStop(reason);
  };
  try {
    // What the room played on its own before it joined.
    member.activeInput = 'spotify';
    member.inputMode = 'spotify';
    member.activeOutput = 'squeezelite';
    member.queue.authority = 'spotify';
    zoneManager.applyPatch(MEMBER, { mode: 'pause', title: 'Planet Techno' });
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });

    groupTracker.upsertGroup({
      leader: LEADER,
      members: [MEMBER],
      id: 'group-409l',
      source: 'manual',
    });

    assert.deepEqual(spotifyStops, [`${MEMBER}:joined_group`], 'its Spotify session is let go of');
    assert.deepEqual(playerStops, [MEMBER], 'its own playback ends');
    assert.equal(member.inputMode, null);
    assert.equal(member.queue.authority, 'local');
    assert.ok(!stub.calls.includes(`${MEMBER}:stop`), 'its speaker is left to follow the leader');
    assert.equal(zoneManager.getState(MEMBER)?.title, 'One', 'it shows the group');
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play');

    spotifyStops.length = 0;
    playerStops.length = 0;
    groupTracker.upsertGroup({
      leader: LEADER,
      members: [MEMBER],
      id: 'group-409l',
      source: 'manual',
    });
    zoneManager.syncGroupMembersToLeader(LEADER);
    assert.deepEqual(spotifyStops, [], 'with nothing of its own left there is nothing to end');
    assert.deepEqual(playerStops, []);
  } finally {
    inputs.stopSpotifySession = realStopSpotify;
    member.player.stop = realPlayerStop;
    delete (audioManager as unknown as { getSession?: unknown }).getSession;
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

test('a zone whose speaker went to another source ends its session but leaves the speaker alone (#430)', async () => {
  // A Sonos soundbar switches itself to TV audio. The zone's Spotify session went on, and its next
  // track took the speaker back from the TV. The zone now gives the speaker up the way a stop
  // would - Spotify is let go of, so the phone stops advancing - except that the speaker, which
  // is playing the TV now, is not told to stop.
  const ZONE = 430;
  const stub = stubSqueezeliteMemberPause();
  const harness = await getZoneHarness();
  const { zoneManager, audioManager } = harness;
  await zoneManager.replaceAll(
    [{ ...createZoneConfig(ZONE, 'Living'), transports: [{ id: 'squeezelite', playerId: 'aa:bb:cc:00:04:30' } as never] }],
    { spotify: {} },
  );
  const internals = zoneManager as unknown as {
    zoneRepo: { get: (id: number) => import('../src/application/zones/internal/zoneTypes').ZoneContext | undefined };
    inputsPort: { stopSpotifySession: (zoneId: number, reason?: string) => void };
    externalStateRouter: {
      deps: { yieldToExternalSource: (zoneId: number, takeover: { mediaUrl: string; sourceName: string; input?: boolean }) => boolean };
    };
  };
  const inputs = internals.inputsPort;
  const realStopSpotify = inputs.stopSpotifySession;
  const spotifyStops: string[] = [];
  inputs.stopSpotifySession = (zoneId, reason) => {
    spotifyStops.push(`${zoneId}:${reason}`);
  };
  let ownSession: { zoneId: number; state: string; source: string } | null = {
    zoneId: ZONE,
    state: 'playing',
    source: 'spotify-connect',
  };
  const realGetSession = audioManager.getSession.bind(audioManager);
  (audioManager as unknown as { getSession: (zoneId: number) => unknown }).getSession = (zoneId) =>
    zoneId === ZONE ? ownSession : realGetSession(zoneSessionKey(zoneId));
  const ctx = internals.zoneRepo.get(ZONE)!;
  const playerStops: number[] = [];
  const realPlayerStop = ctx.player.stop.bind(ctx.player);
  ctx.player.stop = (reason?: string) => {
    playerStops.push(ZONE);
    ownSession = null;
    return realPlayerStop(reason);
  };
  try {
    ctx.activeInput = 'spotify';
    ctx.inputMode = 'spotify';
    ctx.activeOutput = 'squeezelite';
    ctx.queue.authority = 'spotify';
    zoneManager.applyPatch(ZONE, { mode: 'play', title: 'Planet Techno' });

    const tv = { mediaUrl: 'x-sonos-htastream:RINCON_000E58A0B1C201400:spdif', sourceName: 'TV', input: true };
    const yieldToExternalSource = (zoneId: number) => internals.externalStateRouter.deps.yieldToExternalSource(zoneId, tv);
    assert.equal(yieldToExternalSource(ZONE), true);
    assert.deepEqual(spotifyStops, [`${ZONE}:switch_to_external`], 'the Spotify session is let go of');
    assert.deepEqual(playerStops, [ZONE], 'its own playback ends');
    assert.equal(ctx.inputMode, null);
    assert.equal(ctx.queue.authority, 'local');
    assert.ok(!stub.calls.includes(`${ZONE}:stop`), 'the speaker playing the TV is not stopped');

    assert.equal(ctx.queueHeld, true, 'the queue waits until somebody asks for it again (#452)');

    spotifyStops.length = 0;
    playerStops.length = 0;
    const yields = ctx.yieldCount ?? 0;
    assert.equal(yieldToExternalSource(ZONE), false, 'with nothing of its own left there is nothing to end');
    // A session that ended just before the speaker went elsewhere can leave its Spotify run alive,
    // moving on to the next track; it is let go of all the same (#452).
    assert.deepEqual(spotifyStops, [`${ZONE}:switch_to_external`]);
    assert.deepEqual(playerStops, []);
    assert.equal(ctx.yieldCount, yields + 1, 'a start still on its way gives up');

    await zoneManager.handleCommand(ZONE, 'play');
    assert.equal(ctx.queueHeld, false, 'a play asks for the queue again');
  } finally {
    inputs.stopSpotifySession = realStopSpotify;
    ctx.player.stop = realPlayerStop;
    delete (audioManager as unknown as { getSession?: unknown }).getSession;
    stub.restore();
  }
});

test("a stop the speaker's controller takes ends the zone's own spotify run (#457)", async () => {
  // The zone's session was gone, cleared as stale once the Sonos stopped reading our stream, so a
  // stop from Loxone went to the speaker alone. The Spotify run of the zone's own queue stayed, and
  // a pick of the room in the Spotify app was ignored because the room still played that queue.
  const ZONE = 457;
  const harness = await getZoneHarness();
  const { zoneManager } = harness;
  await zoneManager.replaceAll([createZoneConfig(ZONE, 'Room A')], { spotify: {} });
  const manager = zoneManager as any;
  const ctx = manager.zoneRepo.get(ZONE);
  ctx.config = { ...ctx.config, state: { controller: 'sonos' } };
  const speaker: string[] = [];
  manager.stateControllers.controllers.set(ZONE, {
    start: () => {},
    stop: () => {},
    handleCommand: (command: string) => {
      speaker.push(command);
      return true;
    },
    getSpeakerGroup: () => null,
  });
  const inputs = manager.inputsPort;
  const real = { stop: inputs.stopSpotifySession, holds: inputs.holdsSpotifyTrack };
  let holdsRun = true;
  const spotifyStops: string[] = [];
  inputs.holdsSpotifyTrack = (zoneId: number) => zoneId === ZONE && holdsRun;
  inputs.stopSpotifySession = (zoneId: number, reason: string) => {
    spotifyStops.push(`${zoneId}:${reason}`);
    holdsRun = false;
  };
  try {
    zoneManager.applyPatch(ZONE, { mode: 'pause', audiopath: 'spotify:track:abc', title: 'Song', time: 142 });

    zoneManager.handleCommand(ZONE, 'stop');
    assert.deepEqual(speaker, ['stop'], 'the stop goes to the speaker');
    assert.deepEqual(spotifyStops, [`${ZONE}:zone_stopped`], 'and the run of the zone is let go of');

    speaker.length = 0;
    spotifyStops.length = 0;
    zoneManager.handleCommand(ZONE, 'off');
    assert.deepEqual(speaker, ['off']);
    assert.deepEqual(spotifyStops, [], 'with no run left there is nothing to let go of');

    holdsRun = true;
    zoneManager.handleCommand(ZONE, 'pause');
    assert.deepEqual(spotifyStops, [], 'a pause keeps the run, to be resumed');
  } finally {
    inputs.stopSpotifySession = real.stop;
    inputs.holdsSpotifyTrack = real.holds;
    manager.stateControllers.controllers.delete(ZONE);
  }
});

test("a squeezelite member's own playback does not reach the speaker that follows its leader (#409)", async () => {
  // A member held out of the group was audible again minutes later: Soloist brought back
  // a Spotify session of the room's own, and its play went to the member's player, which
  // the group had left out, so it played that session on its own.
  const LEADER = 55;
  const MEMBER = 56;
  const stub = stubSqueezeliteMemberPause();
  const { SqueezeliteOutput } = require('../src/adapters/outputs/squeezelite/squeezeliteOutput') as typeof import('../src/adapters/outputs/squeezelite/squeezeliteOutput');
  const proto = SqueezeliteOutput.prototype as unknown as Record<string, unknown>;
  const realPlay = proto.play;
  proto.play = async function (this: { zoneId: number }) {
    stub.calls.push(`${this.zoneId}:play`);
  };
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-409m');
  const repo = (zoneManager as unknown as {
    zoneRepo: { get: (id: number) => import('../src/application/zones/internal/zoneTypes').ZoneContext | undefined };
  }).zoneRepo;
  const emit = (zoneId: number, event: string, session: unknown) =>
    (repo.get(zoneId)!.player as unknown as { emit: (event: string, ...args: unknown[]) => void }).emit(
      event,
      session,
    );
  const session = (zoneId: number, extra: Record<string, unknown> = {}) => ({
    zoneId,
    state: 'playing',
    source: 'spotify-connect',
    playbackSource: { kind: 'url', url: 'http://example/own.flac' },
    metadata: { title: 'Planet Techno', artist: '', album: '', ...extra },
  });
  try {
    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One' });
    zoneManager.handleCommand(MEMBER, 'pause');
    assert.deepEqual(stub.calls, [`${MEMBER}:hold`]);

    // The room's own music, put aside while it plays the group's, comes back to life and runs
    // through its play, pause, resume and stop.
    const own = repo.get(MEMBER)!.ownMusic!.player as unknown as { emit: (event: string, ...args: unknown[]) => void };
    for (const event of ['started', 'paused', 'resumed', 'stopped']) {
      own.emit(event, session(MEMBER));
    }
    // And the group's music, which the room plays, goes through the leader.
    emit(MEMBER, 'started', session(LEADER));
    assert.deepEqual(stub.calls, [`${MEMBER}:hold`, `${LEADER}:play`], 'none of it reached the member speaker');
    assert.ok(stub.held.has(MEMBER), 'which is still held');
    assert.equal(repo.get(MEMBER)!.activeOutput, null);

    // An alert is still heard in the room: it plays on a music of the room's own.
    const alerts = zoneManager as unknown as {
      stepOutForAlert: (zoneId: number) => void;
      stepBackAfterAlert: (zoneId: number) => void;
    };
    alerts.stepOutForAlert(MEMBER);
    emit(MEMBER, 'started', session(MEMBER, { isAlert: true }));
    assert.equal(stub.calls.at(-1), `${MEMBER}:play`, 'an alert plays on the member speaker');
    alerts.stepBackAfterAlert(MEMBER);
    assert.equal(repo.get(MEMBER)!.music, repo.get(LEADER)!.music, 'and the room plays the group\'s music again');

    // The leader drives its own speaker as before.
    stub.calls.length = 0;
    emit(LEADER, 'started', session(LEADER));
    emit(LEADER, 'paused', session(LEADER));
    assert.deepEqual(stub.calls, [`${LEADER}:play`, `${LEADER}:pause`]);

    // Out of the group the room's own playback is its own again.
    groupTracker.removeGroupByLeader(LEADER);
    stub.calls.length = 0;
    emit(MEMBER, 'started', session(MEMBER));
    assert.deepEqual(stub.calls, [`${MEMBER}:play`]);
  } finally {
    proto.play = realPlay;
    groupTracker.removeGroupByLeader(LEADER);
    stub.restore();
  }
});

type ZoneRepoView = {
  zoneRepo: { get: (id: number) => import('../src/application/zones/internal/zoneTypes').ZoneContext | undefined };
};

const queueRows = (...rows: Array<[string, string]>) =>
  rows.map(([unique_id, title]) => ({ audiopath: `spotify:track:${unique_id}`, title, unique_id })) as never;

test("a room that joins a group plays the group's music, and its own again once it leaves (#538)", async () => {
  const CARRIER = 61;
  const ROOM = 62;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(CARRIER, 'Kitchen'), createZoneConfig(ROOM, 'Living')], { spotify: {} });
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  repo.get(ROOM)!.queueController.setItems(queueRows(['own1', 'Own']), 0);
  try {
    assert.ok(groupManager.join(ROOM, CARRIER).ok);
    assert.equal(repo.get(ROOM)!.music, repo.get(CARRIER)!.music, 'one music for the group');
    assert.equal(zoneManager.musicCarrierOf(ROOM), CARRIER);

    // What is in the queue of either room is the group's.
    repo.get(CARRIER)!.queueController.setItems(queueRows(['g1', 'Group']), 0);
    assert.equal(repo.get(ROOM)!.queueController.current()?.unique_id, 'g1');

    assert.ok(groupManager.leave(ROOM).ok);
    assert.notEqual(repo.get(ROOM)!.music, repo.get(CARRIER)!.music);
    assert.equal(repo.get(ROOM)!.queueController.current()?.unique_id, 'own1', 'its own queue is back');
    assert.equal(zoneManager.getState(ROOM)?.title, 'Own', 'and shown');
    assert.equal(repo.get(CARRIER)!.queueController.current()?.unique_id, 'g1', 'the group keeps its music');
    assert.equal(zoneManager.musicCarrierOf(ROOM), ROOM);
  } finally {
    groupTracker.removeGroupByLeader(CARRIER);
  }
});

test("a command in a room of a group is the group's, but the room's volume and stop are its own (#538)", async () => {
  const CARRIER = 63;
  const ROOM = 64;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(CARRIER, 'Kitchen'), createZoneConfig(ROOM, 'Living')], { spotify: {} });
  assert.ok(groupManager.join(ROOM, CARRIER).ok);
  const spy = spyZonePlayback(zoneManager);
  try {
    zoneManager.handleCommand(ROOM, 'next');
    zoneManager.handleCommand(ROOM, 'pause');
    zoneManager.handleCommand(ROOM, 'position', '30');
    zoneManager.handleCommand(ROOM, 'volume', '40');
    await zoneManager.playContent(ROOM, 'spotify:track:abc', 'serviceplay');
    assert.deepEqual(spy.calls, [
      `${CARRIER}:next`,
      `${CARRIER}:pause`,
      `${CARRIER}:position(30)`,
      `${ROOM}:volume(40)`,
      `${CARRIER}:playContent(spotify:track:abc,serviceplay)`,
    ]);

    // A grouped command reaches the carrying room by itself; the room's copy is not sent twice.
    spy.calls.length = 0;
    zoneManager.handleCommand(ROOM, 'next', undefined, { groupedTargets: [CARRIER, ROOM] });
    assert.deepEqual(spy.calls, []);
  } finally {
    spy.restore();
  }
  try {
    // A stop in the room is the room's: it leaves the group, which plays on.
    zoneManager.handleCommand(ROOM, 'stop');
    assert.equal(groupTracker.getGroupByZone(ROOM), undefined, 'the room is out');
    assert.equal(zoneManager.musicCarrierOf(ROOM), ROOM, 'with music of its own');
    assert.equal(zoneManager.getState(ROOM)?.mode, 'stop');
  } finally {
    groupTracker.removeGroupByLeader(CARRIER);
  }
});

test("a stop in the room carrying a group's music takes that room out too; a grouped stop stops the group (#538)", async () => {
  const FIRST = 68;
  const SECOND = 69;
  const THIRD = 70;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll(
    [createZoneConfig(FIRST, 'Kitchen'), createZoneConfig(SECOND, 'Living'), createZoneConfig(THIRD, 'Study')],
    { spotify: {} },
  );
  zoneManager.setGroupLeaveHook((zoneId) => groupManager.removeMember(zoneId));
  assert.ok(groupManager.join(SECOND, FIRST).ok);
  assert.ok(groupManager.join(THIRD, FIRST).ok);
  assert.equal(zoneManager.musicCarrierOf(THIRD), FIRST);
  const spy = spyZonePlayback(zoneManager);
  try {
    // A grouped stop reaches every room: the group's music stops, and nobody leaves.
    for (const zoneId of [FIRST, SECOND, THIRD]) {
      zoneManager.handleCommand(zoneId, 'stop', undefined, { groupedTargets: [FIRST, SECOND, THIRD] });
    }
    assert.deepEqual(spy.calls, [`${FIRST}:stop`]);
    assert.deepEqual(groupTracker.getGroupByZone(FIRST)?.members, [FIRST, SECOND, THIRD]);

    // A stop in the room carrying the music is that room leaving, as in any other.
    spy.calls.length = 0;
    zoneManager.handleCommand(FIRST, 'stop');
    assert.equal(groupTracker.getGroupByZone(FIRST), undefined, 'the room is out');
    assert.deepEqual(groupTracker.getGroupByZone(SECOND)?.members, [SECOND, THIRD]);
    assert.equal(zoneManager.musicCarrierOf(THIRD), SECOND, 'the music goes on in another room');
    assert.equal(zoneManager.getState(FIRST)?.mode, 'stop');
    assert.ok(!spy.calls.some((call) => call.startsWith(`${SECOND}:`) || call.startsWith(`${THIRD}:`)), 'the group is not stopped');
  } finally {
    spy.restore();
    groupTracker.removeGroupByLeader(SECOND);
    groupTracker.removeGroupByLeader(FIRST);
  }
});

test("the room carrying a group's music can leave, and the music goes on in the group (#538)", async () => {
  const FIRST = 65;
  const SECOND = 66;
  const THIRD = 67;
  const { zoneManager, groupManager, groupTracker, audioManager } = await getZoneHarness();
  await zoneManager.replaceAll(
    [createZoneConfig(FIRST, 'Kitchen'), createZoneConfig(SECOND, 'Living'), createZoneConfig(THIRD, 'Study')],
    { spotify: {} },
  );
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  assert.ok(groupManager.join(SECOND, FIRST).ok);
  assert.ok(groupManager.join(THIRD, FIRST).ok);
  const music = repo.get(FIRST)!.music;
  music.queueController.setItems(queueRows(['g1', 'Group']), 0);

  // The music plays, and the room taking it over has its outputs start the session as it is.
  const played: string[] = [];
  repo.get(SECOND)!.outputs.push({
    type: 'probe',
    play: async (session: { zoneId?: number } | null) => void played.push(`play:${session ? 'session' : 'none'}`),
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
  } as never);
  const realGetSession = audioManager.getSession.bind(audioManager);
  audioManager.getSession = ((key: number) =>
    key === music.key
      ? ({ state: 'playing', playbackSource: { kind: 'url', url: 'http://example/g1.flac' } } as never)
      : realGetSession(key as never)) as typeof audioManager.getSession;
  try {
    assert.ok(groupManager.leave(FIRST).ok);
    assert.equal(music.room, SECOND, 'carried by the next room');
    assert.equal(groupTracker.getGroupByZone(SECOND)?.leader, SECOND);
    assert.deepEqual(groupTracker.getGroupByZone(SECOND)?.members, [SECOND, THIRD]);
    assert.equal(repo.get(THIRD)!.music, music, 'the group keeps its music');
    assert.equal(repo.get(SECOND)!.queueController.current()?.unique_id, 'g1');
    assert.deepEqual(played, ['play:session']);

    // The room that left plays a music of its own, under a key that is no room's.
    const own = repo.get(FIRST)!.music;
    assert.notEqual(own, music);
    assert.ok(own.key !== FIRST && own.key > 0, 'a key of its own');
    assert.equal(audioManager.keyOfRoom(FIRST), own.key);
    assert.equal(audioManager.roomOfKey(own.key), FIRST);
    assert.equal(audioManager.keyOfRoom(THIRD), music.key, 'the group still plays under its key');
    assert.equal(audioManager.roomOfKey(music.key), SECOND);

    // The last room left keeps the music.
    assert.ok(groupManager.leave(SECOND).ok);
    assert.equal(groupTracker.getGroupByZone(THIRD), undefined);
    assert.equal(repo.get(THIRD)!.music, music, 'the last room keeps it');
    assert.equal(music.room, THIRD);
    assert.notEqual(repo.get(SECOND)!.music, music);
  } finally {
    audioManager.getSession = realGetSession;
    groupTracker.removeGroupByLeader(SECOND);
    groupTracker.removeGroupByLeader(THIRD);
  }
});

test("a group's Spotify music plays on from the room it came in through after that room leaves (#538)", async () => {
  // Played from the Spotify app on the first room, joined by the second, and the first taken out:
  // the second played on for a moment and went silent, as the first room's stop let go of its
  // Spotify run, the one feeding the group's music. Pause and play started it again.
  const FIRST = 71;
  const SECOND = 72;
  const { zoneManager, groupManager, groupTracker, audioManager } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(FIRST, 'Living'), createZoneConfig(SECOND, 'Kitchen')], { spotify: {} });
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  const music = repo.get(FIRST)!.music;
  music.inputMode = 'spotify';
  music.activeInput = 'spotify';
  zoneManager.applyPatch(FIRST, { mode: 'play', audiopath: 'spotify:track:abc', title: 'Song' });
  assert.ok(groupManager.join(SECOND, FIRST).ok);
  zoneManager.applyPatch(SECOND, { mode: 'play', audiopath: 'spotify:track:abc', title: 'Song' });

  const inputs = (zoneManager as any).inputsPort;
  const real = { stop: inputs.stopSpotifySession, command: inputs.playerCommand };
  const spotify: string[] = [];
  inputs.stopSpotifySession = (zoneId: number, reason: string) => void spotify.push(`${zoneId}:${reason}`);
  inputs.playerCommand = async (zoneId: number, command: string) => {
    spotify.push(`${zoneId}:${command}`);
    return true;
  };
  const realGetSession = audioManager.getSession.bind(audioManager);
  audioManager.getSession = ((key: number) =>
    key === music.key
      ? ({ state: 'playing', playbackSource: { kind: 'pipe', path: 'spotify' } } as never)
      : realGetSession(key as never)) as typeof audioManager.getSession;
  try {
    assert.ok(groupManager.leave(FIRST).ok);
    assert.equal(music.room, SECOND, 'the second room carries the music');
    assert.equal(music.inputRoom, FIRST, 'which still comes in through the first');
    assert.deepEqual(spotify, [], "the first room's Spotify run is left alone");

    // The music is steered where it comes in, and lets go of it there once it is stopped.
    zoneManager.handleCommand(SECOND, 'pause');
    assert.deepEqual(spotify, [`${FIRST}:pause`]);
    spotify.length = 0;
    zoneManager.handleCommand(SECOND, 'stop');
    assert.deepEqual(spotify, [`${FIRST}:zone_stopped`]);
    assert.equal(music.inputRoom, undefined);
  } finally {
    inputs.stopSpotifySession = real.stop;
    inputs.playerCommand = real.command;
    audioManager.getSession = realGetSession;
    groupTracker.removeGroupByLeader(SECOND);
    groupTracker.removeGroupByLeader(FIRST);
  }
});

test("a group's Spotify track from the queue plays on from the room it came in through after that room leaves (#538)", async () => {
  // As above, with the track picked in sonn: Soloist plays it on a run of the room's own, the room
  // has no input mode, and the run went quiet once the room was taken out.
  const FIRST = 73;
  const SECOND = 74;
  const { zoneManager, groupManager, groupTracker, audioManager } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(FIRST, 'Kitchen'), createZoneConfig(SECOND, 'Living')], { spotify: {} });
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  const music = repo.get(FIRST)!.music;
  music.queueController.setItems(queueRows(['abc', 'Song']), 0);
  zoneManager.applyPatch(FIRST, { mode: 'play', audiopath: 'spotify:track:abc', title: 'Song' });
  assert.ok(groupManager.join(SECOND, FIRST).ok);
  zoneManager.applyPatch(SECOND, { mode: 'play', audiopath: 'spotify:track:abc', title: 'Song' });

  const inputs = (zoneManager as any).inputsPort;
  const real = inputs.stopSpotifySession;
  const stops: string[] = [];
  inputs.stopSpotifySession = (zoneId: number, reason: string) => void stops.push(`${zoneId}:${reason}`);
  const realGetSession = audioManager.getSession.bind(audioManager);
  audioManager.getSession = ((key: number) =>
    key === music.key
      ? ({ state: 'playing', playbackSource: { kind: 'pipe', path: 'spotify' } } as never)
      : realGetSession(key as never)) as typeof audioManager.getSession;
  try {
    assert.ok(groupManager.leave(FIRST).ok);
    assert.equal(music.room, SECOND);
    assert.equal(music.inputRoom, FIRST);
    assert.deepEqual(stops, [], "the first room's run is left alone");
  } finally {
    inputs.stopSpotifySession = real;
    audioManager.getSession = realGetSession;
    groupTracker.removeGroupByLeader(SECOND);
    groupTracker.removeGroupByLeader(FIRST);
  }
});

test("each room of a group keeps its own volume, the master volume setting them one by one (#538)", async () => {
  // Volume went through the music's player, which tells the room that carries the music: a volume
  // set in another room of the group landed on that one. With the master volume setting both
  // rooms, their speakers took each other's levels in turn, back and forth without end.
  const FIRST = 75;
  const SECOND = 76;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(FIRST, 'Kitchen'), createZoneConfig(SECOND, 'Living')], { spotify: {} });
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  const heard: Record<number, number[]> = { [FIRST]: [], [SECOND]: [] };
  for (const id of [FIRST, SECOND]) {
    repo.get(id)!.outputs.push({ type: 'probe', setVolume: (level: number) => void heard[id]!.push(level) } as never);
  }
  zoneManager.applyPatch(FIRST, { mode: 'play', audiopath: 'library:track:1', title: 'Song' });
  try {
    assert.ok(groupManager.join(SECOND, FIRST).ok);
    assert.equal(repo.get(SECOND)!.music, repo.get(FIRST)!.music, 'the rooms share one music');
    heard[FIRST] = [];
    heard[SECOND] = [];

    zoneManager.handleCommand(FIRST, 'volume_set', '20');
    zoneManager.handleCommand(SECOND, 'volume_set', '40');

    assert.equal(zoneManager.getZoneState(FIRST)?.volume, 20);
    assert.equal(zoneManager.getZoneState(SECOND)?.volume, 40);
    assert.deepEqual(heard, { [FIRST]: [20], [SECOND]: [40] }, "each room's speaker takes its own room's level");
  } finally {
    groupTracker.removeGroupByLeader(FIRST);
    groupTracker.removeGroupByLeader(SECOND);
  }
});

test("a room that no protocol of the group reaches plays the group's music on its own outputs (#538)", async () => {
  const CARRIER = 68;
  const ROOM = 69;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(CARRIER, 'Kitchen'), createZoneConfig(ROOM, 'Living')], { spotify: {} });
  const zm = zoneManager as unknown as ZoneRepoView & {
    getTechnicalSnapshot: (id: number) => unknown;
    supportsNativeGrouping: (id: number) => boolean;
    playbackCoordinator: {
      dispatchOutputs: (ctx: unknown, outputs: unknown[], action: string, payload: unknown) => void;
    };
  };
  const real = {
    snapshot: zm.getTechnicalSnapshot,
    native: zm.supportsNativeGrouping,
  };
  const protocol: Record<number, string> = { [CARRIER]: 'dlna', [ROOM]: 'dlna' };
  let native = false;
  zm.getTechnicalSnapshot = (id: number) => ({ activeOutput: null, transports: [protocol[id]] });
  zm.supportsNativeGrouping = () => native;
  const heard: string[] = [];
  const probe = (type: string) =>
    ({
      type,
      play: async () => void heard.push('play'),
      pause: async () => void heard.push('pause'),
      resume: async () => void heard.push('resume'),
      stop: async () => void heard.push('stop'),
    }) as never;
  const carrier = zm.zoneRepo.get(CARRIER)!;
  const room = zm.zoneRepo.get(ROOM)!;
  room.outputs.push(probe('dlna'));
  const session = { state: 'playing', playbackSource: { kind: 'url', url: 'http://example/g.flac' } };
  const fed = () => zoneManager.roomsPlayingOnOwnOutputs(carrier).map((ctx) => ctx.id);
  try {
    assert.ok(groupManager.join(ROOM, CARRIER).ok);
    // A protocol that cannot group: the room plays the music itself, and hears what the group does.
    assert.deepEqual(fed(), [ROOM]);
    zm.playbackCoordinator.dispatchOutputs(carrier, carrier.outputs, 'play', session);
    zm.playbackCoordinator.dispatchOutputs(carrier, carrier.outputs, 'pause', session);
    zm.playbackCoordinator.dispatchOutputs(carrier, carrier.outputs, 'resume', session);
    assert.deepEqual(heard, ['play', 'pause', 'resume']);

    // One that groups its speakers itself hears it through the carrying room's protocol.
    native = true;
    assert.deepEqual(fed(), []);

    // A room on another protocol plays along too, whatever the protocols can do themselves.
    protocol[ROOM] = 'airplay';
    assert.deepEqual(fed(), [ROOM]);
    assert.deepEqual(zoneManager.roomsPlayingOnOwnOutputs(room), [], 'only for the room carrying the music');
  } finally {
    zm.getTechnicalSnapshot = real.snapshot;
    zm.supportsNativeGrouping = real.native;
    groupTracker.removeGroupByLeader(CARRIER);
  }
});

test('a squeezelite room that comes to drive its group leaves the start to the group resync (#538)', async () => {
  const LEADER = 57;
  const MEMBER = 58;
  const { zoneManager, groupTracker } = await setUpSqueezeliteGroup(LEADER, MEMBER, 'group-538s');
  const repo = (zoneManager as unknown as ZoneRepoView).zoneRepo;
  const output = repo.get(MEMBER)!.outputs.find((candidate) => candidate.type === 'squeezelite')!;
  // The harness's group controller plays no sync groups; this one has the two players in one.
  const group = (output as unknown as { ports: { squeezeliteGroup: { isSyncGroup: (id: number) => boolean } } })
    .ports.squeezeliteGroup;
  const realIsSyncGroup = group.isSyncGroup;
  group.isSyncGroup = (zoneId) => (groupTracker.getGroupByZone(zoneId)?.members.length ?? 0) >= 2;
  try {
    // Every player of the group plays the group's stream again as the group changes; a start of
    // its own would have them all flush once more.
    assert.equal(await output.carryGroup!(LEADER), true);
    groupTracker.removeGroupByLeader(LEADER);
    assert.equal(await output.carryGroup!(LEADER), false, 'alone it starts the music itself');
  } finally {
    group.isSyncGroup = realIsSyncGroup;
    groupTracker.removeGroupByLeader(LEADER);
  }
});

test('the players of a Loxone fixed group follow the leader the app drives (#434)', async () => {
  // The Loxone app sends every command for a fixed group to its first player only; the
  // other players hear nothing from it. They play along through the same group following a
  // dynamic group uses.
  const LEADER = 14;
  const MEMBER = 15;
  const harness = await getZoneHarness();
  const { zoneManager, groupManager, groupTracker } = harness;
  await zoneManager.replaceAll([createZoneConfig(LEADER, 'Living'), createZoneConfig(MEMBER, 'Kitchen')], {
    spotify: {},
  });
  try {
    zoneManager.applyPatch(LEADER, { volume: 40 });
    zoneManager.applyPatch(MEMBER, { volume: 20 });
    groupManager.reconcileFixedGroups([
      { id: '2197102c-0107-dfc5-ffff4decce15e82a', leader: LEADER, members: [LEADER, MEMBER] },
    ]);
    assert.equal(groupTracker.getGroupByZone(MEMBER)?.source, 'fixed');
    assert.deepEqual(zoneManager.getGroupMembership(MEMBER), {
      id: '2197102c-0107-dfc5-ffff4decce15e82a',
      kind: 'fixed',
      members: [LEADER, MEMBER].sort((x, y) => x - y),
      origin: LEADER,
      volume: 30,
    });

    zoneManager.applyPatch(LEADER, { mode: 'play', title: 'One', artist: 'Someone' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'play', 'the member plays with the leader');
    assert.equal(zoneManager.getState(MEMBER)?.title, 'One', 'and shows what the group plays');

    zoneManager.applyPatch(LEADER, { mode: 'pause' });
    assert.equal(zoneManager.getState(MEMBER)?.mode, 'pause');

    // The leader's own volume stays the leader's: the member keeps its level, so the
    // two rooms keep the balance they were set to.
    zoneManager.applyPatch(LEADER, { volume: 60 });
    assert.equal(zoneManager.getState(MEMBER)?.volume, 20);
  } finally {
    groupManager.reconcileFixedGroups([]);
  }
  assert.equal(groupTracker.getGroupByZone(MEMBER), undefined, 'gone once the config no longer has it');
});

test('an item picked in the queue of a fixed group player plays through the group\'s music (#524, #430)', async () => {
  // After a restart a fixed group plays through its first player again. A Spotify track picked
  // again on the other player is a pick in the group's queue, which the group plays; picked as the
  // player's own, its speaker joined the first player's, which played nothing.
  const FIRST = 33;
  const SECOND = 34;
  const { zoneManager, groupManager, groupTracker } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(FIRST, 'Guest WC'), createZoneConfig(SECOND, 'Living')], {
    spotify: {},
  });
  const spy = spyZonePlayback(zoneManager);
  try {
    groupManager.reconcileFixedGroups([
      { id: 'fixed-524', leader: FIRST, members: [FIRST, SECOND] },
    ]);
    assert.equal(zoneManager.musicCarrierOf(SECOND), FIRST);

    zoneManager.handleCommand(SECOND, 'queueplaycurrent');
    await zoneManager.playContent(SECOND, 'spotify:track:abc', 'serviceplay');
    assert.deepEqual(spy.calls, [`${FIRST}:queueplaycurrent`, `${FIRST}:playContent(spotify:track:abc,serviceplay)`]);
    assert.equal(groupTracker.getGroupByZone(SECOND)?.leader, FIRST, 'nothing is handed over, and nothing stopped');
  } finally {
    spy.restore();
    groupManager.reconcileFixedGroups([]);
  }
});

test('a zone asked to play counts as starting until its session starts or the request is cleared', () => {
  const { AudioManager } = require('../src/application/playback/audioManager') as typeof import('../src/application/playback/audioManager');
  const { ZoneAudioPreferences } = require('../src/application/playback/ZoneAudioPreferences') as typeof import('../src/application/playback/ZoneAudioPreferences');
  const manager = new AudioManager(makePlaybackServiceFake(), {
    notifyOutputError: () => {},
    notifyOutputState: () => {},
    notifySourceDuration: () => {},
  }, new ZoneAudioPreferences());
  assert.equal(manager.hasOwnSession(zoneSessionKey(7)), false);
  manager.markPlayRequest(zoneSessionKey(7), { uri: 'spotify:track:x', type: 'serviceplay' });
  assert.equal(manager.hasOwnSession(zoneSessionKey(7)), true);
  assert.equal(manager.hasOwnSession(zoneSessionKey(8)), false);
  manager.clearPlayRequest(zoneSessionKey(7));
  assert.equal(manager.hasOwnSession(zoneSessionKey(7)), false);
});

test("a BluOS player's preset goes to the player, never to sonn's queue", async () => {
  const { zoneManager } = await getZoneHarness();
  await zoneManager.replaceAll([createZoneConfig(32, 'Office')], { spotify: {} });
  const presets: number[] = [];
  const playback: BluOsZonePlayback = {
    playerName: () => 'NAD M10',
    acceptsPlayback: () => true,
    presets: async () => [],
    playPreset: async (id) => void presets.push(id),
    playStream: async () => undefined,
    pauseStream: async () => undefined,
    resumeStream: async () => undefined,
    stopStream: async () => undefined,
  };
  const unregister = HARNESS_BLUOS_PLAYBACKS.register(32, playback);
  try {
    await zoneManager.playContent(32, 'bluos:preset:32:2', 'serviceplay');
    assert.deepEqual(presets, [2]);
    assert.equal(zoneManager.getQueue(32, 0, 50).items.length, 0);

    // Another room's preset is refused, and nothing is played anywhere.
    await zoneManager.playContent(32, 'bluos:preset:5:2', 'serviceplay');
    assert.deepEqual(presets, [2]);
    assert.equal(zoneManager.getState(32)?.mode, 'stop');
  } finally {
    unregister();
  }
});

test('group join/leave emits audio sync payloads', async () => {
  const harness = await getZoneHarness();
  const {
    zoneManager,
    setNotifier,
    noopNotifier,
    airplayGroupController,
    noopAirplayGroupController,
    groupTracker,
  } = harness;

  const audioSyncEvents: Array<any> = [];
  const syncCalls: number[] = [];
  const stopCalls: Array<{ leader: number; members: number[] }> = [];

  const notifier: NotifierPort = {
    ...noopNotifier,
    notifyAudioSyncEvent: (payload) => audioSyncEvents.push(payload),
  };
  setNotifier(notifier);
  Object.assign(airplayGroupController, {
    ...noopAirplayGroupController,
    syncCurrentGroup: async (leaderId: number) => {
      syncCalls.push(leaderId);
    },
    stopGroupMembers: async (leaderId: number, members: number[]) => {
      stopCalls.push({ leader: leaderId, members });
    },
  });

  await zoneManager.replaceAll([createZoneConfig(1, 'Living'), createZoneConfig(2, 'Kitchen')], {
    spotify: {},
  });

  const { upsertGroup, removeGroupByLeader, getGroupByLeader } = groupTracker;
  upsertGroup({
    leader: 1,
    members: [2],
    id: 'group-1',
    source: 'manual',
  });

  assert.equal(getGroupByLeader(1)?.members.length, 2);
  assert.ok(syncCalls.includes(1));
  const createdPayload = audioSyncEvents.at(-1)?.[0];
  assert.ok(createdPayload);
  assert.equal(createdPayload.group, 'group-1');
  assert.equal(createdPayload.players.length, 2);

  removeGroupByLeader(1);
  assert.ok(stopCalls.some((call) => call.leader === 1));
  const removedPayload = audioSyncEvents.at(-1)?.[0];
  assert.equal(removedPayload.players.length, 0);

  Object.assign(airplayGroupController, noopAirplayGroupController);
  setNotifier(noopNotifier);
});

test('a member that leaves its group shows its own queue again (#409)', async () => {
  // After the group was dissolved the member went on showing the leader's last track, although
  // play on it restores the queue it had before it joined.
  const harness = await getZoneHarness();
  const { zoneManager, groupTracker } = harness;
  await zoneManager.replaceAll([createZoneConfig(41, 'Kitchen'), createZoneConfig(42, 'Utility')], {
    spotify: {},
  });
  const ctx = (zoneManager as any).zoneRepo.get(42);
  ctx.queueController.setItems(
    [
      { audiopath: 'spotify:track:own-1', unique_id: 'own-1', title: 'Own One', artist: 'B', album: 'List B' },
      { audiopath: 'spotify:track:own-2', unique_id: 'own-2', title: 'Own Two', artist: 'B', album: 'List B' },
    ],
    1,
  );

  groupTracker.upsertGroup({ leader: 41, members: [42], id: 'g-409', source: 'manual' });
  zoneManager.applyPatch(41, { title: 'Group Track', artist: 'A', album: 'List A', audiopath: 'spotify:track:a' });
  assert.equal(zoneManager.getState(42)?.title, 'Group Track', 'the member mirrors its leader');

  groupTracker.removeGroupByLeader(41);
  const member = zoneManager.getState(42);
  assert.equal(member?.title, 'Own Two');
  assert.equal(member?.album, 'List B');
  assert.equal(member?.audiopath, 'spotify:track:own-2');
  assert.equal(member?.qindex, 1);
  assert.equal(zoneManager.getState(41)?.title, 'Group Track', 'the leader keeps its own');
});

test('output routing switches active output and stops previous', () => {
  const { dispatchOutputs } = require('../src/application/zones/services/outputOrchestrator') as typeof import('../src/application/zones/services/outputOrchestrator');

  const calls: { sendspin: string[]; dlna: string[] } = { sendspin: [], dlna: [] };
  const makeOutput = (type: 'sendspin' | 'dlna', ready: boolean) => ({
    type,
    isReady: () => ready,
    play: () => {
      calls[type].push('play');
    },
    pause: () => {
      calls[type].push('pause');
    },
    resume: () => {
      calls[type].push('resume');
    },
    stop: () => {
      calls[type].push('stop');
    },
    dispose: () => undefined,
  });

  const sendspin = makeOutput('sendspin', true);
  const dlna = makeOutput('dlna', false);

  const ctx = {
    id: 1,
    name: 'Living',
    config: createZoneConfig(1, 'Living'),
    activeInput: null,
    activeOutput: 'dlna',
    activeOutputTypes: new Set<string>(['dlna']),
  } as any;

  const session = {
    zoneId: 1,
    source: 'queue',
    playbackSource: { kind: 'file', path: '/tmp/fake.wav' },
  } as unknown as PlaybackSession;

  const { createLogger } = require('../src/shared/logging/logger') as typeof import('../src/shared/logging/logger');
  const log = createLogger('Test', 'OutputRouting');
  const noopOutputError = () => undefined;
  dispatchOutputs(ctx, [sendspin, dlna], 'play', session, log, noopOutputError);

  assert.equal(ctx.activeOutput, 'sendspin');
  assert.equal(calls.dlna.filter((entry) => entry === 'stop').length, 1);
  assert.equal(calls.sendspin.filter((entry) => entry === 'play').length, 1);
});

test('favorites/recents recover from missing and corrupt JSON', async () => {
  await withTempCwd(async () => {
    const favoritesStore = freshRequire<typeof import('../src/application/zones/favorites/favoritesStore')>(
      '../src/application/zones/favorites/favoritesStore',
    );
    const recentsStore = freshRequire<typeof import('../src/application/zones/recents/recentsStore')>(
      '../src/application/zones/recents/recentsStore',
    );

    const missingFavorites = await favoritesStore.loadFavorites(1);
    const missingRecents = await recentsStore.loadRecents(1);
    assert.equal(missingFavorites.items.length, 0);
    assert.equal(missingRecents.items.length, 0);

    await fs.mkdir(path.join(process.cwd(), 'data', 'favorites'), { recursive: true });
    await fs.mkdir(path.join(process.cwd(), 'data', 'recents'), { recursive: true });
    await fs.writeFile(path.join(process.cwd(), 'data', 'favorites', '1.json'), '{not-json');
    await fs.writeFile(path.join(process.cwd(), 'data', 'recents', '1.json'), '{not-json');

    const corruptFavorites = await favoritesStore.loadFavorites(1);
    const corruptRecents = await recentsStore.loadRecents(1);
    assert.equal(corruptFavorites.items.length, 0);
    assert.equal(corruptRecents.items.length, 0);
  });
});

test('config loads defaults and ignores env overrides', async () => {
  await withTempCwd(async () => {
    const originalEnv = process.env.AUDIOSERVER_IP;
    process.env.AUDIOSERVER_IP = '203.0.113.123';
    try {
      const configRepositoryModule = freshRequire<typeof import('../src/application/config/configRepository')>(
        '../src/application/config/configRepository',
      );
      const configAdapterModule = freshRequire<typeof import('../src/adapters/config/ConfigAdapter')>(
        '../src/adapters/config/ConfigAdapter',
      );
      const storage = new StorageAdapter();
      const configRepository = new configRepositoryModule.ConfigRepository(storage);
      const configPort = new configAdapterModule.ConfigAdapter(configRepository);
      const cfg = await configPort.load();
      assert.ok(Array.isArray(cfg.zones));
      assert.equal(cfg.zones.length, 0);
      assert.equal(cfg.system.adminHttp.enabled, true);
      // AirPlay used to be a global input toggle; it is per-zone now
      // (`ZoneAirplayConfig`), so there is deliberately no `inputs.airplay`
      // default to assert. Only line-in remains a global input.
      assert.ok(Array.isArray(cfg.inputs?.lineIn?.inputs));
      assert.deepEqual(cfg.content.tts?.provider, { type: 'internal' });
      assert.notEqual(cfg.system.audioserver.ip, '203.0.113.123');
      assert.equal('alertPreDelayMs' in cfg.system.audioserver, false);

      await fs.writeFile(path.join(process.cwd(), 'data', 'config.json'), '{bad-json');
      const next = await configPort.load();
      assert.equal(next.zones.length, 0);
      assert.equal('alertPreDelayMs' in next.system.audioserver, false);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.AUDIOSERVER_IP;
      } else {
        process.env.AUDIOSERVER_IP = originalEnv;
      }
    }
  });
});

test('config repository serializes concurrent updates', async () => {
  await withTempCwd(async () => {
    const configRepositoryModule = freshRequire<typeof import('../src/application/config/configRepository')>(
      '../src/application/config/configRepository',
    );
    const storage = new StorageAdapter();
    const repo = new configRepositoryModule.ConfigRepository(storage);
    await repo.load();

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        repo.update((cfg) => {
          cfg.system.miniserver.serial = `ms-${idx}`;
        }),
      ),
    );

    const cfg = repo.get();
    assert.ok(typeof cfg.system.miniserver.serial === 'string');
    assert.ok(cfg.system.miniserver.serial.startsWith('ms-'));
    const onDisk = JSON.parse(
      await fs.readFile(path.join(process.cwd(), 'data', 'config.json'), 'utf-8'),
    );
    assert.ok(typeof onDisk.system?.miniserver?.serial === 'string');
  });
});

/**
 * A test that awaits something which never settles does not fail — the event loop
 * simply drains and Node exits 0 mid-run, reporting success for every test that
 * never got to run. That silently hid the last 63 tests of this suite for a while
 * (a stubbed ffmpeg spawn that only exits when killed). These two guards make that
 * failure mode loud: a per-test timeout turns a stuck await into one failing test,
 * and the completion flag turns an early exit into a non-zero exit code.
 */
const TEST_TIMEOUT_MS = 30_000;
let runCompleted = false;

process.on('exit', (code) => {
  if (!runCompleted && code === 0) {
    console.error(
      '\nnot ok - test run exited before completing: a test is awaiting something that never settles',
    );
    process.exitCode = 1;
  }
});

async function withTimeout(name: string, fn: TestFn): Promise<void> {
  // Arm the watchdog *before* invoking the test. Some tests swap out
  // `global.setTimeout` to capture the delays their subject schedules, and a
  // watchdog created inside that window would be recorded as one of them.
  let reject!: (error: Error) => void;
  const tripped = new Promise<never>((_resolve, rej) => {
    reject = rej;
  });
  const timer = setTimeout(
    () => reject(new Error(`test timed out after ${TEST_TIMEOUT_MS} ms: ${name}`)),
    TEST_TIMEOUT_MS,
  );
  try {
    await Promise.race([Promise.resolve(fn()), tripped]);
  } finally {
    clearTimeout(timer);
  }
}

/*
 * When tests/supervise.ts started us there is an IPC channel on fd 3. Announcing
 * each test before it runs is the only way a crash that kills this process — a
 * native addon's segfault, say — can still be attributed to a test: no handler
 * here survives a signal, but the parent has the last breadcrumb. Unref the
 * channel so it does not hold the event loop open, which would turn the
 * never-settles failure above into a hang instead of an early exit.
 */
process.channel?.unref();
const announce = process.send
  ? (index: number, name: string) => {
      process.send?.({ type: 'test:start', index, name, total: tests.length });
    }
  : () => {};

async function run(): Promise<void> {
  let failures = 0;
  for (const [index, { name, fn }] of tests.entries()) {
    try {
      announce(index, name);
      await withTimeout(name, fn);
      console.log(`ok - ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`not ok - ${name}`);
      console.error(error);
    }
  }
  childProcess.spawn = originalSpawn;
  if (zoneHarnessPromise) {
    const harness = await zoneHarnessPromise;
    await harness.cleanup();
  }
  console.log(`\n# ${tests.length - failures}/${tests.length} passed`);
  runCompleted = true;
  if (failures > 0) {
    process.exitCode = 1;
  }

  /*
   * The opposite failure mode to the guards above: a test that leaves a repeating timer or an open
   * socket behind keeps the loop alive after the last result is in, and the run never ends. That is
   * worse in CI than a failing test — `npm test` sits there until the job's own timeout hours later,
   * with a green summary already printed. The verdict is complete at this point, so say it and go.
   * The write callback fires once stdout has drained, so a piped or redirected summary is not cut off.
   */
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

void run();
