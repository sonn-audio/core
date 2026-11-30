import { BluOsXmlError, parseBluOsXml, xmlChild, xmlChildText, xmlChildren, type BluOsXmlElement } from '@/shared/bluos/bluosXml';
import { BLUOS_DEFAULT_PORT } from '@/shared/bluos/bluosHttp';

/**
 * Typed readings of the BluOS status replies (BluOS Custom Integration API 1.7, sections 2, 3, 5
 * and 6), as plain data: nothing here talks to a player.
 *
 * Two rules from the API run through all of it:
 *
 * - Undocumented elements must be ignored. A few that real players send and that matter here
 *   (`dirac`, `serviceName`, `serviceType`) are read, and named as undocumented where they are.
 * - Every value can be missing. A number or a flag the reply does not carry is `null`, never a
 *   default that looks like a reading — a volume of 0 and "no volume reported" are not the same
 *   thing. A missing name or label is an empty string, and a missing `mute` reads as not muted.
 */

export class BluOsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsParseError';
  }
}

/** What the player is doing, folded from `<state>`. The raw value is kept alongside. */
export type BluOsPlayback = 'playing' | 'paused' | 'stopped' | 'connecting' | 'unknown';

/**
 * A volume reading, with the two scales the player uses kept apart on purpose.
 *
 * `percent` is the 0..100 level the BluOS app shows; `db` is the attenuation in decibels. They are
 * different quantities with different ranges, and confusing them is how a "20" meant as -20 dB
 * becomes a level of 20 % or the other way round.
 */
export type BluOsVolumeReading = {
  /** 0..100, or null when the player reports a fixed volume or no usable level. */
  percent: number | null;
  /** The player reports `-1`: its volume is fixed and must not be driven. */
  fixed: boolean;
  /** Level in dB, or null. While muted this is the muted level (BluOS reports -100). */
  db: number | null;
  muted: boolean;
  /** While muted: the level (0..100) unmuting returns to. */
  unmutedPercent: number | null;
  /** While muted: the level in dB unmuting returns to. */
  unmutedDb: number | null;
};

export type BluOsAction = {
  name: string;
  /** Relative or absolute URL that performs the action, or null when the action is unavailable. */
  url: string | null;
};

export type BluOsRepeat = 'queue' | 'track' | 'off';

export type BluOsStatus = {
  /** Opaque long-poll tag. Compared for equality only — never ordered or parsed. */
  etag: string | null;
  /** `<state>` exactly as reported (play, pause, stop, stream, connecting, …). */
  state: string;
  playback: BluOsPlayback;
  /** The three now-playing lines. The API requires these, not artist/album/name, for display. */
  title1: string;
  title2: string;
  title3: string;
  twolineTitle1: string;
  twolineTitle2: string;
  name: string;
  artist: string;
  album: string;
  /** Artwork as reported: often a relative `/Artwork?...` path, sometimes an absolute URL. */
  image: string | null;
  stationImage: string | null;
  /** Service id. Not for display: the API says it may differ from the service's real name. */
  service: string;
  /** Undocumented in 1.7: the display name of the service (e.g. "Radio"). */
  serviceName: string;
  /** Undocumented in 1.7: e.g. "RadioService", "CloudService". */
  serviceType: string;
  serviceIcon: string | null;
  /**
   * Present (non-null) when the play queue is not the source of what plays. Its value is opaque;
   * only its presence means something: no queue, so no shuffle, repeat, next or previous except
   * through `actions`.
   */
  streamUrl: string | null;
  canSeek: boolean;
  canMovePlayback: boolean;
  /** Seconds played of the current track. Not part of the etag; see `estimatePositionSeconds`. */
  secs: number | null;
  /** Total track length in seconds, or null (live streams and inputs report none). */
  totlen: number | null;
  /** Position of the current track in the play queue. */
  song: number | null;
  /** Play queue id; changes whenever the queue changes. */
  pid: number | null;
  /** Preset list id; changes whenever the presets change. */
  prid: number | null;
  /** Changes whenever /SyncStatus would answer differently. Opaque, compared for equality only. */
  syncStat: string | null;
  shuffle: boolean | null;
  repeat: BluOsRepeat | null;
  /** `cd`, `hd`, `dolbyAudio`, `mqa`, `mqaAuthored`, or an approximate bitrate. */
  quality: string | null;
  streamFormat: string | null;
  volume: BluOsVolumeReading;
  actions: BluOsAction[];
  groupName: string | null;
  groupVolume: number | null;
  /** Undocumented in 1.7: whether Dirac Live room correction is active (1/0). */
  dirac: boolean | null;
  /**
   * Names of the child elements the parser did not recognise: ignored, as the API asks, and kept
   * so that what a newer firmware adds can be seen when debugging.
   */
  unrecognised: string[];
};

