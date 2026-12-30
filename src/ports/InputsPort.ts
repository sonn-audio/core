import type { PlaybackSource } from '@/ports/EngineTypes';
import type { PlaybackMetadata, CoverArtPayload } from '@/ports/types/playback';
import type { ZoneConfig, GlobalSpotifyConfig } from '@/domain/config/types';
import type { ZonePlayer } from '@/ports/types/zonePlayer';

export type InputStreamOptions = {
  flow?: boolean;
  parentAudiopath?: string;
  startItem?: string;
  startIndex?: number;
  metadata?: PlaybackMetadata;
  zoneConfig?: ZoneConfig;
};

export type InputStreamResult = {
  playbackSource: PlaybackSource | null;
  outputOnly?: boolean;
};

export type AirplayRemoteCommand =
  | 'Play'
  | 'Pause'
  | 'PlayPause'
  | 'Stop'
  | 'Next'
  | 'Previous'
  | 'ToggleMute';

export type LineInControlCommand =
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'activate'
  | 'deactivate';

/**
 * What an input tells a zone about playback.
 *
 * Nothing here is protocol-specific: AirPlay, the DLNA renderer input, Bluetooth and Spotify all
 * say the same things about a session they have taken over. The controllers below are this plus
 * whatever their own protocol can additionally report.
 */
export type InputPlaybackController = {
  startPlayback(
    zoneId: number,
    label: string,
    source: PlaybackSource,
    metadata?: PlaybackMetadata,
  ): void;
  updateMetadata(zoneId: number, metadata: Partial<PlaybackMetadata>): void;
  updateCover(zoneId: number, cover?: CoverArtPayload): string | void;
  updateVolume(zoneId: number, volume: number): void;
  updateTiming(zoneId: number, elapsed: number, duration: number): void;
  pausePlayback(zoneId: number): void;
  resumePlayback(zoneId: number): void;
  stopPlayback(zoneId: number): void;
};

export type AirplayController = InputPlaybackController;

/**
 * A transport instruction for a zone, arriving from somewhere other than the zone itself.
 *
 * `stop` is the odd one out: it is not a button anyone pressed but Spotify moving the account to
 * another device, which leaves this room with nothing playing whether it admits it or not.
 */
export type SpotifyTransportCommand = 'pause' | 'resume' | 'next' | 'previous' | 'stop';

/**
 * One track of a queue this server did not build.
 *
 * Deliberately the plain facts about a track rather than a `QueueItem`: turning these into the
 * queue's own shape is the application's business, and an input adapter has no way to know what
 * that shape wants.
 */
export type SpotifyQueueTrack = {
  uri: string;
  /** The queue's own handle on this entry, which a track appearing twice does not share. */
  uid?: string;
  title?: string;
  artist?: string;
  album?: string;
  coverUrl?: string;
  durationSec?: number;
};

export type SpotifyConnectController = InputPlaybackController & {
  /**
   * A transport button pressed on the Spotify app, for a zone this server is driving.
   *
   * The app shows whatever the room is playing and offers its own buttons for it, so those are
   * often the ones nearest to hand. They mean exactly what the zone's own buttons mean and are
   * routed the same way — this is not the app taking the zone over.
   */
  transport(zoneId: number, command: SpotifyTransportCommand): void;
  /**
   * The queue as the Spotify app has it, for a zone the app is driving.
   *
   * Only while the app owns the zone: it is a mirror of someone else's list, and applying it to a
   * queue this server built would replace what the listener chose here.
   */
  updateQueue(zoneId: number, tracks: SpotifyQueueTrack[], currentIndex: number): void;
  /**
   * Shuffle and repeat as the Spotify app has them, for a zone the app is driving.
   *
   * State to show, not a request to reorder anything: the queue is a mirror, and Spotify's own
   * order arrives through {@link updateQueue}.
   */
  updateModes?(zoneId: number, modes: { shuffle: boolean; repeat: 'off' | 'all' | 'one' }): void;
  /**
   * The slider in the Spotify app, for a backend that leaves the audio alone.
   *
   * Separate from {@link InputPlaybackController.updateVolume} because the two mean different
   * things. That one reports a level the source has already applied to what it hands over, so the
   * zone only has to show it. This one is a request: Soloist runs at full scale and never
   * attenuates, so the level has touched nothing yet and belongs on the zone's own volume, applied
   * where every other client's volume is applied.
   */
  zoneVolume(zoneId: number, level: number): void;
  /**
   * What the room is at, for a device that has only just signed in.
   *
   * The other direction of {@link zoneVolume}, and there for the same reason: a Connect device
   * carries a level of its own and shows it in the Spotify app whether or not anybody is playing
   * through it. The moment its daemon signs in, nothing has happened to report — so there is a
   * level to be read rather than one to be handed over.
   *
   * `null` for a zone this server does not have.
   */
  currentZoneVolume(zoneId: number): number | null;
  /**
   * Whether the zone is still playing the stream this input handed it.
   *
   * A zone can let go of that stream without the input hearing of it: a speaker that closes its
   * connection ends the session, and the zone goes by what the speaker reports from then on. An
   * input that keeps a stream for as long as it believes the room is listening needs this to see
   * that the room has stopped.
   */
  playsStream?(zoneId: number, stream: NodeJS.ReadableStream): boolean;
};

