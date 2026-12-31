/**
 * -----------------------------------------------------------------------------
 * The server's own zone contract.
 * -----------------------------------------------------------------------------
 * This is the shape the public API speaks. It is a projection of `ZoneState`, as
 * is the Loxone payload — two consumers, two contracts, one source.
 *
 * Everything here has to be usable by someone who has never seen a Loxone
 * installation: readable strings where the internal state uses Loxone's numeric
 * enums, whole seconds, `null` instead of empty-string sentinels, an opaque
 * `source.id`, and no browse or queue internals.
 *
 * This is the versioned public contract. Keep its names independent from the
 * internal ZoneState and Loxone vocabulary.
 * -----------------------------------------------------------------------------
 */

/** Playback state. Replaces Loxone's `mode`. */
export type ApiPlaybackState = 'playing' | 'paused' | 'stopped';

/** Repeat strategy. Replaces Loxone's numeric `plrepeat`. */
export type ApiRepeatMode = 'off' | 'one' | 'all';

/**
 * Where the audio comes from. Mirrors the categories Loxone's numeric
 * `AudioType` already distinguishes, but as names — so the wire format does not
 * require a lookup table to interpret. `unknown` is the deliberate escape hatch:
 * a new source kind must never make a client fail to parse a zone.
 */
export type ApiSourceKind =
  | 'track'
  | 'radio'
  | 'playlist'
  | 'linein'
  | 'airplay'
  | 'spotify'
  | 'bluetooth'
  /** The speaker plays a source of its own, outside this server; see `ApiSource.system`. */
  | 'external'
  | 'unknown';

/** What is currently playing. `null` when the zone has nothing loaded. */
export interface ApiTrack {
  title: string;
  artist: string;
  album: string;
  /** Absolute URL, or empty string when the zone has no artwork. */
  coverUrl: string;
  animatedCoverUrl?: string;
  /** Colors derived from the cover artwork, or null when not available. */
  colors: ApiArtworkColors | null;
}

export interface ApiArtworkColors {
  primary: [number, number, number];
  accent: [number, number, number];
  backgroundDark: [number, number, number];
  backgroundLight: [number, number, number];
  onDark: [number, number, number];
  onLight: [number, number, number];
}

/** A user-managed playlist in the local library. */
export interface ApiPlaylist {
  /** Opaque playlist container id; hand it back to browse and play. */
  id: string;
  name: string;
  tracks: number;
  coverUrl?: string;
}

/** Which source the current audio came from. `null` when nothing is loaded. */
export interface ApiSource {
  kind: ApiSourceKind;
  /**
   * Whether `PUT /zones/{id}/position` will do anything. False for a live stream,
   * which has no position to seek to — inferring that from `duration === 0` works
   * today but is an assumption the server should not make you repeat.
   */
  seekable: boolean;
  /** Human-readable source label (station name, service name, input name). */
  name: string;
  /**
   * Opaque provider-native identifier. Clients may pass it back to
   * `POST /api/v1/zones/{id}/play` verbatim, but must not parse it — its
   * internal form is service-specific and not part of this contract.
   */
  id?: string;
  /**
   * Only on kind `external`: the speaker system that says what plays (`beolink`, `sonos`,
   * `bluos`, `musicassistant`). The room's speaker is playing something of its own, a
   * television on one of its inputs, say, or music started in the speaker's own app. No
   * stream of this server's runs to it, `format` is null, and `name` is what the speaker
   * calls the source.
   */
  system?: string;
  /** Only on a line-in that is a CD changer: where the machine is. */
  changer?: ApiChanger;
  /** Only on a line-in that is a turntable: the record on it. */
  record?: ApiRecordPlayer;
  /**
   * Only on radio: the station itself. `track` is the song it plays, whose cover then stands in
   * `coverUrl`; without this nothing said what the station looks like.
   */
  station?: ApiStation;
}

export interface ApiStation {
  name: string;
  /** Null for a station without a logo. */
  logoUrl: string | null;
}

/** Both null while it is not known which record lies there; `id` is one of `GET /zones/{id}/records`. */
export interface ApiRecordPlayer {
  id: string | null;
  track: number | null;
  /** Null until a zone has listened for some 40 seconds, and for a record whose turns cannot be heard. */
  speed: ApiPlatterSpeed | null;
  /** The side that is up; null while no pressing of the record is known. */
  side: ApiRecordSide | null;
}

/** The side of a record that plays, and when it has to be turned. */
export interface ApiRecordSide {
  /** Its letter, on over the records of a set. */
  name: string;
  /** Which record of the set it is on, from 1; null for a single record. */
  disc: number | null;
  /** The last song of the side plays. */
  last: boolean;
  /**
   * When its last song ends, in Unix milliseconds. By the lengths the songs have on the album, so good for minutes
   * and not for seconds; null while it is not known how far the song is.
   */
  ends: number | null;
}

/** How fast the platter turns, measured from the sound of the record over the last minute. */
export interface ApiPlatterSpeed {
  /** In turns per minute, to two decimals. */
  rpm: number;
  /** The speed it is meant to have. */
  nominal: 33.33 | 45 | 78;
  /** How far it is off that, in percent; above zero is too fast. */
  deviation: number;
}

/** The week from Monday, the month or the year that is now. */
export type ApiListeningPeriod = 'week' | 'month' | 'year';

export type ApiDayPart = 'night' | 'morning' | 'afternoon' | 'evening';

/** Why something is put forward for now. */
export type ApiForNowReason =
  /** It was left halfway; playing it goes on from there. */
  | { kind: 'unfinished' }
  /** It is often played at this time, or at this time on this weekday (0 is Sunday). */
  | { kind: 'moment'; part: ApiDayPart; weekday?: number }
  /** It was played a lot, and not since. Unix milliseconds. */
  | { kind: 'forgotten'; lastPlayed: number }
  /** It is new here, by someone who is played a lot. */
  | { kind: 'new'; artist: string }
  /** A service puts it forward, and it is by someone who is played a lot. */
  | { kind: 'artist'; artist: string };

