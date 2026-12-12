import type { ZoneContext } from '@/application/zones/internal/zoneTypes';

/** How long a provider's last word on a zone still explains why that zone is not playing. */
export const PLAYBACK_ERROR_EXPLAINS_FOR_MS = 30_000;

/** What the provider last reported for this zone, when that was recent enough to be the cause. */
export function recentPlaybackErrorReason(
  ctx: Pick<ZoneContext, 'lastPlaybackErrorReason' | 'lastPlaybackErrorAt'>,
  now: number = Date.now(),
): string | undefined {
  const reason = ctx.lastPlaybackErrorReason?.trim();
  if (!reason || !ctx.lastPlaybackErrorAt || now - ctx.lastPlaybackErrorAt > PLAYBACK_ERROR_EXPLAINS_FOR_MS) {
    return undefined;
  }
  return reason;
}

/**
 * Whether an error is a service refusing the account, read off its shape.
 *
 * The content adapters throw `ProviderUnavailableError` for that; this layer may not import an
 * adapter's class, and does not need to — the name and the reason are the whole of it.
 */
export function serviceRefusalOf(error: unknown): 'auth' | 'denied' | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const { name, reason } = error as { name?: unknown; reason?: unknown };
  if (name !== 'ProviderUnavailableError') {
    return null;
  }
  return reason === 'auth' || reason === 'denied' ? reason : null;
}

/** How a zone's error reason reads when Spotify was left playing where it was; see below. */
const PLAYING_ELSEWHERE = 'spotify playing on ';

/**
 * The device Spotify is playing on, when that is why a start was refused.
 *
 * With taking over switched off, a room does not start an account that is playing on a phone or a
 * speaker of somebody else's. The Soloist adapter throws `SpotifyPlayingElsewhereError` for it;
 * read off its shape for the same reason as {@link serviceRefusalOf}.
 */
export function playingElsewhereOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const { name, device } = error as { name?: unknown; device?: unknown };
  return name === 'SpotifyPlayingElsewhereError' && typeof device === 'string' ? device : null;
}

/** The reason a zone records for a start refused because Spotify plays on `device`. */
export function playingElsewhereReason(device: string): string {
  return `${PLAYING_ELSEWHERE}${device}`;
}

/** The device named in a reason from {@link playingElsewhereReason}; null for any other reason. */
export function playingElsewhereDevice(reason: string | undefined): string | null {
  const trimmed = reason?.trim() ?? '';
  return trimmed.toLowerCase().startsWith(PLAYING_ELSEWHERE) ? trimmed.slice(PLAYING_ELSEWHERE.length) : null;
}

/**
 * Whether the start tried since `since` was refused for a reason that holds for every track.
 *
 * Spotify playing on another device is not the track: the next one would be refused the same way,
 * so the walk past tracks that would not start ends at the first.
 */
export function refusedForEveryTrack(
  ctx: Pick<ZoneContext, 'lastPlaybackErrorReason' | 'lastPlaybackErrorAt'>,
  since: number,
): boolean {
  return (ctx.lastPlaybackErrorAt ?? 0) >= since && playingElsewhereDevice(ctx.lastPlaybackErrorReason) !== null;
}
