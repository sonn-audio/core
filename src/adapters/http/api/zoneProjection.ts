/**
 * Projects the server's zone state onto the public API contract.
 *
 * Its counterpart is `src/adapters/loxone/ws/zoneStateProjection.ts`: both take
 * the same internal state and shape it for one consumer. This one exists even
 * though the internal state is no longer Loxone-shaped, because a public contract
 * wants its own vocabulary regardless — readable enums for the numeric ones
 * (`audiotype` -> `source.kind`), whole seconds, `null` instead of empty-string
 * sentinels, and an opaque `source.id` so nobody comes to depend on the internal
 * form of an audiopath.
 */
import type { ZoneState } from '@/domain/zones/zoneState';
import { AudioType, RepeatMode } from '@/domain/zones/enums';
import { parseServiceNativeAudiopath } from '@/domain/zones/audiopath';
import { isPlaybackErrorTitle } from '@/application/zones/playback/playbackErrors';
import type {
  ApiGroup,
  ApiAudioFormat,
  ApiChanger,
  ApiRecordPlayer,
  ApiPowerState,
  ApiVolumeLimits,
  ApiOutput,
  ApiOutputCapabilities,
  ApiOutputSync,
  ApiPlaybackState,
  ApiRepeatMode,
  ApiSource,
  ApiStation,
  ApiTransport,
  ApiSourceKind,
  ApiZoneSession,
  ApiTrack,
  ApiZoneState,
} from '@/domain/zones/apiTypes';

/**
 * The internal `mode` is already a closed set; anything unexpected reads as stopped.
 * Exported so the admin API's diagnostics route reports playback the same way,
 * rather than shipping the internal spelling to a second consumer.
 */
export function toPlaybackState(mode: ZoneState['mode']): ApiPlaybackState {
  switch (mode) {
    case 'play':
      return 'playing';
    case 'pause':
      return 'paused';
    default:
      return 'stopped';
  }
}

/** Repeat is stored as a `RepeatMode`; 2 is unused. */
function toRepeatMode(plrepeat: number | undefined): ApiRepeatMode {
  switch (plrepeat) {
    case RepeatMode.Queue:
      return 'all';
    case RepeatMode.Track:
      return 'one';
    default:
      return 'off';
  }
}

/**
 * `audiotype` is the closest thing the internal state has to a source category,
 * so it drives the mapping. `File`/`Playlist` collapse into the caller-facing
 * distinction between a single track and a queue-of-tracks source.
 */
function toSourceKind(audiotype: number | undefined): ApiSourceKind {
  switch (audiotype) {
    case AudioType.File:
      return 'track';
    case AudioType.Radio:
      return 'radio';
    case AudioType.Playlist:
      return 'playlist';
    case AudioType.LineIn:
      return 'linein';
    case AudioType.AirPlay:
      return 'airplay';
    case AudioType.Spotify:
      return 'spotify';
    case AudioType.Bluetooth:
      return 'bluetooth';
    default:
      return 'unknown';
  }
}

/**
 * The kind a service-native audiopath states outright — `applemusic:track:…` is a
 * track whatever `audiotype` says. Returns null for anything that does not carry one,
 * leaving `audiotype` as the fallback.
 */
function kindFromAudiopath(audiopath: string): ApiSourceKind | null {
  // Once the title of what is on it is recognized, a line-in has the `audiotype` of a file.
  if (LINEIN_PREFIX.test(audiopath)) {
    return 'linein';
  }
  const parsed = parseServiceNativeAudiopath(audiopath);
  if (!parsed) {
    return null;
  }
  switch (parsed.kind) {
    case 'track':
      return 'track';
    case 'playlist':
      return 'playlist';
    case 'album':
    case 'artist':
      // Neither is a source kind of its own: playing one queues its tracks.
      return 'playlist';
    default:
      return null;
  }
}

function colorsOf(state: ZoneState): ApiTrack['colors'] {
  return state.artworkColors
    ? {
        primary: state.artworkColors.primary,
        accent: state.artworkColors.accent,
        backgroundDark: state.artworkColors.background_dark,
        backgroundLight: state.artworkColors.background_light,
        onDark: state.artworkColors.on_dark,
        onLight: state.artworkColors.on_light,
      }
    : null;
}

/**
 * A zone with nothing loaded still carries empty strings in Loxone's state
 * (the native app has no null), so treat "no title and no artist" as no track.
 */