export interface ApiForNowItem {
  /** For `POST /zones/{id}/play`. Opaque, as an id is. */
  uri: string;
  title: string;
  artist: string;
  kind: ApiItemKind;
  service: string;
  coverUrl: string | null;
  reason: ApiForNowReason;
}

/** What the house would want to hear now. Empty while it is not known well enough. */
export interface ApiForNow {
  items: ApiForNowItem[];
}

/** What the house listened to. Only music that sounded; rooms that played together count once for the house. */
export interface ApiListening {
  /** False when it is not being kept. What was kept before still stands, until it is cleared. */
  enabled: boolean;
  period: ApiListeningPeriod;
  /** Unix milliseconds of the first thing ever kept; null while nothing is. */
  since: number | null;
  /** The days of the period so far, from `since` when that is later. */
  days: number;
  seconds: number;
  secondsPerDay: number;
  /** Longest first, as the lists below. */
  rooms: Array<{ zoneId: number; name: string; seconds: number }>;
  artists: Array<{ name: string; coverUrl: string | null; seconds: number }>;
  /** `artist` is empty for a record that is nobody's in particular. */
  albums: Array<{ title: string; artist: string; coverUrl: string | null; seconds: number }>;
  /** `name` is the service, the station or the input. */
  sources: Array<{ kind: 'record' | 'cd' | 'linein' | 'radio' | 'library' | 'streaming'; name: string; seconds: number }>;
}

/** A record that was played on a turntable, or a CD that was in a changer. */
export interface ApiRecord {
  id: string;
  album: string;
  /** Empty when none has more than half of its songs. */
  artist: string;
  coverUrl: string | null;
  /** The album at Apple Music, for `/browse` and `/play`; absent without that service. */
  itemId?: string;
  /** Which edition of the album it is, when somebody said so: a mix or a pressing that cannot be recognized. */
  edition?: string;
  /** Absent when it was not played since the listening history began, or that is switched off. */
  played?: ApiRecordPlays;
  /**
   * How far its quiet and its loud passages are apart, in LU (EBU Tech 3342): some 4 for a loud pop
   * record, 15 and more for an orchestra. Absent until ten minutes of it were heard.
   */
  loudnessRange?: number;
  /**
   * In order, `track` counted on over its sides. `duration` in seconds, 0 when it is not known. Of a record of
   * which a pressing is known, `side` is the letter of its side, on over the records of a set, and `place` the
   * number it has there; all of them have one, or none.
   */
  tracks: Array<{ track: number; title: string; artist: string; duration: number; side?: string; place?: number }>;
}

/** From the listening history, over all players. */
export interface ApiRecordPlays {
  /** How many times it was put on; an hour of silence makes it another time. */
  times: number;
  /** When it was last heard, in Unix milliseconds. */
  last: number;
}

/**
 * What a CD changer on a line-in says it does. A `disc` without a `track` is the machine on its way
 * to that disc; both null, it has not told yet.
 */
export interface ApiChanger {
  /** How many discs it holds. */
  discs: number;
  disc: number | null;
  track: number | null;
}

/** What one disc of a changer seems to be, from what was heard of it. */
export interface ApiDisc {
  disc: number;
  album: string;
  /** Empty when its songs are by different artists. */
  artist: string;
  coverUrl: string | null;
  /** In order, and empty until the album is certain. `duration` in seconds, 0 when it is not known. */
  tracks: Array<{ track: number; title: string; artist: string; duration: number }>;
}

/**
 * What a zone's volume will actually accept. Reported so a client can render a slider
 * that matches, instead of discovering the ceiling by writing past it.
 */
export interface ApiVolumeLimits {
  /** Highest volume this zone will go to, 0-100. */
  max: number;
  /** Volume the zone returns to when it powers on. */
  default: number;
  /** How much a single step should move, for remote-style up/down. */
  step: number;
}

/**
 * Where a group comes from, which says what can change it.
 *
 * - `sonn`: made here (this API, the Loxone app, a Sendspin client). Rooms join and leave it.
 * - `fixed`: a Loxone fixed group, configured in Loxone Config. A room can join it, which makes it
 *   a `sonn` group with the fixed group inside; its own rooms cannot leave it.
 * - `speaker`: made in a speaker's own app (Sonos, B&O). Shown as it plays; the speakers own it,
 *   so nothing here changes it.
 */
export type ApiGroupKind = 'sonn' | 'fixed' | 'speaker';

/**
 * Zones playing as one. A group is the music: no room leads it, `id` stays while rooms join and
 * leave, and transport on any of its rooms acts on the group (#538). It has no name.
 */
export interface ApiGroup {
  /** `grp-…` for a group made here, the Loxone uuid for a fixed group, `speaker-…` for one of the speakers'. */
  id: string;
  kind: ApiGroupKind;
  /** Zone ids of its rooms, in ascending order. */
  members: number[];
  /**
   * The room the group's music came from. Only information: the room can leave like any other,
   * and the music plays on in the group. When the group is dissolved the music stays here, if
   * the room is still in it.
   */
  origin: number;
  /** The group's volume: the average of its rooms. Setting it moves every room by the same amount. */
  volume: number;
}

/** How the zone reaches its speakers. */
export interface ApiOutput {
  /** e.g. 'sendspin', 'snapcast', 'googlecast', 'dlna', 'sonos', 'airplay'. */
  protocol: string;
  name?: string;
  /**
   * Which device this zone plays to, when the protocol identifies one.
   *
   * Present whether or not the zone is playing, and whether or not the device is
   * currently reachable, so a caller can map its own devices onto zones from a single
   * read (sonn-audio/core#247). `id` is the protocol's own identifier — for
   * squeezelite the SlimProto MAC, which is what its `-m` is set to.
   */
  device?: {
    id: string | null;
    name: string | null;
    /** Whether the device is connected right now. */
    connected: boolean;
  };
  capabilities?: ApiOutputCapabilities | null;
  /**
   * How this zone's audio is timed against the device, for protocols that can say.
   *
   * Null for outputs that just hand bytes to a renderer and have no clock agreement to report —
   * an absent `sync` means "this protocol cannot answer", not "it is out of sync".
   */
  sync?: ApiOutputSync | null;
}

