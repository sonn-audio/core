import { COVER_ART_NOW_PLAYING_SIZE, resizeCoverUrl } from '@/shared/coverArt';

/** A song as an album has it. */
export type AlbumSong = {
  /** The album, and which of its discs. */
  album: string;
  number: number;
  /** How many songs that disc has. */
  count: number;
  title: string;
  artist: string;
  albumName: string;
  coverurl?: string;
  /** The album is by several acts, as a compilation is. */
  gathered?: boolean;
  duration?: number;
};

export type AlbumLookup = {
  /** Every album that has the song. */
  albumsWith(title: string, artist: string): Promise<AlbumSong[]>;
  songsOf(album: string): Promise<AlbumSong[]>;
  /** The song with this number at Apple Music, on the album that number belongs to. */
  song(appleId: string): Promise<AlbumSong[]>;
};

type Entry = {
  wrapperType?: string;
  collectionId?: number;
  collectionName?: string;
  collectionArtistName?: string;
  discNumber?: number;
  trackNumber?: number;
  trackCount?: number;
  trackName?: string;
  artistName?: string;
  artworkUrl100?: string;
  trackTimeMillis?: number;
};

const TIMEOUT_MS = 15_000;

/**
 * Which songs are on which album, from Apple's open catalogue; it needs no account. Every country has its own, and
 * many a record that came out in Europe is without its songs in the American one, so several are asked.
 */
export function createAppleAlbumLookup(countries: string[]): AlbumLookup {
  const ask = async (country: string, path: string, query: Record<string, string>): Promise<AlbumSong[]> => {
    const response = await fetch(`https://itunes.apple.com/${path}?${new URLSearchParams({ ...query, entity: 'song', limit: '200', country })}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`itunes ${path} answered ${response.status}`);
    const { results } = (await response.json()) as { results?: Entry[] };
    return (results ?? []).flatMap((entry) => toSong(entry) ?? []);
  };
  /** The first country that has it. */
  const first = async (id: string): Promise<AlbumSong[]> => {
    let failed: unknown;
    for (const country of countries) {
      try {
        const songs = await ask(country, 'lookup', { id });
        if (songs.length) return songs;
      } catch (error) {
        failed = error;
      }
    }
    if (failed) throw failed;
    return [];
  };
  /** What they have together, each song on an album once. */
  const all = async (term: string): Promise<AlbumSong[]> => {
    const answers = await Promise.allSettled(countries.map((country) => ask(country, 'search', { term })));
    const found = answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
    if (!found.length) throw (answers[0] as PromiseRejectedResult).reason;
    return [...new Map(found.reverse().flat().map((song) => [`${song.album}/${song.number}`, song])).values()];
  };
  return {
    albumsWith: (title, artist) => all(`${artist} ${title}`),
    song: first,
    songsOf: async (album) => (await first(album.split('/')[0]!)).filter((song) => song.album === album),
  };
}

function toSong(entry: Entry): AlbumSong | null {
  if (entry.wrapperType !== 'track' || !entry.collectionId || !entry.trackNumber || !entry.trackName) return null;
  return {
    album: `${entry.collectionId}/${entry.discNumber ?? 1}`,
    number: entry.trackNumber,
    count: entry.trackCount ?? 0,
    title: entry.trackName,
    artist: entry.artistName ?? '',
    albumName: entry.collectionName ?? '',
    ...(entry.artworkUrl100 ? { coverurl: resizeCoverUrl(entry.artworkUrl100, COVER_ART_NOW_PLAYING_SIZE) } : {}),
    ...(entry.collectionArtistName === 'Various Artists' ? { gathered: true } : {}),
    ...(entry.trackTimeMillis ? { duration: Math.round(entry.trackTimeMillis / 1000) } : {}),
  };
}
