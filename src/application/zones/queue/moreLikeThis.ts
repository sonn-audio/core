import { detectServiceFromAudiopath } from '@/domain/zones/audiopath';
import type { ContentPort } from '@/ports/ContentPort';
import type { BrowsableService } from '@/ports/ContentTypes';
import type { QueueItem } from '@/ports/types/queueTypes';

/** How many artists beside the seed's are asked for, and how many of them are drawn on. */
const NEIGHBOURS_ASKED = 10;
const NEIGHBOURS_USED = 5;
/** How much of an artist's list is asked for: a service lists what the artist is known for first. */
const ARTIST_SONGS = 30;
/** How many songs one neighbour may bring, so no single act takes the run over. */
const PER_NEIGHBOUR = 2;

export type MoreLikeThisDeps = {
  content: Pick<ContentPort, 'resolveMetadata' | 'listBrowsableServices' | 'providerForAudiopath' | 'globalSearch'>;
  /** The tracks an artist plays as, in the service's own order: what playing the artist would queue. */
  artistTracks: (artistId: string, limit: number) => Promise<QueueItem[]>;
  /** Injected for tests; `Math.random` otherwise. */
  random?: () => number;
};

/**
 * Tracks that go with one, for a queue that is to keep playing after its last.
 *
 * No service here but one offers a station for a song, so this is built from what they all have:
 * the artist of the track, the artists the service itself puts beside that one, and what each of
 * them is best known for. Two songs at most from each neighbour and the rest from the artist, taken
 * in turns so the same act is not heard twice in a row.
 *
 * A service that names no neighbours (a folder of files has no editor) gives the artist's own songs
 * and nothing else. A track whose artist the service did not state is looked up by the artist's
 * name, and one the service has nobody of that name for gives nothing: the queue then ends where
 * it ended before. Nothing is made up to fill the gap.
 *
 * `queue` is what the room already holds. A song in it is not offered again, by its id or by its
 * name and artist, since the same recording comes back under another id on a compilation.
 */
export async function moreLikeThis(
  deps: MoreLikeThisDeps,
  seed: QueueItem,
  queue: readonly QueueItem[],
  want: number,
): Promise<QueueItem[]> {
  const random = deps.random ?? Math.random;
  if (want <= 0) {
    return [];
  }
  const service = serviceOf(deps.content, seed.audiopath);
  const meta = await deps.content.resolveMetadata(seed.audiopath).catch(() => null);
  // A row out of a listing often names its artist without saying where that artist is kept.
  const artistId =
    meta?.place?.artistId ?? (await artistNamed(deps.content, service, seed.artist || meta?.artist || ''));
  if (!artistId) {
    return [];
  }
  const beside = service?.relatedArtists
    ? await service.relatedArtists(artistId, NEIGHBOURS_ASKED).catch(() => [])
    : [];
  const neighbours = shuffled(
    [...new Set(beside.map((artist) => artist.audiopath ?? artist.id).filter((id) => id && id !== artistId))],
    random,
  ).slice(0, NEIGHBOURS_USED);

  const [own, ...theirs] = await Promise.all(
    [artistId, ...neighbours].map((id) => deps.artistTracks(id, ARTIST_SONGS).catch(() => [])),
  );

  const taken = new Set<string>();
  for (const item of queue) {
    taken.add(item.audiopath);
    taken.add(songKey(item));
  }
  const fresh = (items: QueueItem[]): QueueItem[] =>
    shuffled(items.slice(0, ARTIST_SONGS), random).filter((item) => {
      if (!item.audiopath || taken.has(item.audiopath) || taken.has(songKey(item))) {
        return false;
      }
      taken.add(item.audiopath);
      taken.add(songKey(item));
      return true;
    });

  const fromNeighbours = theirs.map((items) => fresh(items).slice(0, PER_NEIGHBOUR));
  const fromArtist = fresh(own ?? []);

  // In turns: one of each neighbour, then one of the artist, and round again.
  const turns: QueueItem[][] = [...fromNeighbours, fromArtist].filter((items) => items.length > 0);
  const picked: QueueItem[] = [];
  while (picked.length < want && turns.some((items) => items.length > 0)) {
    for (const items of turns) {
      const next = items.shift();
      if (next && picked.length < want) {
        picked.push(next);
      }
    }
  }
  return picked;
}

/** The configured service a track came from: the account named in the path, else the first of its kind. */
function serviceOf(
  content: MoreLikeThisDeps['content'],
  audiopath: string,
): BrowsableService | undefined {
  const owner = /^library[:-]/i.test(audiopath)
    ? 'library'
    : (content.providerForAudiopath(audiopath) ?? detectServiceFromAudiopath(audiopath));
  const candidates = content.listBrowsableServices().filter((service) => service.provider === owner);
  // A second account of a service is `spotify:<account>` as a key and `spotify@<account>:` in a path.
  return (
    candidates.find(({ key }) => audiopath.startsWith(`${key}:`) || audiopath.startsWith(`${key.replace(':', '@')}:`)) ??
    candidates[0]
  );
}

/**
 * The artist of this name on a service, by its search. Only one of exactly that name: a search for
 * "Múm" that answers "Mumford & Sons" would fill the room with a stranger's songs.
 */
async function artistNamed(
  content: MoreLikeThisDeps['content'],
  service: BrowsableService | undefined,
  credited: string,
): Promise<string | undefined> {
  const name = leadArtist(credited);
  if (!service?.searchSource || !name) {
    return undefined;
  }
  const found = await content.globalSearch(`${service.searchSource}:artist#3`, name).catch(() => null);
  const hit = (found?.result.artists ?? []).find((artist) => sameName(artist.name, name));
  return hit ? (hit.audiopath ?? hit.id) : undefined;
}

/** The first of the artists a track is credited to. */
function leadArtist(credited: string): string {
  return (credited.split(/,|&|\bfeat\b|\bft\b/i)[0] ?? '').trim();
}

function sameName(a: string, b: string): boolean {
  const plain = (value: string): string =>
    value.toLowerCase().normalize('NFC').replace(/^the\s+/, '').replace(/[^\p{L}\p{N}]+/gu, '');
  return plain(a) === plain(b);
}

/** A song by what a listener would call it: the name without its bracketed version, and the first artist. */
function songKey(item: QueueItem): string {
  const title = item.title
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ')
    .replace(/\s+-\s+[^-]*\b(remaster(ed)?|version|edit|mix|mono|stereo|live)\b[^-]*$/i, '');
  return `${title.trim().toLowerCase()}\n${leadArtist(item.artist).toLowerCase()}`;
}

function shuffled<T>(items: T[], random: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