/**
 * The timing relationship with the device.
 *
 * `state` and `delayMs` are the agreement: the device reports whether it locked onto the shared
 * clock, and `delayMs` is the delay its own chain adds after the audio port — settable, see
 * `PUT /zones/{id}/output/delay`. The rest is the measurement of how well the server is holding
 * its end up, and every one of those is null while nothing is streaming, because they describe a
 * stream in flight.
 *
 * Read `leadMs` against the **band** `[targetLeadMs, targetLeadMs + leadMarginMs]`, not against the
 * target alone. The sender only backpressures at the top of that band, so a healthy stream settles
 * near `targetLeadMs + leadMarginMs` — comparing to the target by itself makes a by-design 100 ms
 * look like 100 ms of trouble. What tells you it is *healthy* is `leadMinMs` — the floor holding at or above the target; a `driftMs` that
 * keeps growing is a timeline slipping rather than one bad moment.
 */
/** Counters for one run of playback in a room. See `ApiZoneState.session`. */
export interface ApiZoneSession {
  /** Unix milliseconds when this run began. */
  startedAt: number;
  tracks: number;
  /** How many of those reached the output untouched. */
  bitPerfect: number;
  formatChanges: number;
  clockResyncs: number;
}

export interface ApiOutputSync {
  /**
   * The device's own verdict on its clock. 'unknown' until it has said; 'external_source' means it
   * switched to its own input and is not playing what this zone sends.
   */
  state: 'synchronized' | 'error' | 'external_source' | 'unknown';
  /**
   * Delay this device's chain adds *after* its audio output, in ms — an amplifier or active speaker.
   *
   * Raising it makes that room play **earlier**, not later: the client subtracts it from every
   * timestamp and so compensates for the delay downstream of it. Use it on a room that arrives late.
   * Positive only. See `PUT /zones/{id}/output/delay`.
   *
   * This is what this server asked for; `deviceDelayMs` is what the device says it has.
   */
  delayMs: number;
  /**
   * The delay the device last declared for itself, or null if it never has.
   *
   * Not a confirmation of `delayMs`. A device applies the command immediately — that is how the
   * protocol works — and does not mention the value until the next state message it sends for some
   * other reason, so this trails every write by design; do not build a "not applied yet" indicator
   * on the difference. It is here because a device can hold a value nobody asked it for, persisted
   * locally for the amplifier it is wired to. Whether it accepts the command at all is answered by
   * its advertised `supported_commands`.
   */
  deviceDelayMs: number | null;
  /** The bottom of the band frames are scheduled in: the least lead the sender allows. */
  targetLeadMs: number;
  /** How far above the target the sender may run before it backpressures. See above. */
  leadMarginMs: number;
  /** The lead achieved on the most recent frame, or null when not streaming. */
  leadMs: number | null;
  /**
   * The lowest lead seen in the last couple of seconds — the floor.
   *
   * The health signal, and deliberately not a spread or a send-interval jitter: the sender bursts
   * frames until the lead reaches the top of its band and then waits, so both of those measure a
   * designed oscillation and read as faults on a perfectly steady stream. While this floor stays at
   * or above `targetLeadMs`, the client always has audio in hand; a floor sinking toward zero is
   * audible as dropouts.
   */
  leadMinMs: number | null;
  /** The modelled timeline against the frame clock; a growing value means slipping. */
  driftMs: number | null;
}

export interface ApiOutputCapabilities {
  formats: Array<{
    codec: string;
    sampleRate: number;
    bitDepth: number;
    channels: number;
  }>;
  roles: string[];
  visualizer: {
    types: string[];
    rateMax: number;
    spectrum: {
      bins: number;
      scale: string;
      fMin: number;
      fMax: number;
    } | null;
  } | null;
}

/**
 * A zone as the public API presents it. This is the payload of
 * `GET /api/v1/zones`, and of every `zone.changed` event.
 */
/**
 * The audio format a zone is streaming.
 *
 * Sendspin already shows its client exactly this, and the admin UI has had it in `tech` all
 * along — but a player built on the public API could not tell a listener what they were
 * hearing. Diagnostics stay out: buffer sizes, restart counts and subscriber drops describe
 * the engine's health, not the audio, and belong in the admin surface.
 */
export interface ApiStreamFormat {
  /** `pcm`, `flac`, `mp3` — the encoding on the wire to the device. */
  codec: string;
  /** Hz, e.g. 44100 or 192000. */
  sampleRate: number;
  /** Bits per sample, e.g. 16 or 24. */
  bitDepth: number | null;
  channels: number;
  /** Bits per second, when known; PCM is derived from its sample format. */
  bitrate: number | null;
  /** True for sample rate above 48 kHz or bit depth above 16 bits. */
  highRes: boolean;
}

/**
 * Every way this server can alter the audio, named.
 *
 * `dspApplied` says *whether* something happened; this says what. Every field is a fact the engine
 * already had — it is produced by the object that builds the ffmpeg command line, from the same inputs,
 * so a stage cannot claim to be absent while its filter is on the command line.
 *
 * All of it is **additive and optional**: a client that ignores `processing` keeps working, and an older
 * server that does not send it is indistinguishable from one whose chain is empty *except* by its
 * absence — which is why the field is `null`-able rather than defaulted to a chain of `false`.
 *
 * Deliberately not here: the zone's volume. That is applied at the device, not in this pipeline, so
 * listing it as processing would claim an alteration this server did not make.
 */