function toTrack(state: ZoneState): ApiTrack | null {
  // A title equal to the zone's own name is not a title. Playback fills the field with the
  // zone name when a track has no metadata, because the Loxone app must show *something* there
  // — but reporting "Audio Player 1" as a song name is worse than reporting nothing, and it
  // propagated: recents copied it out of the live state and stored it.
  const raw = (state.title ?? '').trim();
  const title = raw && raw === (state.name ?? '').trim() ? '' : (state.title ?? '');
  const artist = state.artist ?? '';
  const album = state.album ?? '';
  if (!title && !artist && !album) {
    // A station that names no song still plays: the station is what is on.
    const station = state.audiotype === AudioType.Radio ? (state.station ?? '').trim() : '';
    return station ? { title: station, artist, album, coverUrl: state.coverurl ?? '', colors: colorsOf(state) } : null;
  }
  // A failure message is not a track. It is written into `title` because the Loxone app has
  // nowhere else to show it, but reporting it here made `if (zone.track)` true for a zone
  // playing nothing — so a UI rendered an error as a song title. It travels as `error`.
  if (playbackError(state)) {
    return null;
  }
  const colors = colorsOf(state);
  return {
    title,
    artist,
    album,
    coverUrl: state.coverurl ?? '',
    ...(state.animatedCoverUrl ? { animatedCoverUrl: state.animatedCoverUrl } : {}),
    colors,
  };
}

/**
 * The failure message a zone is carrying, if any.
 *
 * There is no error field in the internal state: a failed play writes a user-facing title and
 * clears everything else, which is what the Loxone app renders. That combination — stopped,
 * a title, no artist or album, and nothing loaded — is the signature, and it cannot be
 * produced by an actual track.
 *
 * One thing else leaves a lone title on a stopped zone: a speaker that reports its own input.
 * Its state controller writes the input's name as the title, since that is all there is to show,
 * and a television switched off on "Apple TV" was then reported as a failure called "Apple TV".
 * The source's name does not tell the two apart: it is the input's name while the speaker
 * reports it, and the server's own again once the zone was reset, as after a failure. So the
 * title has to be one a failure writes.
 */
function playbackError(state: ZoneState): string | null {
  const title = (state.title ?? '').trim();
  if (!title || state.mode !== 'stop') {
    return null;
  }
  if (!isPlaybackErrorTitle(title)) {
    return null;
  }
  const loaded = (state.audiopath ?? '').trim() || (state.artist ?? '').trim() || (state.album ?? '').trim();
  return loaded ? null : title;
}

/**
 * `station` carries the label for radio, `sourceName` for everything else.
 * The raw `audiopath` is passed through as an opaque id — documented as
 * unparseable, precisely so callers cannot come to depend on its shape.
 *
 * A zone with no audiopath has nothing loaded, and reports no source. Two
 * internal details make that check necessary rather than cosmetic: a fresh zone
 * is seeded with `audiotype: 0` (which means File, not "none"), and its
 * `sourceName` holds the audioserver's MAC as an internal routing tag — the
 * native Loxone app ignores both while idle, so neither was ever user-visible
 * before this API existed. Emitting them would surface a MAC address as a
 * human-readable source name.
 */
function toSource(
  state: ZoneState,
  serviceLabel?: ServiceLabelLookup,
  inputLabel?: InputLabelLookup,
  changer?: ChangerLookup,
  record?: RecordLookup,
  station?: StationLookup,
): ApiSource | null {
  const id = (state.audiopath ?? '').trim();
  if (!id) {
    return null;
  }
  // Prefer the audiopath's own kind: `audiotype` is shaped for the Loxone clients, so a
  // bridged service is reported as Spotify and then downgraded to Playlist whenever the
  // queue is not Spotify-owned — which labels a single Apple Music track a playlist.
  const kind = kindFromAudiopath(id) ?? toSourceKind(state.audiotype);
  if (kind === 'linein') {
    // A line-in identifies itself by the configured input's own id, so what you read here
    // is what `PUT /zones/{id}/input` accepts. The stored audiopath prefixes it and
    // `sourceName` holds the server's MAC — neither is usable by a caller.
    const inputId = id.replace(LINEIN_PREFIX, '');
    const machine = changer?.(inputId);
    const lying = record?.(inputId);
    return {
      kind,
      name: inputLabel?.(inputId) || '',
      id: inputId,
      // Nothing to seek in a live input.
      seekable: false,
      ...(machine ? { changer: machine } : {}),
      ...(lying ? { record: lying } : {}),
    };
  }
  // `sourceName` carries the name the Loxone clients need, and for a bridged service
  // that is the disguise: an Apple Music track reports "Spotify", because Spotify is
  // the only streaming service those clients know. Name the real service here, from the
  // audiopath, which is service-native by then.
  const name =
    kind === 'radio'
      ? state.station || ''
      : serviceLabel?.(id) || withoutRoutingTag(state.sourceName);
  // A live stream has no length, so there is nowhere to seek to. Same rule the
  // Snapcast metadata bridge already applies.
  const seekable = Number.isFinite(state.duration) && state.duration > 0;
  const on = station?.(state.id);
  return { kind, name, id, seekable, ...(on ? { station: on } : {}) };
}

