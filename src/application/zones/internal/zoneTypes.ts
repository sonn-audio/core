import type { ZoneConfig } from '@/domain/config/types';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { PlaybackQueueNavigator } from '@/application/playback/PlaybackQueueNavigator';
import type { InputAdapter } from '@/application/playback/inputAdapter';
import type { SpotifyInputAdapter } from '@/application/playback/adapters/SpotifyInputAdapter';
import type { ZoneOutput } from '@/ports/OutputsTypes';
import type { ZonePlayer } from '@/application/playback/zonePlayer';
import type { QueueItem } from '@/ports/types/queueTypes';
import type { SessionKey } from '@/ports/types/SessionKey';

export type { QueueItem } from '@/ports/types/queueTypes';

export type QueueAuthority =
  | 'local'
  | 'spotify'
  | 'musicassistant'
  | 'applemusic'
  | 'deezer'
  | 'tidal'
  | 'amazonmusic'
  | 'ytmusic'
  | 'youtube'
  | 'soundcloud'
  | 'subsonic'
  | 'jellyfin'
  | 'airplay'
  | `external:${string}`;

export interface QueueState {
  items: QueueItem[];
  shuffle: boolean;
  repeat: number;
  currentIndex: number;
  authority: QueueAuthority;
}

export interface AlertSnapshot {
  mode: ZoneState['mode'];
  inputMode: ZoneContext['inputMode'];
  activeOutput: string | null;
  activeOutputTypes: Set<string>;
  volume: number;
  queue: QueueState;
  statePatch: Partial<ZoneState>;
}

export interface ActiveAlertState {
  type: string;
  title: string;
  url: string;
  /**
   * Duration (seconds) to expose to Loxone clients for progress/UI.
   * This is intentionally separate from `durationMs`, which may include stop margins.
   */
  reportedDurationSec?: number;
  durationMs?: number;
  stopTimer?: NodeJS.Timeout;
  /**
   * Pending announcement-volume change, waiting for the alert's first audible
   * sample. The room only reaches the alert level once the output has played
   * out what it still had buffered, and that buffer holds the previous source.
   */
  volumeTimer?: NodeJS.Timeout;
  snapshot: AlertSnapshot;
}

/**
 * The fields of a zone that are its music rather than its room: what plays, from where, and how
 * far along. A room plays its own music, or the music of the group it is in; these fields of a
 * `ZoneContext` read and write the music the room plays now (`MusicContext`).
 */
export const MUSIC_FIELDS = [
  'queue',
  'queueController',
  'player',
  'inputAdapter',
  'spotifyAdapter',
  'metadata',
  'inputMode',
  'activeInput',
  'lastPositionUpdateAt',
  'lastPositionValue',
  'lastPlaybackErrorAt',
  'lastPlaybackErrorReason',
  'playerActive',
  'queueHeld',
  'yieldCount',
  'stopCount',
  'pauseCount',
  'pauseStands',
] as const satisfies ReadonlyArray<keyof ZoneContext>;

export type MusicField = (typeof MUSIC_FIELDS)[number];

/**
 * A music: a queue, a player and the input that feeds it, with a session of its own in the engine.
 *
 * Every room starts with one of its own. A group plays one music: the rooms in it read and steer
 * that one, and a room that leaves gets a music of its own again while the group plays on. The
 * music plays through `room`, the room whose outputs carry it, and is set up with that room's
 * settings.
 */
export type MusicContext = Pick<ZoneContext, MusicField> & {
  /** The key of its session in the engine, which its stream urls carry. */
  key: SessionKey;
  /** The room it plays through now. */
  room: number;
  /**
   * The room whose input feeds it, when that is not `room`: a Spotify run, an AirPlay or DLNA
   * receiver is a room's, and stays where the music came in when another room carries it on. So
   * pausing, skipping or stopping the music reaches that input, and the room it came in through
   * leaves it alone when it stops on its own. A room's input feeds one music at a time.
   */
  inputRoom?: number;
};