export interface ApiProcessingChain {
  /** The resampler ran: rate, channels or depth changed, or a filter forced the path. */
  resampled: boolean;
  /** Which resampler and how it was configured, when it ran. */
  resampler: { name: string; precision: number; cutoff: number } | null;
  /** The sample depth changed — the source declared one and the output carries another. */
  requantised: boolean;
  /** The channel count changed: a downmix or an upmix. */
  channelsRemapped: boolean;
  /** The output codec re-encodes rather than carrying samples (`aac`, `mp3`, `opus`). */
  reencoded: boolean;
  /** The zone's 10-band equalizer, when any band is off zero. Gains in dB, low band first. */
  equalizer: { bands: number[] } | null;
  /**
   * Gain in dB by origin: the source's own loudness normalisation (Spotify sends one) and the output's
   * fixed trim. Absent when both are zero.
   */
  gainDb: { source: number; output: number } | null;
  /** Pre-delay in ms, for aligning this source against another output. Absent when none. */
  delayMs: number | null;
  /**
   * The dither used where samples lose width — the conversion into a 16-bit output. Null when nothing
   * narrowed, so a `resampled` chain with `dither: null` is a rate change that kept its precision.
   */
  dither: string | null;
  /**
   * Attenuation applied ahead of a boosting equalizer so its boost cannot clip, in dB (negative). This
   * is where the level goes when an EQ preset sounds quieter than the same track without it: exactly the
   * peak of the curve, and no more. Null when the curve needed none.
   */
  headroomDb: number | null;
  /** True while a crossfade is blending, which requantises by definition. */
  crossfading: boolean;
}

/**
 * Which transport commands do something on the zone as it plays now.
 *
 * A command the zone has nobody to pass to is still accepted and then ignored: a queue of someone
 * else's cannot be shuffled here, and a television on one of its inputs has no next. Pause and
 * the volume are not in here; they go to whatever plays.
 */
export interface ApiTransport {
  /** `next` and `previous`. */
  skip: boolean;
  shuffle: boolean;
  repeat: boolean;
}

export interface ApiAudioFormat {
  /** True when a lossless source reaches the output without conversion or DSP. */
  bitPerfect: boolean;
  /** True when this server performs conversion, filtering, gain, delay or re-encoding. */
  dspApplied: boolean;
  source: ApiStreamFormat | null;
  output: ApiStreamFormat | null;
  /** What was done to the audio, stage by stage. Null when the engine cannot say. */
  processing: ApiProcessingChain | null;
}

export interface ApiZoneState {
  id: number;
  name: string;

  state: ApiPlaybackState;
  powerState: ApiPowerState;
  /** Playback position in whole seconds. */
  position: number;
  /** Track length in whole seconds; 0 when open-ended (live radio). */
  duration: number;
  /**
   * Current volume, 0-100 — but see `volumeLimits.max`: a zone can be capped, and a
   * write above the cap lands on the cap rather than where you asked.
   */
  volume: number;
  volumeLimits: ApiVolumeLimits;
  /**
   * Silenced on purpose. A muted zone reports `volume: 0` like any other silent one;
   * this says it will come back to the level it had, which is what a mute button
   * needs to know. Any write that puts the volume above zero clears it.
   */
  muted: boolean;
  repeat: ApiRepeatMode;
  shuffle: boolean;
  /** What `next`, `previous`, `shuffle` and `repeat` will do right now; see `ApiTransport`. */
  transport?: ApiTransport;
  /**
   * Whether the room plays on when its queue runs out: tracks that go with the last one are added
   * behind it. A setting of the room, kept across restarts; false is a queue that ends.
   */
  autoplay: boolean;

  track: ApiTrack | null;
  source: ApiSource | null;
  group: ApiGroup | null;
  output: ApiOutput | null;
  /**
   * What this zone is actually streaming right now, or null when nothing is.
   *
   * The audio as it leaves this server, which is not the same as the file's own format: a
   * zone whose output cannot take 192 kHz gets it resampled, and this reports what the
   * device is really receiving.
   */
  format: ApiAudioFormat | null;
  /**
   * What this room has been doing since the music started, or null when it is not playing.
   *
   * Counters over a *sequence* of states, which is why they are here rather than derivable by a
   * client: a page that opens mid-evening has not seen the track changes it would have to count.
   * A run survives a pause and ends at a stop. See `ZoneSessionStats` for what each one counts and,
   * more to the point, for what is deliberately absent — there is no underrun count, because
   * nothing in this server measures one.
   */
  session?: ApiZoneSession | null;
  /**
   * Why the last thing this zone was asked to play did not play, or absent when nothing
   * went wrong.
   *
   * `POST /play` answers `204` for a uri the server cannot resolve, because resolution is
   * asynchronous — the call is accepted before anything has been looked up. So a failure has
   * to surface here, and it arrives as a `zone.changed` like any other state.
   *
   * Before this the only trace was the failure message sitting in `track.title`, which made
   * `if (zone.track)` — the idle check this contract offers — true for a zone playing nothing,
   * so a UI rendered an error as a song title. It clears on the next successful play.
   */
  error?: string;
}

export interface ApiPowerState {
  /** Last confirmed physical power signal. */
  power: 'on' | 'off';
  /** Desired signal after playback rules and explicit commands are applied. */
  target: 'on' | 'off';
  /** Whether this zone has one or more configured physical power actions. */
  managed: boolean;
  /** Automatic idle timeout before switching off, in milliseconds, or null when unmanaged. */
  idleTimeoutMs: number | null;
}

/**
 * Emitted while a track plays and nothing but the position moved.
 *
 * The only event that is not a whole zone. A `zone.changed` is ~550 bytes and a
 * progress tick fires every second per playing zone, so sending the lot to say the
 * clock advanced costs ten times what it says. Every other change still arrives as a
 * full `zone.changed`, so a client that ignores this type stays correct — it just
 * updates its progress bar a beat later.
 */
export interface ApiZoneProgressEvent {
  type: 'zone.progress';
  id: number;
  /** Seconds into the current track. */
  position: number;
}

/** Emitted whenever a zone's state changes. Carries the full zone, never a patch. */
export interface ApiZoneChangedEvent {
  type: 'zone.changed';
  zone: ApiZoneState;
}

