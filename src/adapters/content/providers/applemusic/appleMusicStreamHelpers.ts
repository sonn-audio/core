/**
 * The parts of the Apple Music stream path that are only arithmetic and string work.
 *
 * These were private methods on `AppleMusicStreamService`, none of which touched `this`: pure
 * functions that happened to live inside a 1608-line class whose every entry point talks to
 * amp-api, which made them unreachable by a test. For two of them that is worse than untidy —
 * {@link sanitizeProxyHeaders} and {@link buildStreamHeaders} are what keep a listener's Apple
 * Music credentials from being forwarded somewhere they do not belong.
 *
 * Moved verbatim: every body below is the one that was there.
 */
import type { StreamingServiceConfig } from '@/domain/config/types';


export function normalizeSalableAdamId(trackId: string): string {
  const trimmed = trackId.trim();
  const match = trimmed.match(/^[a-z]\.(\d+)$/i);
  if (match && match[1]) {
    return match[1];
  }
  return trimmed;
}

export function extractStreamUrl(info: any): string | null {
  const candidates: Array<string | undefined> = [
    info?.hlsUrl,
    info?.hlsURL,
    info?.streamUrl,
    info?.streamURL,
    info?.url,
    info?.assetUrl,
    info?.assets?.[0]?.url,
    info?.assets?.[0]?.URL,
    info?.assets?.find((asset: any) => typeof asset?.url === 'string')?.url,
    info?.streams?.hls?.url,
    info?.streams?.hls?.[0]?.url,
  ];
  const match = candidates.find((value) => typeof value === 'string' && value.length > 0);
  return match ?? null;
}

export function buildDrmCacheKey(trackId: string, isLibrary: boolean): string {
  return `${isLibrary ? 'library' : 'catalog'}:${trackId}`;
}

export function buildStreamHeaders(headers: Record<string, string>): Record<string, string> | undefined {
  const allowlist = new Set([
    'authorization',
    'media-user-token',
    'music-user-token',
    'user-agent',
    'accept',
    'accept-language',
    'origin',
    'referer',
  ]);
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!value) continue;
    if (allowlist.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length ? filtered : undefined;
}

export function resolvePaceInput(bridge: StreamingServiceConfig): boolean {
  if (typeof bridge.appleMusicPaceInput === 'boolean') {
    return bridge.appleMusicPaceInput;
  }
  // Default to unpaced input for faster startup; the engine will apply bounded output pacing
  // when needed to avoid running finite sources ahead of wall clock.
  return false;
}

export function sanitizeProxyHeaders(
  targetUrl: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) {
    return headers;
  }
  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const sanitized = { ...headers };
  delete (sanitized as Record<string, string>).Host;
  delete (sanitized as Record<string, string>).host;
  if (host.endsWith('blobstore.apple.com')) {
    delete (sanitized as Record<string, string>).authorization;
    delete (sanitized as Record<string, string>).Authorization;
    delete (sanitized as Record<string, string>)['Music-User-Token'];
    delete (sanitized as Record<string, string>)['Media-User-Token'];
    delete (sanitized as Record<string, string>).origin;
    delete (sanitized as Record<string, string>).referer;
  }
  return sanitized;
}

export function buildLicenseHeaders(headers: Record<string, string>): Record<string, string> {
  const token =
    headers['media-user-token'] ??
    headers['music-user-token'] ??
    headers['Media-User-Token'] ??
    headers['Music-User-Token'];
  const ua = headers['user-agent'] ?? headers['User-Agent'];
  const auth = headers.authorization ?? headers.Authorization;
  const payload: Record<string, string> = {
    connection: 'keep-alive',
    accept: 'application/json',
    origin: 'https://music.apple.com',
    referer: 'https://music.apple.com/',
    'accept-encoding': 'gzip, deflate, br',
    'content-type': 'application/json;charset=utf-8',
  };
  if (ua) payload['user-agent'] = ua;
  if (auth) payload.authorization = auth;
  if (token) payload['media-user-token'] = token;
  return payload;
}

export function normalizeLicenseUrl(url?: string): string | null {
  if (!url) return null;
  if (url.includes('play.itunes.apple.com')) {
    return url.replace('play.itunes.apple.com', 'play.music.apple.com');
  }
  return url;
}

export function asId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s.length ? s : undefined;
}

/** What a library track says about itself, as far as finding it in the catalog goes. */
export interface CatalogMatchWanted {
  name?: string;
  artistName?: string;
  albumName?: string;
  durationMs?: number;
}

const FEAT = String.raw`(?:feat\.?|ft\.?|featuring)`;
const FEAT_IN_BRACKETS = new RegExp(String.raw`\s*[([]\s*${FEAT}\s[^)\]]*[)\]]`, 'gi');
const FEAT_TRAILING = new RegExp(String.raw`\s+${FEAT}\s.*$`, 'i');
const ARTIST_SEPARATOR = new RegExp(String.raw`\s*(?:,|&|\s${FEAT}\s|\sand\s|\sx\s)\s*`, 'i');
/** How far two releases of one recording may differ in length and still be taken for it. */
const SAME_RECORDING_MS = 3000;

const norm = (value?: string): string => (value ?? '').normalize('NFC').trim().toLowerCase();
/** A title or album without its guest credits: "Angels (feat. Norah Jones)" is "angels". */
const withoutGuests = (value?: string): string =>
  norm(value).replace(FEAT_IN_BRACKETS, '').replace(FEAT_TRAILING, '').trim();