export interface ZoneContext {
  id: number;
  /** The music this room plays: its own, or its group's. The music fields below read it. */
  music: MusicContext;
  /**
   * The room's own music, stopped, while it plays its group's: what it shows and plays again
   * once it is out of the group (#409). Absent when it plays its own.
   */
  ownMusic?: MusicContext;
  name: string;
  sourceMac: string;
  config: ZoneConfig;
  state: ZoneState;
  queue: QueueState;
  queueController: PlaybackQueueNavigator;
  inputAdapter: InputAdapter;
  spotifyAdapter: SpotifyInputAdapter;
  metadata: Record<string, unknown>;
  outputs: ZoneOutput[];
  player: ZonePlayer;
  outputTimingActive: boolean;
  /**
   * How far this zone's room is behind the server, in ms, measured from what the
   * output last reported about its own playback position.
   *
   * Only some outputs can state a buffer figure up front, so the ones that report
   * where they are are asked the same question the other way round: the gap between
   * the server's clock and theirs is the audio still in flight. Undefined until an
   * output has said something recent enough to trust.
   */
  outputPlayoutLagMs?: number;
  /** When `outputPlayoutLagMs` was last measured (epoch ms). */
  outputPlayoutLagAt?: number;
  lastOutputTimingAt: number;
  /**
   * Throttle zone state broadcasts so Loxone clients aren't hammered.
   */
  lastZoneBroadcastAt: number;
  /**
   * Throttle player position updates to keep state/metadata churn reasonable.
   */
  lastPositionUpdateAt: number;
  lastPositionValue: number;
  lastPlaybackErrorAt: number;
  lastPlaybackErrorReason?: string;
  /**
   * The level to hand back when this zone is unmuted. Runtime bookkeeping rather
   * than state: no consumer needs it, and after a restart a zone comes up unmuted
   * anyway. Absent when the zone was already silent when it was muted, in which
   * case unmute goes to the configured default instead of back to silence.
   */
  volumeBeforeMute?: number;
  activeOutputTypes: Set<string>;
  /**
   * Single-output slot for the zone; only this output should receive play/pause/stop/metadata/volume.
   */
  activeOutput: string | null;
  activeInput: string | null;
  /**
   * Throttle metadata dispatch so outputs do not get spammed with time-only updates.
   */
  lastMetadataDispatchAt: number;
  /**
   * Explicit input mode so commands/volume can be gated consistently.
   * queue: local queue/streams, spotify: Spotify Connect, airplay: AirPlay input,
   * musicassistant: MA stream proxy, linein: PCM ingest input, bluetooth: a phone in the room,
   * beolink: a B&O product the room goes along with
   */
  inputMode:
    | 'queue'
    | 'spotify'
    | 'airplay'
    | 'musicassistant'
    | 'linein'
    | 'dlna'
    | 'bluetooth'
    | 'beolink'
    | 'alert'
    | null;
  alert?: ActiveAlertState;
  /**
   * Pending pause-time volume reset (resetVolumeOnPause). Held long enough
   * that the receiver buffer has drained and any pre-play volume adjustment
   * gets a chance to override it; cancelled on play/resume/stop and on user
   * volume changes during the window.
   */
  resetVolumeTimer?: NodeJS.Timeout;
  /**
   * Is the zone's own player between a start and a stop?
   *
   * The zone *state* cannot answer this: an output that runs dry echoes STOPPED back into
   * `state.mode`, so a zone stepping from one queue track to the next reads as stopped for as long
   * as the gap lasts. This flag follows the player instead — `ZonePlayer.stop()` is the only thing
   * that clears it, and a queue advance never calls it — so a start can tell "the zone was off"
   * apart from "the previous track just finished" (#322).
   *
   * Undefined on a zone that has not played yet, which is a cold start and is treated as one.
   */
  playerActive?: boolean;

  /**
   * Start the next playback at the level the zone already carries, not at the zone default.
   *
   * Set by a gentle wake (#392): the fade-in already owns the level, and a start that put the
   * zone default on the outputs would be the one loud second the fade exists to avoid.
   * One-shot -- `onPlayerStarted` consumes it -- so it cannot leak into the next cold start.
   */
  startAtCurrentVolume?: boolean;

  /**
   * Set when the speaker went to a source of its own (#452). The queue is kept, but nothing
   * advances it until somebody asks for this zone's music again: a play, a queue step, a row
   * picked, new content. The end of a track never clears it.
   */
  queueHeld?: boolean;

  /**
   * Bumped each time the zone gives its speaker up. A start that was still resolving its source
   * then gives up instead of taking the speaker back (#452).
   */
  yieldCount?: number;

  /**
   * Bumped by each stop or off from outside: Loxone, the API, an output. A start still on its way
   * then gives up, and so does a walk past queue items that would not start (#483).
   */
  stopCount?: number;

  /**
   * Bumped by each pause from outside, as `stopCount` is by a stop. A start still on its way when
   * the pause came comes up paused, unless a play or resume came after it: `pauseStands` says
   * whether the last of them was the pause.
   */
  pauseCount?: number;
  pauseStands?: boolean;
}