/**
 * Emitted once per connection, before any `zone.changed`, so clients render immediately.
 *
 * Named for what it carries, not for a phase. It used to be `server.ready`, which read as a
 * lifecycle claim and contradicted `/ready` whenever the two disagreed — a server still
 * starting would open a stream by announcing `server.ready`. This event says "here is your
 * state"; `GET /ready` is the only thing that says whether the server is ready.
 */
export interface ApiServerSnapshotEvent {
  type: 'server.snapshot';
  zones: ApiZoneState[];
}

/**
 * A zone's queue changed — someone added, removed, reordered or cleared something.
 *
 * Carries the size, not the queue. A queue is paged and can hold thousands of entries, so
 * putting it in an event that fires on every edit would be the wrong trade; re-read
 * `GET /zones/{id}/queue` for the page you are showing.
 *
 * This exists because without it a client cannot know a queue changed at all — including
 * when *another* client changes it. Our own player worked around that by re-reading after
 * its own edits, which left a second tab stale indefinitely. The Loxone protocol has had
 * this event all along (`audio_queue_event`); it simply was not forwarded here.
 */
export interface ApiQueueChangedEvent {
  type: 'queue.changed';
  id: number;
  /** How many entries the queue now holds. */
  size: number;
}

/** A zone's favourites changed. Carries the count for the same reason the queue does. */
export interface ApiFavoritesChangedEvent {
  type: 'favorites.changed';
  id: number;
  count: number;
}

/** A zone played something new, so its recently-played list moved. */
export interface ApiRecentsChangedEvent {
  type: 'recents.changed';
  id: number;
}

/**
 * The collection is not what it was: a service was read through, or the reading started or ended.
 *
 * Carries no rows. A collection is thousands of them, and a client showing sixty asks for the
 * sixty it shows — `GET /collection` for the counts, `GET /collection/{kind}` for a page.
 */
export interface ApiCollectionChangedEvent {
  type: 'collection.changed';
  state: ApiCollectionState;
  updatedAt: string | null;
}

/** Something began to sound on an input, or it went quiet, whether a zone listens to it or not. */
export interface ApiInputsChangedEvent {
  type: 'inputs.changed';
  id: string;
  signal: boolean | null;
}

/** A group came up or changed: rooms joined or left, or another room leads it. */
export interface ApiGroupChangedEvent {
  type: 'group.changed';
  group: ApiGroup;
}

/** A group is gone; its rooms play alone, and their `zone.changed` says so too. */
export interface ApiGroupRemovedEvent {
  type: 'group.removed';
  id: string;
}

export type ApiEvent =
  | ApiZoneChangedEvent
  | ApiGroupChangedEvent
  | ApiGroupRemovedEvent
  | ApiZoneProgressEvent
  | ApiServerSnapshotEvent
  | ApiQueueChangedEvent
  | ApiFavoritesChangedEvent
  | ApiRecentsChangedEvent
  | ApiCollectionChangedEvent
  | ApiInputsChangedEvent;

/**
 * A zone's 10-band equalizer, in dB per ISO band.
 *
 * Read and written by external equalizer providers as well as our own UI — the
 * LoxBerry Squeezelite Multi-Room plugin pushes here when someone moves a slider in
 * its own web UI (sonn-audio/core#251). Values are clamped to the -6..+6 the Loxone
 * app also uses.
 */
export interface ApiZoneEqualizer {
  zoneId: number;
  /** Ten gains in dB, low band first. */
  bands: number[];
}

/**
 * One entry in a zone's queue.
 *
 * `id` is this entry's handle — the value you pass back to play, move or remove it.
 * It identifies the entry, not the track: the same track queued twice has two ids.
 */
export interface ApiQueueItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Seconds; 0 when unknown. */
  duration: number;
  coverUrl: string;
  animatedCoverUrl?: string;
  /** Opaque provider-native id, as on `ApiSource.id`. */
  source: string;
}

/**
 * A page of a zone's queue.
 *
 * Paged because a queue can hold thousands of entries and a client usually shows a
 * screenful. `total` is the whole queue, so a caller knows whether to ask for more.
 */
export interface ApiQueue {
  zoneId: number;
  items: ApiQueueItem[];
  /** Offset of the first returned item. */
  start: number;
  /** Length of the whole queue, not of this page. */
  total: number;
  /** Index of the entry currently playing, or null when nothing is. */
  currentIndex: number | null;
}

/**
 * One of a zone's favourites.
 *
 * `id` is the handle: pass it to play, rename or remove this favourite. The Loxone
 * clients also carry a `slot` and a `plus` flag — a fixed position in their own grid and
 * whether the plus button maps to it — which are properties of that UI rather than of
 * the favourite, so neither appears here. Reordering is expressed as the order you send.
 */
export interface ApiFavorite {
  id: number;
  /** What the favourite is called. A client can rename it, so it need not be the item's title. */
  name: string;
  /** Whose it is and what it is from, as on a recent; empty where the item has none. */
  artist: string;
  album: string;
  /** Opaque provider-native id, as on `ApiSource.id`. */
  source: string;
  coverUrl: string;
}

/** A page of a zone's favourites. */
export interface ApiFavorites {
  zoneId: number;
  items: ApiFavorite[];
  start: number;
  total: number;
}

/**
 * Something a zone played before, most recent first.
 *
 * Deliberately not a favourite: there is no handle to rename or reorder, only enough to
 * show it and play it again. `source` is what you hand back to `play`.
 */
export interface ApiRecentItem {
  source: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  /** Which service it came from, e.g. `applemusic`; empty when local. */
  service: string;
  /**
   * Unix milliseconds when it last started in this zone, so the lists of several zones can be
   * read as one. Null for an entry from before the server kept the time; such an entry is older
   * than any that has one.
   */
  playedAt: number | null;
}

/** A page of a zone's recently played. */
export interface ApiRecents {
  zoneId: number;
  items: ApiRecentItem[];
  start: number;
  total: number;
}

