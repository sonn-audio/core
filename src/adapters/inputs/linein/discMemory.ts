import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';
import type { ApiDisc, ApiRecord } from '@/domain/zones/apiTypes';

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
  /** Which album it is, once enough was heard, and all of its songs. */
  album?: string;
  songs?: Record<string, DiscTitle>;
};
type Kept = Record<string, Record<string, Disc>>;
type Cd = {
  id: string;
  songs: Record<string, DiscTitle>;
  /** The titles that were recognized on it. */
  heard: string[];
};
/** Every disc that was known once, the last one played first. */
type Shelf = Record<string, Cd[]>;

/** One song on the right place can be chance: every single has a first track. */
const ENOUGH = 2;

/**
 * What is on the discs of a changer. A recognized song says little about its disc, as it is on many albums; two of
 * them, each on its own place, are together on hardly more than one. From then on every track has its title before it
 * is heard, and they all have the same sleeve.
 *
 * Each track is still listened to. Another song than was kept means that somebody put in another disc. The one that
 * was there stays on the shelf, and is known by one song when it comes back.
 */
export class DiscMemory {
  private readonly log = createLogger('Audio', 'DiscMemory');
  private kept: Kept = {};
  private shelf: Shelf = {};
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly lookup: AlbumLookup,
  ) {}

  public async load(): Promise<void> {
    const stored = await readJson<{ discs: Kept; shelf: Shelf }>(this.file);
    if (!stored?.discs || !stored.shelf) return;
    this.kept = stored.discs;
    this.shelf = stored.shelf;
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

  /** Every disc that was known once, also those that are no longer in the changer; the last one played first. */
  public everHeard(inputId: string): ApiRecord[] {
    return (this.shelf[inputId] ?? []).map(({ id, songs }) => recordOf(id, songs));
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
      if (this.lay(inputId, discs[disc]!, before.title!)) await this.save();
      return before;
    }
    const known = (discs[disc] ??= { heard: {} });
    const found = await this.albumsWith(heard, track);
    const { title, artist, album, coverurl, duration } = heard;
    known.heard[track] = { title, artist, album, coverurl, duration, albums: found.map(({ album: id, count }) => ({ album: id, count })) };
    const together = albumOf(Object.values(known.heard)) ?? this.back(inputId, track, heard);
    if (together) {
      const songs = await this.lookup.songsOf(together).catch(() => []);
      if (songs.length) {
        known.album = together;
        known.songs = Object.fromEntries(songs.map((song) => [song.number, titleOf(song)]));
        for (const { title: name } of Object.values(known.heard)) this.lay(inputId, known, name!);
        this.log.info('disc in the changer known', { inputId, disc, album: songs[0]!.albumName, tracks: songs.length });
      }
    }
    await this.save();
    return this.recall(inputId, disc, track) ?? heard;
  }

  private async save(): Promise<void> {
    await writeJson(this.file, { discs: this.kept, shelf: this.shelf }).catch((error: unknown) => {
      this.log.warn('discs of the changer not kept', { message: error instanceof Error ? error.message : String(error) });
    });
  }

  /** Puts a known disc that plays in front on the shelf. True when that is new. */
  private lay(inputId: string, { album, songs }: Disc, title: string): boolean {
    if (!album || !songs) return false;
    const shelf = this.shelf[inputId] ?? [];
    const was = shelf.find(({ id }) => id === album);
    if (was && was === shelf[0] && was.heard.includes(title)) return false;
    const heard = [...new Set([...(was?.heard ?? []), title])];
    // What was taken for another disc on the strength of the same songs was this one.
    const others = shelf.filter((cd) => cd !== was && !cd.heard.every((one) => heard.includes(one)));
    this.shelf[inputId] = [{ id: album, songs, heard }, ...others];
    return true;
  }

  /** The disc from the shelf that has this song on this place, unless it is in the changer already. */
  private back(inputId: string, track: number, heard: DiscTitle): string | null {
    const inside = Object.values(this.kept[inputId] ?? {}).map(({ album }) => album);
    const found = (this.shelf[inputId] ?? []).find(({ id, songs }) =>
      !inside.includes(id) && sameTitle(songs[track]?.title, heard.title) && sameArtist(songs[track]!.artist ?? '', heard.artist ?? ''));
    return found?.id ?? null;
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

/** How the catalogue signs the songs of many a soundtrack, whoever plays them. */
export const ANYBODY = 'Various Artists';

/** An album as it is listed. It is by whoever has more than half of its songs. */
export function recordOf(id: string, songs: Record<string, DiscTitle>): ApiRecord {
  const tracks = Object.entries(songs)
    .map(([track, { title = '', artist = '', duration = 0 }]) => ({ track: Number(track), title, artist, duration }))
    .sort((a, b) => a.track - b.track);
  const first = Object.values(songs)[0];
  const counts = new Map<string, number>();
  tracks.forEach(({ artist }) => counts.set(artist, (counts.get(artist) ?? 0) + 1));
  const [most] = [...counts].sort((a, b) => b[1] - a[1]);
  const artist = most && most[0] !== ANYBODY && most[1] > tracks.length / 2 ? most[0] : '';
  return { id, album: first?.album ?? '', artist, coverUrl: first?.coverurl ?? null, tracks };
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