export type BluOsPlayerEndpoint = { host: string; port: number };

export type BluOsSyncStatus = {
  etag: string | null;
  syncStat: string | null;
  name: string;
  brand: string;
  model: string;
  modelName: string;
  /** e.g. "streamer-amplifier" (undocumented in 1.7). */
  deviceClass: string;
  /** Firmware version (undocumented attribute in 1.7, e.g. "4.18.26"). */
  firmware: string;
  schemaVersion: number | null;
  /** "ip:port" as the player reports itself. */
  id: string;
  /** The API's stable player identifier for a network interface. May be a MAC address. */
  mac: string;
  initialized: boolean | null;
  volume: BluOsVolumeReading;
  group: string | null;
  /** Set when this player is a secondary in a group: its /Status is then the primary's. */
  primary: (BluOsPlayerEndpoint & { reconnecting: boolean }) | null;
  /** Set when this player is the primary of a group. */
  secondaries: BluOsPlayerEndpoint[];
  zone: string | null;
  zoneMaster: boolean;
  zoneSlave: boolean;
};

export type BluOsPreset = { id: number; name: string; url: string; image: string | null };
export type BluOsPresets = { prid: number | null; presets: BluOsPreset[] };

// --- Scalars ----------------------------------------------------------------------------------

const NUMBER_PATTERN = /^-?\d+(?:\.\d+)?$/;