/**
 * The result of changing a zone's group.
 *
 * `members` is what the group ended up as, which is not always what was asked for: a room that
 * could not join is reported in `rejected` rather than silently dropped.
 */
export interface ApiGroupResult {
  /** The room's group afterwards, or null when it plays alone. */
  group: ApiGroup | null;
  /** Zones that were asked for but could not join, with why. */
  rejected: Array<{ id: number; reason: 'zone-not-found' | 'speaker-group' }>;
}

/**
 * Why a group change was refused.
 *
 * `zone-not-found`, `target-not-found` and `group-not-found` are a 404; `invalid-members` a 400;
 * `group-failed` is a 500, the group manager not doing what it was asked; the rest are a 409, a
 * room or group being where it cannot move from.
 */
export type ApiGroupChangeError =
  | 'zone-not-found'
  | 'target-not-found'
  | 'group-not-found'
  | 'invalid-members'
  | 'nothing-playing'
  | 'fixed-group'
  | 'speaker-group'
  | 'group-failed';

/** A group change: what the group is afterwards, or why it did not change. */
export type ApiGroupChange = { ok: true; result: ApiGroupResult } | { ok: false; error: ApiGroupChangeError };

/**
 * A sound or spoken message played over whatever a zone was doing, then handed back.
 *
 * The reason this is a resource and not a `play` with a special uri: an alert is an
 * interruption, not a queue entry. The zone's own playback is ducked and resumed around it,
 * the volume comes from that zone's per-alert setting rather than its current level, and
 * several zones can be interrupted together as one announcement.
 */
export type ApiAlertKind = 'tts' | 'bell' | 'alarm' | 'fire' | 'buzzer' | 'url';

export interface ApiAlertRequest {
  kind: ApiAlertKind;
  /** What to say. Required for `tts`, ignored otherwise. */
  text?: string;
  /** BCP-47-ish language hint for `tts`, e.g. `nl` or `en`. Defaults to the server's. */
  language?: string;
  /** What to play. Required for `url`, ignored otherwise. */
  url?: string;
  /**
   * Extra zones to announce in at the same time. The zone in the path leads; a group is
   * formed for the announcement and taken apart again afterwards.
   */
  zones?: number[];
  /** Overrides the zone's configured alert volume for this announcement only, 0-100. */
  volume?: number;
}

export interface ApiAlertResult {
  /** The zone that led the announcement. */
  zoneId: number;
  kind: string;
  /** `on` while it plays, `off` once it has been stopped. */
  action: 'on' | 'off';
  /** Every zone it was played in, leader first. */
  zones: number[];
}

/**
 * Somewhere audio can be sent.
 *
 * A zone is one kind of destination, but not the only one, and this server does not require
 * zones at all: it can run as a DLNA source with a streaming account and nothing else. The
 * zone concept exists because the Loxone clients need everything to be one — a browser tab
 * playing locally was given a synthetic zone in the reserved 9000 range purely so it would
 * be visible. That is a translation artefact, not a fact about audio.
 *
 * So a destination is the smaller, honest idea: an id you can play to. Zones are destinations
 * with more attached — grouping, favourites, a queue — and keep their own routes.
 *
 * Called `destinations` rather than `outputs` because a zone already *has* an `output`
 * (its protocol and device), and rather than `players` because that already means this
 * server's own app, `tech.player`, and the `managedPlayers` setting.
 */
export interface ApiDestination {
  /** Opaque; use it in `/destinations/{id}/…`. */
  id: string;
  name: string;
  /**
   * What kind of thing this is.
   *
   * `zone` is a configured zone, addressable through `/zones/{id}` as well. `local` is a
   * client playing the audio itself — a browser tab — which exists only while it is
   * connected.
   */
  kind: 'zone' | 'local';
  /** How audio reaches it: `sendspin`, `snapcast`, `googlecast`, and so on. */
  protocol: string;
  /** Whether it is reachable right now. */
  available: boolean;
}

/** An audioserver known through the installation configuration. */
export interface ApiAudioServer {
  id: string;
  name: string | null;
  host: string | null;
  self: boolean;
  kind: 'sonn-core' | 'loxone';
}

export interface ApiAudioServers {
  selfId: string | null;
  servers: ApiAudioServer[];
}

/** What a client needs to start receiving audio itself. */
export interface ApiLocalDestination extends ApiDestination {
  kind: 'local';
  /** The client id to announce on the audio socket, so the server knows which one you are. */
  clientId: string;
  /** The WebSocket to connect to. Absolute, so it works from any origin. */
  streamUrl: string;
}

/**
 * A configured physical input a zone can be switched to.
 *
 * Server-level rather than per zone: an input is a configured source with a capture
 * bridge behind it, selectable from any zone, so listing them under one zone would imply
 * each has its own.
 *
 * Read-only. Adding an input, naming it or pointing it at a capture device is
 * configuration and lives in the admin UI; this is here so an integration can see what
 * exists and switch to it.
 */
export interface ApiInput {
  /** Opaque. Hand it back to `PUT /zones/{id}/input`; also what `source.id` reports. */
  id: string;
  name: string;
  /**
   * What is connected to it, as the owner said. A turntable and a CD player have a collection, `records`.
   *
   * **Treat the list as open**, as with `icon`.
   */
  type: ApiInputType;
  /**
   * The picture that was chosen for it — `line-in` when nothing was set. Not what it is: that is `type`.
   *
   * **Treat the list as open**: new values may be added, and a client must not fail on
   * one it does not recognise.
   */
  icon: ApiInputIcon;
  /**
   * Whether this input answers transport commands once a zone is on it.
   *
   * False for a turntable or a bare jack: selecting it is the whole interaction, and
   * `pause` on that zone changes nothing audible. True for something like a BeoSound on a
   * MasterLink bus, which switches on but sits idle until told to play — for those, the
   * ordinary `POST /zones/{id}/pause` and friends reach the device.
   */
  controllable: boolean;
  /**
   * What it can be told once a zone is on it; empty when `controllable` is false. `disc` is
   * `PUT /zones/{id}/disc`. An open list too.
   */
  commands: ApiInputCommand[];
  /** Whether the input reports what is playing, so `track` can be more than blank. */
  reportsMetadata: boolean;
  /**
   * Whether something sounds on it, also when no zone listens: a turntable plays on by itself. Null while the
   * server cannot tell. `inputs.changed` says when it changes.
   */
  signal: boolean | null;
}

