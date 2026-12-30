/** The cover of an album, from MusicBrainz and the Cover Art Archive. */
import { EnrichmentUnavailable, escapeMusicBrainzQuery, musicBrainzJson } from '@/adapters/content/enrichment/musicBrainz';
import { COVER_ART_MAX_BYTES, COVER_ART_NOW_PLAYING_SIZE, coverArtArchiveSize } from '@/shared/coverArt';
import { sharesArtist } from '@/shared/sameSong';

const COVER_ART_ARCHIVE = 'https://coverartarchive.org/release-group';
const TIMEOUT_MS = 10_000;
/** MusicBrainz turns many a request away while it is busy, and answers the next. */
const RETRY_AFTER_MS = [2000, 5000, 10_000, 20_000];
/** What an edition adds to the name of its album; "(Volume 2)" is another album and stays. */
const EDITION = /\s*[([][^)\]]*\b(?:remaster(?:ed)?|deluxe|expanded|edition|anniversary|bonus|explicit|(?:cd|dis[ck])\s*\d+)\b[^)\]]*[)\]]/gi;

type ReleaseGroup = {
  id?: string;
  title?: string;
  'primary-type'?: string;
  'artist-credit'?: Array<{ name?: string; artist?: { name?: string } }>;
};

export type AlbumCover = { data: Buffer; extension: '.jpg' | '.png' | '.webp' };

/**
 * Null when the album or its cover is not known there. Rejects with {@link EnrichmentUnavailable}
 * when it could not be asked, also not after a few tries: that says nothing about the album.
 */
export async function fetchAlbumCover(album: string, artist: string, retryAfterMs: number[] = RETRY_AFTER_MS): Promise<AlbumCover | null> {
  const same = await releaseGroupsOf(album, artist, retryAfterMs);
  // A single is often named after its album.
  const id = (same.find((group) => group['primary-type'] === 'Album') ?? same[0])?.id;
  return id ? patiently(retryAfterMs, () => frontOf(id)) : null;
}

/** The albums with that name, by that artist; without an artist, as for a compilation, by anyone. */
export async function releaseGroupsOf(album: string, artist: string, retryAfterMs: number[]): Promise<ReleaseGroup[]> {
  // One catalogue has "The Best of" where the other has "Best of".
  const name = (album.replace(EDITION, '').trim() || album.trim()).replace(/^the\s+(?=\S)/i, '');
  // The artist only ranks: left in as a condition it hides an act that is credited without its "The".
  const by = artist.trim() ? ` artist:"${escapeMusicBrainzQuery(artist.trim())}"` : '';
  const query = `releasegroup:"${escapeMusicBrainzQuery(name)}"${by}`;
  const found = await patiently(retryAfterMs, () => musicBrainzJson<{ 'release-groups'?: ReleaseGroup[] }>('release-group', { query, limit: '10' }));
  return (found?.['release-groups'] ?? []).filter(
    (group) =>
      group.id &&
      lettersOf((group.title ?? '').replace(/^the\s+(?=\S)/i, '')) === lettersOf(name) &&
      (!by || (group['artist-credit'] ?? []).some((credit) => [credit.name, credit.artist?.name].some((act) => act && sharesArtist(act, artist)))),
  );
}

/** Asked for the album and not for one release of it: most releases have no picture, and one is enough. */
async function frontOf(id: string): Promise<AlbumCover | null> {
  try {
    const response = await fetch(`${COVER_ART_ARCHIVE}/${encodeURIComponent(id)}/front-${coverArtArchiveSize(COVER_ART_NOW_PLAYING_SIZE)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 404) return null;
    if (!response.ok) throw new EnrichmentUnavailable(`cover art archive ${response.status}`);
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length || data.length > COVER_ART_MAX_BYTES) return null;
    return { data, extension: type.includes('png') ? '.png' : type.includes('webp') ? '.webp' : '.jpg' };
  } catch (error) {
    if (error instanceof EnrichmentUnavailable) throw error;
    throw new EnrichmentUnavailable(error instanceof Error ? error.message : String(error));
  }
}

export async function patiently<T>(retryAfterMs: number[], ask: () => Promise<T>): Promise<T> {
  for (const wait of retryAfterMs) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof EnrichmentUnavailable)) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  }
  return ask();
}

function lettersOf(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '') || text.trim().toLowerCase();
}
