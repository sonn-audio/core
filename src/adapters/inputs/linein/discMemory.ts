import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';
import type { ApiDisc } from '@/domain/zones/apiTypes';

export type DiscTitle = {
  title?: string;
  artist?: string;
  album?: string;
  coverurl?: string;
  /** In seconds. */
  duration?: number;
};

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
  duration?: number;
};

export type AlbumLookup = {
  /** Every album that has the song. */
  albumsWith(title: string, artist: string): Promise<AlbumSong[]>;
  songsOf(album: string): Promise<AlbumSong[]>;
  /** The song with this number at Apple Music, on the album that number belongs to. */
  song(appleId: string): Promise<AlbumSong[]>;
};

type Heard = DiscTitle & { albums: Array<{ album: string; count: number }> };
type Disc = {
  /** What was recognized, by track. */
  heard: Record<string, Heard>;
  /** The whole disc, once enough was heard to know which album it is. */
  songs?: Record<string, DiscTitle>;
};
type Kept = Record<string, Record<string, Disc>>;

/** One song on the right place can be chance: every single has a first track. */
const ENOUGH = 2;

/**
 * What is on the discs of a changer. A recognized song says little about its disc, as it is on many albums; two of
 * them, each on its own place, are together on hardly more than one. From then on every track has its title before it
 * is heard, and they all have the same sleeve.
 *
 * Each track is still listened to. Another song than was kept means that somebody put in another disc.
 */
export class DiscMemory {
  private readonly log = createLogger('Audio', 'DiscMemory');
  private kept: Kept = {};
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly lookup: AlbumLookup,
  ) {}

  public async load(): Promise<void> {
    const stored = await readJson<Kept>(this.file);
    if (stored && typeof stored === 'object') this.kept = stored;
  }

  public recall(inputId: string, disc: number, track: number): DiscTitle | null {
    const known = this.kept[inputId]?.[disc];
    const heard = known?.heard[track];
    if (known?.songs?.[track]) return known.songs[track]!;
    if (!heard) return null;
    const { albums: _albums, ...title } = heard;
    return title;
  }

  /**
   * What the discs seem to be. With enough heard that is the album and all of its songs; before that it is an album
   * one of the recognized songs came with, and no songs, as it can be on many.
   */
  public contents(inputId: string): ApiDisc[] {
    return Object.entries(this.kept[inputId] ?? {}).flatMap(([disc, { heard, songs }]) => {
      const tracks = Object.entries(songs ?? {})
        .map(([track, { title = '', artist = '', duration = 0 }]) => ({ track: Number(track), title, artist, duration }))
        .sort((a, b) => a.track - b.track);
      const from: DiscTitle | undefined = tracks[0] ? songs![tracks[0].track] : Object.values(heard).at(-1);
      if (!from?.album) return [];
      const artist = tracks.every((song) => song.artist === from.artist) ? from.artist ?? '' : '';
      return [{ disc: Number(disc), album: from.album, artist, coverUrl: from.coverurl ?? null, tracks }];
    });
  }

  /** Takes in what was recognized, and answers with what the track is called from now on. */
  public learn(inputId: string, disc: number, track: number, heard: DiscTitle): Promise<DiscTitle> {
    const learned = this.last.then(() => this.take(inputId, disc, track, heard));
    this.last = learned.catch(() => undefined);
    return learned;
  }

  private async take(inputId: string, disc: number, track: number, heard: DiscTitle): Promise<DiscTitle> {
    if (!heard.title) return heard;
    const discs = (this.kept[inputId] ??= {});
    const before = this.recall(inputId, disc, track);
    // A track past the end of the album is another disc too.
    const other = before ? !sameTitle(before.title, heard.title) : discs[disc]?.songs !== undefined;
    if (other) {
      this.log.info('another disc in the changer', { inputId, disc, track, was: before?.title ?? '', is: heard.title });
      delete discs[disc];
    } else if (before && (discs[disc]!.songs || discs[disc]!.heard[track]!.albums.length)) {
      return before;
    }
    const known = (discs[disc] ??= { heard: {} });
    const found = await this.albumsWith(heard, track);
    const { title, artist, album, coverurl, duration } = heard;
    known.heard[track] = { title, artist, album, coverurl, duration, albums: found.map(({ album: id, count }) => ({ album: id, count })) };
    const together = albumOf(Object.values(known.heard));
    if (together) {
      const songs = await this.lookup.songsOf(together).catch(() => []);
      if (songs.length) {
        known.songs = Object.fromEntries(songs.map((song) => [song.number, titleOf(song)]));
        this.log.info('disc in the changer known', { inputId, disc, album: songs[0]!.albumName, tracks: songs.length });
      }
    }
    await writeJson(this.file, this.kept).catch((error: unknown) => {
      this.log.warn('discs of the changer not kept', { message: error instanceof Error ? error.message : String(error) });
    });
    return this.recall(inputId, disc, track) ?? heard;
  }

  private async albumsWith({ title, artist }: DiscTitle, track: number): Promise<AlbumSong[]> {
    if (!title || !artist) return [];
    try {
      const songs = await this.lookup.albumsWith(plain(title), plain(artist));
      return songs.filter((song) => song.number === track && sameTitle(song.title, title) && sameArtist(song.artist, artist));
    } catch (error) {
      this.log.debug('albums of a song not found', { title, message: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }
}

/** The album that has all of them on their place. Of several, the shortest: the others have extras this disc need not have. */
function albumOf(tracks: Heard[]): string | null {
  const placed = tracks.filter(({ albums }) => albums.length);
  if (placed.length < ENOUGH) return null;
  const all = placed[0]!.albums.filter(({ album }) => placed.every(({ albums }) => albums.some((other) => other.album === album)));
  return all.sort((a, b) => a.count - b.count)[0]?.album ?? null;
}

export function titleOf({ title, artist, albumName, coverurl, duration }: AlbumSong): DiscTitle {
  return { title, artist, album: albumName, ...(coverurl ? { coverurl } : {}), ...(duration ? { duration } : {}) };
}

/** Without what differs between releases: "(Remastered 2024)", "[feat. ...]", " - Single Version". */
export function plain(text: string): string {
  const short = text.replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s.*$/, '').trim();
  return short || text.trim();
}

function key(text: string): string {
  const letters = plain(text).normalize('NFKD').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
  return letters || text.trim().toLowerCase();
}

export function sameTitle(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && key(a) === key(b);
}

/** One of them can name the guests as well. */
export function sameArtist(a: string, b: string): boolean {
  const [one, two] = [key(a), key(b)];
  return one.includes(two) || two.includes(one);
}
