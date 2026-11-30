import { AudioType, RepeatMode } from '@/domain/zones/enums';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { ZoneTransportCapabilities } from '@/application/zones/playback/transportCapabilities';
import {
  countsNoPosition,
  deriveTransportCapabilities,
  estimatePositionSeconds,
  isIdle,
  resolvePlayerUrl,
  trackSignature,
  type BluOsPlayback,
  type BluOsRepeat,
  type BluOsStatus,
} from '@/shared/bluos/bluosStatus';

/**
 * What a BluOS zone shows, from the player's last `/Status`. Pure: the controller hands in the
 * reading, when it arrived and the time now.
 *
 * Every patch is complete — it states every field the zone shows — so the controller can send it
 * again at any time and a field another part of sonn wrote meanwhile (a queue restored at start, a
 * "Playback unavailable" after a refused favourite) is put back to what the player reports.
 *
 * See `docs/bluos.md`.
 */

export type BluOsZoneStateContext = {
  /** The player's origin (`http://host:port`), to resolve the artwork it names by path. */
  origin: string;
  /** The zone's own source name, which sonn shows when nothing plays (`stateHelpers`). */
  sourceMac: string;
  receivedAtMs: number;
  nowMs: number;
  /**
   * When sonn first saw what plays now, while the player counts no position (`countsNoPosition`):
   * the zone counts the time itself from there, as sonn's own playback does. Null otherwise.
   */
  listeningSinceMs?: number | null;
};

/** What the zone shows while the player cannot be read. sonn's own wording for an unreachable output. */
export const BLUOS_OFFLINE_TITLE = 'Output unavailable';

/**
 * How long a passing "paused, no title" between two tracks is held back (AirPlay: about ten seconds
 * after a skip). Past this the reading is shown as it is: the sender really paused.
 */
export const BLUOS_TRACK_CHANGE_HOLD_MS = 15_000;

/** `connecting` and `unknown` say nothing about the mode yet: the zone keeps the one it has. */
const MODE: Readonly<Record<BluOsPlayback, ZoneState['mode'] | null>> = {
  playing: 'play',
  paused: 'pause',
  stopped: 'stop',
  connecting: null,
  unknown: null,
};

const REPEAT: Readonly<Record<BluOsRepeat, number>> = {
  off: RepeatMode.NoRepeat,
  queue: RepeatMode.Queue,
  track: RepeatMode.Track,
};

export function bluOsZonePatch(status: BluOsStatus, context: BluOsZoneStateContext): Partial<ZoneState> {
  const patch: Partial<ZoneState> = {
    power: 'on',
    clientState: 'on',
    audiopath: '',
    station: '',
    ...volumePatch(status),
  };
  const mode = MODE[status.playback];
  if (mode) {
    patch.mode = mode;
  }
  if (isIdle(status)) {
    return {
      ...patch,
      mode: 'stop',
      audiotype: AudioType.File,
      sourceName: context.sourceMac,
      title: '',
      artist: '',
      album: '',
      coverurl: '',
      time: 0,
      duration: 0,
      plshuffle: 0,
      plrepeat: RepeatMode.NoRepeat,
    };
  }
  const capabilities = deriveTransportCapabilities(status);
  const position =
    context.listeningSinceMs != null && countsNoPosition(status)
      ? Math.max(0, (context.nowMs - context.listeningSinceMs) / 1000)
      : estimatePositionSeconds(status, context.receivedAtMs, context.nowMs);
  return {
    ...patch,
    audiotype: audioTypeOf(status),
    sourceName: status.serviceName.trim() || status.service.trim() || 'BluOS',
    // API 2.1: the three lines are what a three-line display must show, not name/artist/album.
    title: status.title1.trim(),
    artist: status.title2.trim(),
    album: status.title3.trim(),
    coverurl: resolvePlayerUrl(status.image ?? status.stationImage, context.origin) ?? '',
    time: position === null ? 0 : Math.max(0, Math.floor(position)),
    duration: status.totlen ?? 0,
    // Shuffle and repeat belong to the play queue; for a stream they mean nothing (API 2.1).
    plshuffle: capabilities.usesQueue && status.shuffle === true ? 1 : 0,
    plrepeat: capabilities.usesQueue && status.repeat ? REPEAT[status.repeat] : RepeatMode.NoRepeat,
  };
}

/**
 * What plays, for the time a zone counts itself (`listeningSinceMs`): the player's stream, or its
 * track when it names no stream. A volume step or the next song on the same stream is no new start.
 */
export function bluOsListeningKey(status: BluOsStatus): string {
  return [status.service, status.streamUrl ?? trackSignature(status)].join('\u0001');
}

/**
 * The player plays sonn's own stream: what plays is sonn's to say (its title, cover, position),
 * and the player would only name a URL. The room's level stays the player's.
 */
export function bluOsOwnStreamPatch(status: BluOsStatus): Partial<ZoneState> {
  return volumePatch(status);
}

/** The player cannot be read: its last reading is not presented as what it does now. */
export function bluOsOfflinePatch(sourceMac: string): Partial<ZoneState> {
  return {
    mode: 'stop',
    power: 'on',
    clientState: 'on',
    audiopath: '',
    audiotype: AudioType.File,
    sourceName: sourceMac,
    title: BLUOS_OFFLINE_TITLE,
    artist: '',
    album: '',
    station: '',
    coverurl: '',
    time: 0,
    duration: 0,
  };
}

/**
 * What the zone's transport controls will do on this reading, for the client's capability mask.
 * Loxone has one flag for next and previous: it is set when either is possible, and the one the
 * source lacks is refused (and consumed) when pressed. Nothing to read: nothing offered.
 */
export function bluOsTransportCapabilities(status: BluOsStatus | null): ZoneTransportCapabilities {
  if (!status) {
    return { skip: false, seek: false, shuffle: false, repeat: false };
  }
  const capabilities = deriveTransportCapabilities(status);
  return {
    skip: capabilities.skip || capabilities.back,
    seek: capabilities.seek,
    shuffle: capabilities.shuffle,
    repeat: capabilities.repeat,
  };
}

/**
 * True when `next` is the gap between two tracks of what `shown` was playing: the same service,
 * paused, with no title. AirPlay reports exactly that for about ten seconds after a skip.
 */
export function isTrackChangeGap(shown: BluOsStatus | null, next: BluOsStatus): boolean {
  return (
    shown !== null &&
    shown.playback === 'playing' &&
    next.playback === 'paused' &&
    next.title1.trim() === '' &&
    next.service !== '' &&
    next.service === shown.service
  );
}

function volumePatch(status: BluOsStatus): Partial<ZoneState> {
  const { volume } = status;
  if (volume.muted) {
    // As sonn shows its own mute (`handleMute`): level 0 and the flag. The level unmuting returns
    // to stays on the player.
    return { volume: 0, muted: true };
  }
  if (volume.fixed || volume.percent === null) {
    // A fixed level is not a level the zone can show or move.
    return {};
  }
  return { volume: volume.percent, muted: false };
}

/**
 * The kind of source, from the service id. Compared, never shown (API: `service` "is not a value
 * for displaying"). Inputs are not told apart yet: what a player reports for one has not been observed.
 */
function audioTypeOf(status: BluOsStatus): AudioType {
  const service = status.service.trim().toLowerCase();
  if (service === 'airplay') return AudioType.AirPlay;
  if (service === 'spotify') return AudioType.Spotify;
  if (status.serviceType.trim() === 'RadioService') return AudioType.Radio;
  return AudioType.File;
}