/**
 * How the two sides of a turntable differ. Music leans over by itself, so it is taken over the last
 * records; what stays is the cartridge or the wiring.
 */
export interface ApiInputBalance {
  /** In dB, above zero when the right side is louder. */
  difference: number;
  /** Over how many records, ten at most. */
  records: number;
}

/** One input with what lies in or on it, whether a zone listens to it or not. */
export interface ApiInputDetail extends ApiInput {
  /** Null for an input that is no CD changer. */
  changer: ApiChanger | null;
  /** Null for an input that is no turntable. */
  record: ApiRecordPlayer | null;
  /** Null for an input that is no turntable, and until three records were heard for five minutes each. */
  balance: ApiInputBalance | null;
  /** What is in the changer, as `GET /zones/{id}/discs`. */
  discs: ApiDisc[];
  /** The records or CDs it knows, the last one played first, as `GET /zones/{id}/records`. */
  records: ApiRecord[];
}

export type ApiInputType = 'turntable' | 'cd-player' | 'cassette' | 'radio' | 'tv' | 'computer' | 'phone' | 'other';

export type ApiInputCommand = 'play' | 'pause' | 'next' | 'previous' | 'disc';

export type ApiInputIcon =
  | 'line-in'
  | 'cd-player'
  | 'computer'
  | 'imac'
  | 'ipod'
  | 'mobile'
  | 'radio'
  | 'screen'
  | 'turntable';

/**
 * What a browsable or playable thing is.
 *
 * The field that makes this model better than the Loxone one, whose `type` number collapses
 * album, artist, playlist and show onto a single value — so its clients cannot tell them
 * apart and neither could ours.
 *
 * **Treat the list as open.** New kinds will be added; a client must not fail on one it does
 * not recognise, and `unknown` is the placeholder for exactly that.
 */
export type ApiItemKind =
  | 'track'
  | 'album'
  | 'artist'
  | 'playlist'
  | 'radio'
  | 'show'
  | 'episode'
  | 'category'
  | 'folder'
  | 'unknown';

/** One row in a browse listing or a search result. */
export interface ApiBrowseItem {
  /** Opaque. Feed it back to browse, to items, or to play. Never parse it. */
  id: string;
  name: string;
  kind: ApiItemKind;
  /** Whether `GET /browse/{id}` will list anything inside it. */
  browsable: boolean;
  /** Whether it can be handed to `POST /zones/{id}/play`. */
  playable: boolean;
  /** The provider under its own name — `applemusic`, never a Spotify disguise. */
  service: string;
  artist?: string;
  album?: string;
  /** Seconds, when known. */
  duration?: number;
  coverUrl?: string;
  /** Optional animated artwork URL; clients should fall back to coverUrl. */
  animatedCoverUrl?: string;
}

/** The kinds a collection holds. A station is `radio`, as it is everywhere else. */
export type ApiCollectionKind = 'album' | 'artist' | 'playlist' | 'track' | 'radio';

/**
 * `building` while services are being read through, `ready` otherwise.
 *
 * `building` is not "empty": what was read before is served meanwhile, and a first reading
 * fills in service by service. It says the counts may still move.
 */
export type ApiCollectionState = 'building' | 'ready';

/**
 * One row of the collection: something the listener has, in every service that has it.
 *
 * The row's own fields are the first version's — the one to open and play. `versions` is there
 * only when more than one service holds it, and lists them all, first choice first.
 */
export interface ApiCollectionItem extends ApiBrowseItem {
  versions?: Array<{ service: string; id: string }>;
  /**
   * When it came into the collection, as ISO time: the first time any of its copies was added.
   * Only on a row of the collection, and only where a service says when.
   */
  addedAt?: string;
}

/** What the collection holds, and how current that is. */
export interface ApiCollection {
  state: ApiCollectionState;
  /** When the oldest part was read; null until every service has been read once. */
  updatedAt: string | null;
  /** One entry per kind, each counted once however many services hold it. */
  kinds: Array<{ kind: ApiCollectionKind; total: number }>;
  services: Array<{
    service: string;
    name: string;
    /** Null when this service has not been read yet. */
    updatedAt: string | null;
    /** How many of each kind this service holds on its own. */
    kinds: Record<ApiCollectionKind, number>;
    /** The service would not answer last time; what is listed of it is from before. */
    failed?: true;
    /** One of its lists is longer than the server keeps, so this is the start of it. */
    truncated?: true;
  }>;
}

/** One divider card of a list: a letter, or `#` for what is not filed under one. */
export interface ApiCollectionLetter {
  letter: string;
  /** Where its first row stands in the whole list. */
  start: number;
  count: number;
}

/** A page of one kind of the collection. */
export interface ApiCollectionPage {
  kind: ApiCollectionKind;
  items: ApiCollectionItem[];
  start: number;
  /** Always a real count: the list is the server's own. */
  total: number;
  /** The divider cards of the whole list, in order — not of this page. */
  letters: ApiCollectionLetter[];
  state: ApiCollectionState;
}

/**
 * One shelf of the discover page: what a service puts forward under one name.
 *
 * `services` says whose it is; more than one means two services carry a shelf of this name and
 * their sleeves were taken in turn. `folder` is there only when the shelf is the beginning of
 * one folder of one service — browse it for the rest.
 */
export interface ApiDiscoverShelf {
  /** Stable for as long as the shelf carries this name. A key, not something to parse. */
  id: string;
  /** As the service names it, which for a feed is in the account's own language. */
  name: string;
  services: string[];
  folder?: string;
  /** At most twelve. A record two services both put here is one item with `versions`. */
  items: ApiCollectionItem[];
}