export type MusicAssistantInputHandlers = {
  startPlayback?: (zoneId: number, label: string, source: PlaybackSource, metadata?: PlaybackMetadata) => void;
  stopPlayback?: (zoneId: number) => void;
  updateVolume?: (zoneId: number, volume: number) => void;
  updateMetadata?: (zoneId: number, metadata: Partial<PlaybackMetadata>) => void;
  updateTiming?: (zoneId: number, elapsed: number, duration: number) => void;
};

export type MusicAssistantSwitchAwayHandlers = {
  onSwitchAway?: (zoneId: number) => void;
};

export interface InputsPort {
  configureAirplay(controller: AirplayController): void;
  setAirplayPlayerResolver(resolver: (zoneId: number) => ZonePlayer | null): void;
  syncAirplayZones(zones: ZoneConfig[]): void;
  renameAirplayZone(zoneId: number, name: string): Promise<void>;
  shutdownAirplay(): Promise<void>;
  configureDlna(controller: AirplayController): void;
  syncDlnaZones(zones: ZoneConfig[]): void;
  shutdownDlna(): void;
  configureBluetooth(controller: AirplayController): void;
  syncBluetoothZones(zones: ZoneConfig[]): void;
  shutdownBluetooth(): void;
  configureBeolink(controller: InputPlaybackController): void;
  syncBeolinkZones(zones: ZoneConfig[]): void;
  /** Has the B&O product a room goes along with do something. */
  controlBeolink(zoneId: number, command: 'play' | 'pause' | 'next' | 'previous'): void;
  /** Takes the room out of the B&O group it goes along with. */
  leaveBeolink(zoneId: number): void;
  configureSpotify(controller: SpotifyConnectController): void;
  syncSpotifyZones(zones: ZoneConfig[], spotifyConfig?: GlobalSpotifyConfig | null): void;
  renameSpotifyZone(zoneId: number, name: string): Promise<void>;
  shutdownSpotify(): Promise<void>;
  configureMusicAssistant(
    handlers?: MusicAssistantInputHandlers,
    switchAwayHandlers?: MusicAssistantSwitchAwayHandlers,
  ): void;
  syncMusicAssistantZones(zones: ZoneConfig[]): Promise<void>;
  shutdownMusicAssistant(): void;
  getMusicAssistantProviderId(): string;
  startStreamForAudiopath(
    zoneId: number,
    zoneName: string,
    audiopath: string,
    options?: InputStreamOptions,
  ): Promise<InputStreamResult>;
  getPlaybackSourceForUri(
    zoneId: number,
    uri: string,
    seekPositionMs?: number,
    accountId?: string,
  ): Promise<PlaybackSource | null>;
  /** Warm the next track's playback source ahead of time (gapless prefetch). Best-effort. */
  prefetchPlaybackSourceForUri(zoneId: number, uri: string, accountId?: string): Promise<void>;
  /**
   * Play the next Spotify track of the zone's own queue on in the stream the zone is hearing, as
   * soon as the current one has played out. Settles with how long the stream went without audio
   * in between, or null when the next track will start the ordinary way instead.
   */
  lineUpSpotifyTrack(zoneId: number, uri: string, accountId?: string): Promise<{ gapMs: number } | null>;
  /** Forget a Spotify line-up that is no longer wanted. */
  dropSpotifyLineUp(zoneId: number): void;
  getPlaybackSource(zoneId: number): PlaybackSource | null;
  stopAirplaySession(zoneId: number, reason?: string): void;
  /**
   * Reattach the zone's running AirPlay session after something else used the zone.
   * False when the sender is no longer there.
   */
  resumeAirplaySession(zoneId: number): boolean;
  stopSpotifySession(zoneId: number, reason?: string): void;
  /**
   * Move the Spotify track the zone is playing from its own queue, in the run that plays it. False
   * when there is no such run, or it would not take the seek now: the track is then started again
   * at the position instead.
   */
  seekSpotifyTrack(zoneId: number, positionMs: number): boolean;
  /**
   * Whether a run still holds the Spotify track the zone plays from its own queue. A paused run
   * gives up after a while, and the track is then started again where it was paused.
   */
  holdsSpotifyTrack(zoneId: number): boolean;
  switchAway(zoneId: number): Promise<void>;
  remoteControl(zoneId: number, command: AirplayRemoteCommand): void;
  remoteVolume(zoneId: number, volumePercent: number): void;
  /**
   * Tell the Spotify app what level a zone is at, so its slider follows the room.
   *
   * Sent for every zone volume change and ignored unless Spotify is what that zone is playing —
   * the input service is the only thing that knows, and it answers for itself.
   */
  spotifyVolume(zoneId: number, volumePercent: number): void;
  playerCommand(zoneId: number, command: string, args?: Record<string, unknown>): Promise<boolean>;
  /** Has the zone play a line-in, as when it is chosen. */
  requestLineInStart(zoneId: number, inputId: string): void;
  requestLineInStop(inputId: string): void;
  /** Whether the command went to something that can act on it; a plain jack takes none. */
  requestLineInControl(inputId: string, command: LineInControlCommand): boolean;
  /** Whether a line-in is set up as a device that takes commands; a turntable is not. */
  isLineInControllable(inputId: string): boolean;
}