const artistsOf = (value?: string): string[] =>
  norm(value)
    .split(ARTIST_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);

/**
 * The catalog song that is the library track, out of what a catalog search returned.
 *
 * Name, artist and album to the letter first. Apple reissues an album under a new catalog id and
 * moves the guests around while doing so: "Angels (feat. Norah Jones)" by "Wax Poetic" comes back
 * as "Angels" by "Wax Poetic, İlhan Erşahin & Norah Jones". So the second look leaves the guest
 * credits out of title and album, wants every artist of one side named on the other, and holds the
 * two to the same length where both state one. A remix, a live take or the same song on another album stays a miss:
 * playing nothing is better than playing the wrong song.
 */
export function pickCatalogMatch(wanted: CatalogMatchWanted, songs: unknown[]): string | null {
  if (!wanted.name || !wanted.artistName) return null;
  const candidates = songs
    .map((song: any) => ({ id: asId(song?.id), attrs: song?.attributes ?? {} }))
    .filter((song) => song.id);
  const wantAlbum = norm(wanted.albumName);
  const exact = candidates.find(
    ({ attrs }) =>
      norm(attrs.name) === norm(wanted.name) &&
      norm(attrs.artistName) === norm(wanted.artistName) &&
      (!wantAlbum || norm(attrs.albumName) === wantAlbum),
  );
  if (exact) return exact.id ?? null;

  // Without the album there is too little to go by: another session of the same song by the same
  // people can be within seconds of this one.
  if (!wantAlbum) return null;
  const wantArtists = artistsOf(wanted.artistName);
  const sameRecording = candidates.find(({ attrs }) => {
    if (withoutGuests(attrs.name) !== withoutGuests(wanted.name)) return false;
    if (withoutGuests(attrs.albumName) !== withoutGuests(wanted.albumName)) return false;
    const artists = artistsOf(attrs.artistName);
    if (!artists.length || !wantArtists.length) return false;
    const [fewer, more] = artists.length < wantArtists.length ? [artists, wantArtists] : [wantArtists, artists];
    if (!fewer.every((artist) => more.includes(artist))) return false;
    const length = Number(attrs.durationInMillis);
    if (!wanted.durationMs || !Number.isFinite(length)) return true;
    return Math.abs(length - wanted.durationMs) <= SAME_RECORDING_MS;
  });
  return sameRecording?.id ?? null;
}

/** What Apple's webPlayback says when it will not hand out a song. */
export interface WebPlaybackRefusal {
  failureType?: string;
  customerMessage?: string;
}

/** The failure type of an explicit song on an account that is set to clean music only. */
export const EXPLICIT_RESTRICTED = '3082';

/**
 * Whether a refusal is about the account rather than the song: asking for another release of
 * the same song gets the same answer, so there is no point looking for one.
 */
export function refusesTheAccount(refusal: WebPlaybackRefusal | undefined): boolean {
  return refusal?.failureType === EXPLICIT_RESTRICTED;
}

/**
 * Why a song would not play, in words that reach the listener.
 *
 * Apple's own message for an explicit song on a clean-only account sends people to iTunes or a
 * phone's settings. What clears it is the setting on music.apple.com, set to Explicit even when
 * Content Restrictions already reads Off.
 */
export function webPlaybackRefusalReason(refusal: WebPlaybackRefusal): string {
  if (refusal.failureType === EXPLICIT_RESTRICTED) {
    return (
      `apple music refused an explicit song (${EXPLICIT_RESTRICTED}): this Apple account only allows clean music. ` +
      'To allow explicit songs, open Settings on music.apple.com, turn Content Restrictions on and set Music to ' +
      'Explicit, also when the switch already reads Off.'
    );
  }
  const details = [refusal.failureType, refusal.customerMessage].filter(Boolean);
  return details.length
    ? `apple music webPlayback missing songList (${details.join(' | ')})`
    : 'apple music webPlayback missing songList';
}

/**
 * Why Apple's license server turned a request down, or null when its answer carries a license.
 *
 * A refusal comes back as a 200 with no license and a non-zero `status`, with `errorCode` beside
 * it: `{"status": -1003}` for an id Apple will not license. Neither field was read, so every
 * refusal reached the listener as "drm unavailable" and reached the log as "No license in
 * response", which leaves nothing to go on when a listener reports it.
 */
export function licenseRefusalReason(answer: unknown): string | null {
  const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
  const status = record.status;
  const refusedByStatus = status !== undefined && status !== null && status !== 0 && status !== '0';
  const saysFailure = Boolean(record.failureType) || Boolean(record.message);
  if (typeof record.license === 'string' && record.license && !refusedByStatus && !saysFailure) {
    return null;
  }
  const details = [
    refusedByStatus ? `status ${String(status)}` : undefined,
    record.errorCode !== undefined && record.errorCode !== null ? `error ${String(record.errorCode)}` : undefined,
    typeof record.failureType === 'string' && record.failureType ? `failure ${record.failureType}` : undefined,
    typeof record.message === 'string' && record.message ? record.message : undefined,
  ].filter(Boolean);
  return details.length ? `apple music license refused (${details.join(', ')})` : 'apple music license refused';
}