/** What the services put forward, as one page. */
export interface ApiDiscover {
  /** When the oldest part was read; null when no service has been read. */
  updatedAt: string | null;
  shelves: ApiDiscoverShelf[];
  /** Every service that has a catalogue to put anything forward from, asked or not. */
  services: Array<{
    service: string;
    name: string;
    updatedAt: string | null;
    /** The last attempt to read it got no answer; its shelves, if any, are from before. */
    failed?: true;
  }>;
}

/** A page of children. */
export interface ApiBrowseResult {
  /** The container that was listed, or null for the root, which has no id. */
  container: ApiBrowseItem | null;
  items: ApiBrowseItem[];
  /** Optional grouped content, used by feed-style services such as Apple Music Home. */
  sections?: ApiBrowseSection[];
  start: number;
  /**
   * How many children the container holds, or **null when the provider cannot say**.
   *
   * Null is the honest answer rather than a guess: several providers page without reporting
   * a count. When it is null, page until you get fewer items than you asked for.
   */
  total: number | null;
}

export interface ApiBrowseSection {
  id: string;
  name: string;
  items: ApiBrowseItem[];
}

/** Search results, grouped by kind. */
export interface ApiSearchResult {
  query: string;
  /**
   * One bucket per kind that was searched. A kind absent here was not searched — check
   * `GET /services` to see what a provider can actually search for, rather than assuming
   * every provider serves every kind.
   */
  items: Partial<Record<ApiItemKind, ApiBrowseItem[]>>;
  /** Which services answered, and which of them failed. */
  services: Array<{ service: string; failed?: boolean }>;
}

/**
 * The story around an item: who this is, and who stands next to them.
 *
 * Answered by `GET /items/{id}/about`, and **404 is the ordinary answer** — an item nobody has
 * written about, a kind nobody writes about, or a story not assembled yet. Clients render nothing
 * on 404 rather than treating it as an error.
 */
export interface ApiItemAbout {
  /** Plain text, paragraphs separated by blank lines. Null when there is prose for neither. */
  description: string | null;
  /**
   * Related items — real ones. Every entry is browsable or playable through this same API, which
   * is why a related act this server has no copy of is absent rather than listed as a name.
   */
  similar: ApiBrowseItem[];
  /** Where the prose came from. Free sources require the credit, so it travels with the text. */
  source: { name: string; url: string | null } | null;
  /** When an album came out, where that is known. */
  year?: number;
}

/** The story of a record or a CD that was on a player of the house, or of who it is by when the album has none. */
export interface ApiRecordAbout extends Pick<ApiItemAbout, 'source' | 'year'> {
  /** Plain text, paragraphs separated by blank lines. */
  description: string;
  of: 'album' | 'artist';
}

/** A content service, with what it can actually do. */
export interface ApiService {
  /** Provider name, as used in `service` on every item. */
  id: string;
  name: string;
  /** The id to browse this service's top level. */
  rootId: string;
  /** Which kinds its search returns. Empty means it cannot search. */
  searchableKinds: ApiItemKind[];
}

/**
 * Who is signed in to the player: `GET /api/v1/auth/session`, and the answer to a sign-in.
 *
 * `required` says whether this server asks for a sign-in at all; a fresh box without accounts does
 * not, and its player opens straight away. `admin` says the account may manage the server;
 * `adminUntil` until when it may without giving its password again, null when that has to happen
 * first.
 */
export type ApiSession = {
  required: boolean;
  signedIn: boolean;
  username?: string;
  admin?: boolean;
  adminUntil?: string | null;
  /** Present while the server is new: nobody has set it up yet. See `ApiSetup`. */
  setup?: ApiSetup;
  /** Present once a Miniserver has paired and until the first of its admins signs in. See `ApiPaired`. */
  paired?: ApiPaired;
  /**
   * True before a sign-in on a server integrated with Loxone, whose users sign in with their Loxone
   * user account; absent otherwise. For the door to say which account it asks for.
   */
  loxone?: boolean;
  /** Where the rooms come from, signed in or not: managed in Sonn, or brought by the system of the house. */
  roomsFrom: 'sonn' | 'loxone' | 'homeassistant';
};

/**
 * A new server, still to be set up: `setup` in `GET /api/v1/auth/session`.
 *
 * Setting up is answering what the server is for and making the first account, or, with Loxone,
 * having a Miniserver pair with it, whose users then sign in; or putting back a configuration
 * exported earlier. That is managing the server, and done through the admin API, which stands open
 * while there is nobody to sign in: `POST /admin/api/auth/setup` for the first account,
 * `POST /admin/api/setup/loxone` for the Loxone side, `POST /admin/api/config/import` for an export.
 */
export type ApiSetup = {
  /** Whether the Loxone side has been started, so a Miniserver can find the server and pair. */
  loxone: boolean;
  /** The serial Loxone Config lists this server under in its search, as hex without separators. */
  serial: string;
  /** Present once it is integrated with Home Assistant: how many of its areas are rooms so far. */
  homeAssistant?: { rooms: number };
};

/**
 * A Miniserver has just paired: `paired` in `GET /api/v1/auth/session`, from the pairing until the
 * first of its admins signs in, which is the end of the first run.
 *
 * Where its rooms are, by device, so the first run shows them as they came in: the AudioServer's
 * and each extension's. Nothing here is more than the network already has: the rooms are in
 * `/api/v1`, and the serials are what the server answers any search from Loxone Config with.
 */
export type ApiPaired = {
  /** The AudioServer first, then its extensions in their order. */
  devices: ApiPairedDevice[];
};

export type ApiPairedDevice = {
  /** As hex without separators, as in `ApiSetup.serial`. */
  serial: string;
  /** What the Loxone project calls it; `AudioServer` for the server itself. */
  name: string;
  extension: boolean;
  /** The ids of the rooms on its outputs, in order. */
  rooms: number[];
};