/** How a state controller marks AirPlay that reached the speaker directly; it names no item. */
const SPEAKER_AIRPLAY = 'airplay://external';

/**
 * The source of a zone whose speaker plays something of its own, or null when the zone plays
 * this server's or nothing.
 *
 * Whether it does is not in `ZoneState`: the state reads the same as for a line-in of ours, and
 * for a television's input it holds no path at all, which made the source null on a zone that
 * said it was playing. It is asked of the zone manager, which knows that nothing of ours runs.
 */
function toSpeakerSource(state: ZoneState, speakerSource?: SpeakerSourceLookup): ApiSource | null {
  const system = speakerSource?.(state.id) ?? null;
  if (!system) {
    return null;
  }
  const id = (state.audiopath ?? '').trim();
  return {
    kind: 'external',
    name: withoutRoutingTag(state.sourceName) || state.station || '',
    // What the speaker names can be handed back to it; what it does not name cannot.
    ...(id && id !== SPEAKER_AIRPLAY ? { id } : {}),
    seekable: Number.isFinite(state.duration) && state.duration > 0,
    system,
  };
}

/** How a selected line-in is stored in `audiopath`; with the slashes once it plays. */
const LINEIN_PREFIX = /^linein:(\/\/)?/;

/** The configured name of an input, so a line-in reports it rather than the server's MAC. */
export type InputLabelLookup = (inputId: string) => string | null;

/** Where the CD changer behind a line-in is, or null for a line-in that is none. */
export type ChangerLookup = (inputId: string) => ApiChanger | null;

/** The record on the turntable behind a line-in, or null for a line-in that is none. */
export type RecordLookup = (inputId: string) => ApiRecordPlayer | null;

/** The station a zone plays, or null when it plays no radio. */
export type StationLookup = (zoneId: number) => ApiStation | null;

/** The speaker system whose own source a zone plays, or null when it plays this server's. */
export type SpeakerSourceLookup = (zoneId: number) => string | null;

/**
 * `sourceName` with the server's internal routing tag removed.
 *
 * For anything with no service to name — a local file — the field holds this audioserver's own
 * MAC, which it uses to route between its parts. The native Loxone app ignores it, so it was
 * never user-visible there; reported here it looked like the source was called `000C290E5497`.
 */
function withoutRoutingTag(sourceName: string | undefined): string {
  const raw = (sourceName ?? '').trim();
  // Twelve hex characters and nothing else is a MAC, not a name anyone chose.
  return /^[0-9a-f]{12}$/i.test(raw) ? '' : raw;
}

/**
 * Which zones play as one, and where the group's music comes from.
 *
 * Read from a lookup rather than from `ZoneState`, because it is not in there. `state.syncedzones`
 * is typed on `ZoneState` and never assigned: the Loxone projection *computes* it per emit from the
 * group tracker and puts it on its own payload.
 *
 * The lookup is the zone manager's, which asks the group tracker, the same authority the Loxone
 * side and the grouping commands use, and the speakers for a group made in their own app.
 */
function toGroup(state: ZoneState, groupLookup?: GroupLookup): ApiGroup | null {
  const group = groupLookup?.(state.id);
  return group && group.members.length > 1 ? { ...group, members: [...group.members] } : null;
}

/** A zone's group, or null/undefined when it plays on its own. */
export type GroupLookup = (zoneId: number) => ApiGroup | null | undefined;

/**
 * The device identity is not in ZoneState — it comes from the zone's output config
 * plus whichever backend tracks connections — so it is passed in rather than derived.
 */
export type OutputDeviceLookup = (zoneId: number) => ApiOutput['device'] | undefined;

/** Which protocol a zone currently plays over; see toOutput. */
export type OutputProtocolLookup = (zoneId: number) => string | null;

/** The configured, user-facing name of the service an audiopath belongs to. */
export type ServiceLabelLookup = (audiopath: string) => string | null;

