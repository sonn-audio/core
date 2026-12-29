import type { AlbumLookup, AlbumSong } from '@/adapters/inputs/linein/discMemory';

type Entry = {
  wrapperType?: string;
  collectionId?: number;
  collectionName?: string;
  discNumber?: number;
  trackNumber?: number;
  trackCount?: number;
  trackName?: string;
  artistName?: string;
  artworkUrl100?: string;
  trackTimeMillis?: number;
};

const TIMEOUT_MS = 15_000;

/** Which songs are on which album, from Apple's open catalogue; it needs no account. */
export function createAppleAlbumLookup(country: string): AlbumLookup {
  const ask = async (path: string, query: Record<string, string>): Promise<AlbumSong[]> => {
    const response = await fetch(`https://itunes.apple.com/${path}?${new URLSearchParams({ ...query, entity: 'song', limit: '200', country })}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`itunes ${path} answered ${response.status}`);
    const { results } = (await response.json()) as { results?: Entry[] };
    return (results ?? []).flatMap((entry) => toSong(entry) ?? []);
  };
  return {
    albumsWith: (title, artist) => ask('search', { term: `${artist} ${title}` }),
    song: (appleId) => ask('lookup', { id: appleId }),
    songsOf: async (album) => (await ask('lookup', { id: album.split('/')[0]! })).filter((song) => song.album === album),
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
    ...(entry.artworkUrl100 ? { coverurl: entry.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') } : {}),
    ...(entry.trackTimeMillis ? { duration: Math.round(entry.trackTimeMillis / 1000) } : {}),
  };
}