function parseNumber(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!NUMBER_PATTERN.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function parseInteger(raw: string | null | undefined): number | null {
  const value = parseNumber(raw);
  return value != null && Number.isInteger(value) ? value : null;
}

/** `1`/`true` and `0`/`false`; anything else (including absence) is null. */
function parseFlag(raw: string | null | undefined): boolean | null {
  if (raw == null) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return null;
}

function nonEmpty(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function mapPlayback(state: string): BluOsPlayback {
  const normalized = state.trim().toLowerCase();
  // The API: "play and stream should be considered to have the same meaning".
  if (normalized === 'play' || normalized === 'stream') return 'playing';
  if (normalized === 'pause') return 'paused';
  if (normalized === 'stop') return 'stopped';
  if (normalized === 'connecting') return 'connecting';
  return 'unknown';
}

function mapRepeat(raw: string | null): BluOsRepeat | null {
  const value = parseInteger(raw);
  if (value === 0) return 'queue';
  if (value === 1) return 'track';
  if (value === 2) return 'off';
  return null;
}

/**
 * Read a volume from its parts. `-1` is the API's "fixed volume" marker, not a level; anything
 * outside 0..100 is not a level either and reads as none.
 */
function readVolume(parts: {
  volume: string | null;
  db: string | null;
  mute: string | null;
  muteVolume: string | null;
  muteDb: string | null;
}): BluOsVolumeReading {
  const level = parseNumber(parts.volume);
  const fixed = level === -1;
  const percent = level != null && level >= 0 && level <= 100 ? Math.round(level) : null;
  const unmuted = parseNumber(parts.muteVolume);
  return {
    percent: fixed ? null : percent,
    fixed,
    db: parseNumber(parts.db),
    muted: parseFlag(parts.mute) === true,
    unmutedPercent: unmuted != null && unmuted >= 0 && unmuted <= 100 ? Math.round(unmuted) : null,
    unmutedDb: parseNumber(parts.muteDb),
  };
}

/** A volume stated in attributes (`/SyncStatus`, a `/Volume` reply), with the level given apart. */
function volumeFromAttributes(attributes: Readonly<Record<string, string>>, level: string | undefined): BluOsVolumeReading {
  return readVolume({
    volume: level ?? null,
    db: attributes.db ?? null,
    mute: attributes.mute ?? null,
    muteVolume: attributes.muteVolume ?? null,
    muteDb: attributes.muteDb ?? null,
  });
}

// --- Replies ----------------------------------------------------------------------------------

function parseRoot(xml: string, expected: string): BluOsXmlElement {
  let root: BluOsXmlElement;
  try {
    root = parseBluOsXml(xml);
  } catch (err) {
    if (err instanceof BluOsXmlError) {
      throw new BluOsParseError(`malformed ${expected} reply: ${err.message}`);
    }
    throw err;
  }
  if (root.name !== expected) {
    throw new BluOsParseError(`expected <${expected}>, got <${root.name}>`);
  }
  return root;
}

const STATUS_ELEMENTS = new Set([
  'actions',
  'album',
  'alarmsecondsremaining',
  'artist',
  'battery',
  'canMovePlayback',
  'canSeek',
  'db',
  'dirac',
  'groupName',
  'groupVolume',
  'image',
  'mute',
  'muteDb',
  'muteVolume',
  'name',
  'notifyurl',
  'pid',
  'prid',
  'quality',
  'repeat',
  'secs',
  'service',
  'serviceIcon',
  'serviceName',
  'serviceType',
  'shuffle',
  'sleep',
  'song',
  'state',
  'stationImage',
  'streamFormat',
  'streamUrl',
  'syncStat',
  'title1',
  'title2',
  'title3',
  'totlen',
  'twoline_title1',
  'twoline_title2',
  'volume',
]);

/** Parse a `/Status` reply. Throws `BluOsParseError` when it is not one. */
export function parseStatus(xml: string): BluOsStatus {
  const root = parseRoot(xml, 'status');
  const text = (name: string): string => xmlChildText(root, name) ?? '';
  const state = text('state');
  const actionsElement = xmlChild(root, 'actions');
  const actions: BluOsAction[] = actionsElement
    ? xmlChildren(actionsElement, 'action')
        .map((action) => ({
          name: (action.attributes.name ?? '').trim(),
          url: nonEmpty(action.attributes.url),
        }))
        .filter((action) => action.name.length > 0)
    : [];
  const totlen = parseNumber(xmlChildText(root, 'totlen'));
  return {
    etag: nonEmpty(root.attributes.etag),
    state,
    playback: mapPlayback(state),
    title1: text('title1'),
    title2: text('title2'),
    title3: text('title3'),
    twolineTitle1: text('twoline_title1'),
    twolineTitle2: text('twoline_title2'),
    name: text('name'),
    artist: text('artist'),
    album: text('album'),
    image: nonEmpty(xmlChildText(root, 'image')),
    stationImage: nonEmpty(xmlChildText(root, 'stationImage')),
    service: text('service'),
    serviceName: text('serviceName'),
    serviceType: text('serviceType'),
    serviceIcon: nonEmpty(xmlChildText(root, 'serviceIcon')),
    // Presence is the flag; an element that is present but empty still means "not the queue".
    streamUrl: xmlChild(root, 'streamUrl') ? text('streamUrl') : null,
    canSeek: parseFlag(xmlChildText(root, 'canSeek')) === true,
    canMovePlayback: parseFlag(xmlChildText(root, 'canMovePlayback')) === true,
    secs: nonNegative(parseNumber(xmlChildText(root, 'secs'))),
    totlen: totlen != null && totlen > 0 ? totlen : null,
    song: parseInteger(xmlChildText(root, 'song')),
    pid: parseInteger(xmlChildText(root, 'pid')),
    prid: parseInteger(xmlChildText(root, 'prid')),
    syncStat: nonEmpty(xmlChildText(root, 'syncStat')),
    shuffle: parseFlag(xmlChildText(root, 'shuffle')),
    repeat: mapRepeat(xmlChildText(root, 'repeat')),
    quality: nonEmpty(xmlChildText(root, 'quality')),
    streamFormat: nonEmpty(xmlChildText(root, 'streamFormat')),
    volume: readVolume({
      volume: xmlChildText(root, 'volume'),
      db: xmlChildText(root, 'db'),
      mute: xmlChildText(root, 'mute'),
      muteVolume: xmlChildText(root, 'muteVolume'),
      muteDb: xmlChildText(root, 'muteDb'),
    }),
    actions,
    groupName: nonEmpty(xmlChildText(root, 'groupName')),
    groupVolume: parseNumber(xmlChildText(root, 'groupVolume')),
    dirac: parseFlag(xmlChildText(root, 'dirac')),
    unrecognised: Array.from(new Set(root.children.map((child) => child.name).filter((n) => !STATUS_ELEMENTS.has(n)))),
  };
}

function nonNegative(value: number | null): number | null {
  return value != null && value >= 0 ? value : null;
}

function parseEndpoint(element: BluOsXmlElement, hostFrom: 'text' | 'id'): BluOsPlayerEndpoint | null {
  const host = nonEmpty(hostFrom === 'text' ? element.text : element.attributes.id);
  const port = parseInteger(element.attributes.port) ?? BLUOS_DEFAULT_PORT;
  if (!host || port <= 0 || port > 65535) return null;
  return { host, port };
}

/** Parse a `/SyncStatus` reply. Throws `BluOsParseError` when it is not one. */
export function parseSyncStatus(xml: string): BluOsSyncStatus {
  const root = parseRoot(xml, 'SyncStatus');
  const attr = (name: string): string => (root.attributes[name] ?? '').trim();
  const masterElement = xmlChild(root, 'master');
  const master = masterElement ? parseEndpoint(masterElement, 'text') : null;
  return {
    etag: nonEmpty(root.attributes.etag),
    syncStat: nonEmpty(root.attributes.syncStat),
    name: attr('name'),
    brand: attr('brand'),
    model: attr('model'),
    modelName: attr('modelName'),
    deviceClass: attr('class'),
    firmware: attr('version'),
    schemaVersion: parseInteger(root.attributes.schemaVersion),
    id: attr('id'),
    mac: attr('mac'),
    initialized: parseFlag(root.attributes.initialized),
    volume: volumeFromAttributes(root.attributes, root.attributes.volume),
    group: nonEmpty(root.attributes.group),
    primary: master ? { ...master, reconnecting: parseFlag(masterElement?.attributes.reconnecting) === true } : null,
    secondaries: xmlChildren(root, 'slave')
      .map((slave) => parseEndpoint(slave, 'id'))
      .filter((endpoint): endpoint is BluOsPlayerEndpoint => endpoint !== null),
    zone: nonEmpty(root.attributes.zone),
    zoneMaster: parseFlag(root.attributes.zoneMaster) === true,
    zoneSlave: parseFlag(root.attributes.zoneSlave) === true,
  };
}

/**
 * The level and mute state a player answered a `/Volume` command with, or null when the answer
 * does not state both (not a `<volume>` reply, no `mute` attribute, no usable level). The M10
 * answers `level=` and `mute=` alike with the full element.
 */
export function volumeFromCommandReply(root: BluOsXmlElement | null): BluOsVolumeReading | null {
  if (!root || root.name !== 'volume' || root.attributes.mute === undefined) return null;
  const volume = volumeFromAttributes(root.attributes, root.text);
  return volume.percent !== null || volume.fixed ? volume : null;
}

/** Parse a `/Presets` reply. */
export function parsePresets(xml: string): BluOsPresets {
  const root = parseRoot(xml, 'presets');
  const presets: BluOsPreset[] = [];
  for (const element of xmlChildren(root, 'preset')) {
    const id = parseInteger(element.attributes.id);
    const url = nonEmpty(element.attributes.url);
    if (id == null || !url) continue;
    presets.push({
      id,
      name: (element.attributes.name ?? '').trim(),
      url,
      image: nonEmpty(element.attributes.image),
    });
  }
  return { prid: parseInteger(root.attributes.prid), presets };
}

// --- Derived readings -------------------------------------------------------------------------

/** What the current source lets a controller do, from the rules of API sections 2.1 and 4. */
export type BluOsTransportCapabilities = {
  /**
   * Nothing is loaded: stopped, with no service and no title. Observed on the M10 after `/Stop`
   * ended an AirPlay session — the reply then has no `<streamUrl>` either, which would otherwise
   * read as "the play queue is the source" and offer queue controls on a player playing nothing.
   */
  idle: boolean;
  /** The play queue is the source (no `<streamUrl>`, and not idle). */
  usesQueue: boolean;
  /** Next: the queue's /Skip, or a `skip` action with a URL. */
  skip: boolean;
  /** Previous: the queue's /Back, or a `back` action with a URL. */
  back: boolean;
  /** `canSeek` is 1 and the track has a length (seek is "only valid if /Status includes totlen"). */
  seek: boolean;
  /** Shuffle and repeat only mean something for the play queue. */
  shuffle: boolean;
  repeat: boolean;
};

/** See `BluOsTransportCapabilities.idle`. */
export function isIdle(status: BluOsStatus): boolean {
  return status.playback === 'stopped' && status.streamUrl === null && status.service === '' && status.title1 === '';
}

export function deriveTransportCapabilities(status: BluOsStatus): BluOsTransportCapabilities {
  const idle = isIdle(status);
  const usesQueue = status.streamUrl === null && !idle;
  const hasAction = (name: string): boolean => status.actions.some((action) => action.name === name && action.url !== null);
  return {
    idle,
    usesQueue,
    skip: usesQueue || hasAction('skip'),
    back: usesQueue || hasAction('back'),
    seek: status.canSeek && status.totlen !== null,
    shuffle: usesQueue,
    repeat: usesQueue,
  };
}

/**
 * The playback position now, from a reply received earlier.
 *
 * `secs` is not part of the etag, so a long poll does not return just because time passed; the
 * API asks clients to advance the position themselves while the state is play or stream.
 *
 * Not when the player itself counts nothing: with `secs` 0 and no `totlen` it knows no position
 * (seen on the M10 with a live programme over AirPlay: `secs` stayed 0 for minutes). Advancing it
 * would count up from the last change of anything — a volume step — and show a position the
 * player never had. A stream that does count (TuneIn radio) reports `secs` above 0 from its
 * first seconds, and is advanced as before. A zone counts such a playback itself, from its start
 * (`listeningSinceMs` in `bluOsZonePatch`).
 */
export function estimatePositionSeconds(status: BluOsStatus, receivedAtMs: number, nowMs: number): number | null {
  if (status.secs == null) return null;
  if (status.playback !== 'playing') return status.secs;
  if (countsNoPosition(status)) return 0;
  const elapsed = Math.max(0, (nowMs - receivedAtMs) / 1000);
  const position = status.secs + elapsed;
  return status.totlen != null ? Math.min(position, status.totlen) : position;
}

/**
 * Playing, and the player counts no position: `secs` 0 and no `totlen`. Seen on the M10 with a live
 * programme over AirPlay (`secs` stayed 0 for minutes), and in the first reading of a radio just
 * started (until the long poll's next reply, up to 100 s).
 */
export function countsNoPosition(status: BluOsStatus): boolean {
  return status.playback === 'playing' && status.secs === 0 && status.totlen == null;
}

/** What identifies the item playing, so a change of track can be told from a change of anything else. */
export function trackSignature(status: BluOsStatus): string {
  return [
    status.title1,
    status.title2,
    status.title3,
    status.name,
    status.artist,
    status.album,
    status.image ?? '',
    status.totlen ?? '',
    status.song ?? '',
  ].join('\u0001');
}

export type BluOsStatusChange = 'playback' | 'volume' | 'mute' | 'track' | 'source' | 'capabilities' | 'queue' | 'presets' | 'sync';

/** Which aspects differ between two replies. Position (`secs`) is deliberately not one of them. */
export function diffStatus(previous: BluOsStatus | null, next: BluOsStatus): BluOsStatusChange[] {
  if (!previous) return [];
  const changes: BluOsStatusChange[] = [];
  if (previous.state !== next.state) changes.push('playback');
  const a = previous.volume;
  const b = next.volume;
  if (a.percent !== b.percent || a.db !== b.db || a.fixed !== b.fixed) changes.push('volume');
  if (a.muted !== b.muted) changes.push('mute');
  if (trackSignature(previous) !== trackSignature(next)) changes.push('track');
  if (
    previous.service !== next.service ||
    previous.serviceName !== next.serviceName ||
    previous.streamUrl !== next.streamUrl
  ) {
    changes.push('source');
  }
  const capsA = deriveTransportCapabilities(previous);
  const capsB = deriveTransportCapabilities(next);
  if (
    capsA.skip !== capsB.skip ||
    capsA.back !== capsB.back ||
    capsA.seek !== capsB.seek ||
    capsA.shuffle !== capsB.shuffle ||
    capsA.repeat !== capsB.repeat
  ) {
    changes.push('capabilities');
  }
  if (previous.pid !== next.pid) changes.push('queue');
  if (previous.prid !== next.prid) changes.push('presets');
  if (previous.syncStat !== next.syncStat) changes.push('sync');
  return changes;
}

/**
 * Resolve a URL a player handed out (artwork, icons, action URLs) against the player's origin.
 *
 * Relative URIs resolve per RFC 3986 (API section 7.1). `/Artwork` URLs get `followRedirects=1`,
 * which the API recommends so the image is served instead of a redirect. Anything that would not
 * be an http(s) URL afterwards — a `javascript:` or `file:` value, garbage — gives null.
 */
export function resolvePlayerUrl(raw: string | null | undefined, origin: string): string | null {
  const value = nonEmpty(raw);
  if (!value) return null;
  let resolved: URL;
  try {
    resolved = new URL(value.startsWith('//') ? `http:${value}` : value, origin);
  } catch {
    return null;
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
  const playerOrigin = safeOrigin(origin);
  if (playerOrigin && resolved.origin === playerOrigin && resolved.pathname === '/Artwork') {
    if (!resolved.searchParams.has('followRedirects')) {
      resolved.searchParams.set('followRedirects', '1');
    }
  }
  return resolved.toString();
}

function safeOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}
