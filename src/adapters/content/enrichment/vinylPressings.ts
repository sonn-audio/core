/** How an album is divided over the sides of its vinyl, from MusicBrainz. */
import { patiently, releaseGroupsOf } from '@/adapters/content/enrichment/albumCover';
import { musicBrainzJson } from '@/adapters/content/enrichment/musicBrainz';

/** `side` runs on over the records of a set: C is the front of the second. */
export type PressedSong = { side: string; place: number; title: string };

type Release = { media?: Array<{ format?: string | null; tracks?: Array<{ number?: string; title?: string }> }> };
type Releases = { 'release-count'?: number; releases?: Release[] };

/** Nobody is waiting for it, so a busy server gets the time. */
const RETRY_AFTER_MS = [2000, 5000, 10_000, 20_000, 40_000, 60_000, 60_000];
/** An album that came out in very many ways has its vinyl among the first of them. */
const MOST = 200;
/** Their songs come along, and a hundred take longer than a request may. */
const PAGE = '25';
/** Of albums with the same name, as many as are looked at. */
const GROUPS = 3;

/**
 * Every pressing of which the sides are written down; empty when there is none. Rejects when it could not be asked,
 * also not after a few tries.
 */
export async function fetchPressings(album: string, artist: string, retryAfterMs: number[] = RETRY_AFTER_MS): Promise<PressedSong[][]> {
  const groups = await releaseGroupsOf(album, artist, retryAfterMs);
  const found: PressedSong[][] = [];
  for (const { id } of groups.slice(0, GROUPS)) {
    for (let offset = 0; offset < MOST; ) {
      const page = await patiently(retryAfterMs, () =>
        musicBrainzJson<Releases>('release', { 'release-group': id!, inc: 'recordings', limit: PAGE, offset: String(offset) }));
      const releases = page?.releases ?? [];
      found.push(...releases.flatMap((release) => pressingOf(release) ?? []));
      offset += releases.length;
      if (!releases.length || offset >= (page?.['release-count'] ?? 0)) break;
    }
  }
  return found;
}

function pressingOf({ media = [] }: Release): [PressedSong[]] | null {
  const vinyl = media.filter(({ format }) => /vinyl/i.test(format ?? ''));
  const songs = vinyl.flatMap(({ tracks = [] }) =>
    tracks.map(({ number = '', title = '' }) => {
      const [, side, place] = /^([A-Z]{1,2})[-. ]?(\d*)$/i.exec(number.trim()) ?? [];
      return side ? { side: side.toUpperCase(), place: Number(place || 1), title } : null;
    }));
  const sides = songs.filter((song) => song !== null);
  // Numbered on without letters, or every record of the set from A again: the sides cannot be told apart.
  const once = new Set(sides.map(({ side, place }) => `${side}${place}`));
  return sides.length > 0 && sides.length === songs.length && once.size === sides.length ? [sides] : null;
}