function toOutput(
  state: ZoneState,
  deviceLookup?: OutputDeviceLookup,
  protocolLookup?: OutputProtocolLookup,
  capabilitiesLookup?: (zoneId: number) => ApiOutputCapabilities | null,
  syncLookup?: (zoneId: number) => ApiOutputSync | null,
): ApiOutput | null {
  // `state.outputProtocol` is only ever filled in by the Loxone notifier at emit time,
  // never stored, so reading it here reported no output at all — even mid-playback.
  // Resolve it the same way that notifier does instead.
  const protocol = protocolLookup?.(state.id) ?? state.outputProtocol;
  if (!protocol) {
    return null;
  }
  const device = deviceLookup?.(state.id);
  const capabilities = capabilitiesLookup?.(state.id) ?? null;
  const output = device ? { protocol, device } : { protocol };
  const withCapabilities = capabilitiesLookup ? { ...output, capabilities } : output;
  // Only present when a lookup was supplied at all: a projection built without one is not
  // claiming the output has no clock, it simply was not asked.
  return syncLookup ? { ...withCapabilities, sync: syncLookup(state.id) } : withCapabilities;
}

/**
 * Loxone reports position and duration in seconds already, but as floats for
 * position — the API promises whole seconds.
 */
function toWholeSeconds(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value as number)) : 0;
}

export type ZoneProjectionLookups = {
  powerState?: (zoneId: number) => ApiPowerState | null;
  device?: OutputDeviceLookup;
  outputProtocol?: OutputProtocolLookup;
  outputCapabilities?: (zoneId: number) => ApiOutputCapabilities | null;
  /** How the output is timed against its device; null for protocols with no clock agreement. */
  outputSync?: (zoneId: number) => ApiOutputSync | null;
  /** Which zones play as one. Not in `ZoneState`; see toGroup. */
  group?: GroupLookup;
  serviceLabel?: ServiceLabelLookup;
  /** Names a configured line-in, so `source.name` is its name and not the server's MAC. */
  inputLabel?: InputLabelLookup;
  changer?: ChangerLookup;
  record?: RecordLookup;
  station?: StationLookup;
  /** The speaker system whose own source the zone plays, outside this server; see `toSpeakerSource`. */
  speakerSource?: SpeakerSourceLookup;
  /**
   * What the zone is streaming. Not derivable from `ZoneState` — the format belongs to the
   * engine session, not the zone — so it is passed in like the device and volume lookups.
   */
  streamFormat?: (zoneId: number) => ApiAudioFormat | null;
  /** The room's counters for this run of playback; see `ZoneSessionStats`. */
  session?: (zoneId: number) => ApiZoneSession | null;
  /** Which transport commands do something on the zone now. Not in `ZoneState`: the zone manager knows who answers them. */
  transport?: (zoneId: number) => ApiTransport | null;
  /** Whether the room plays on after its queue. Not in `ZoneState`: it is the room's configuration. */
  autoplay?: (zoneId: number) => boolean | null;
  volumeLimits?: ApiVolumeLimits;
};

export function toApiZoneState(state: ZoneState, lookups: ZoneProjectionLookups = {}): ApiZoneState {
  const error = playbackError(state);
  const transport = lookups.transport?.(state.id) ?? null;
  return {
    id: state.id,
    name: state.name ?? '',
    state: toPlaybackState(state.mode),
    powerState: lookups.powerState?.(state.id) ?? {
      power: state.power === 'on' ? 'on' : 'off',
      target: state.power === 'on' ? 'on' : 'off',
      managed: false,
      idleTimeoutMs: null,
    },
    position: toWholeSeconds(state.time),
    duration: toWholeSeconds(state.duration),
    volume: toWholeSeconds(state.volume),
    volumeLimits: lookups.volumeLimits ?? { max: 100, default: 0, step: 1 },
    muted: state.muted === true,
    repeat: toRepeatMode(state.plrepeat),
    shuffle: Boolean(state.plshuffle),
    // Seeking is `source.seekable`; it is said once.
    ...(transport ? { transport: { skip: transport.skip, shuffle: transport.shuffle, repeat: transport.repeat } } : {}),
    autoplay: lookups.autoplay?.(state.id) === true,
    track: toTrack(state),
    source: toSpeakerSource(state, lookups.speakerSource) ?? toSource(state, lookups.serviceLabel, lookups.inputLabel, lookups.changer, lookups.record, lookups.station),
    group: toGroup(state, lookups.group),
    output: toOutput(
      state,
      lookups.device,
      lookups.outputProtocol,
      lookups.outputCapabilities,
      lookups.outputSync,
    ),
    format: lookups.streamFormat?.(state.id) ?? null,
    session: lookups.session?.(state.id) ?? null,
    // Only present when something went wrong, so `if (zone.error)` is the whole check.
    ...(error ? { error } : {}),
  };
}
