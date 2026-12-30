import type { AlbumLookup, AlbumSong } from '@/shared/appleAlbumLookup';
import { sameTitle, sharesArtist } from '@/shared/sameSong';

/** Stations repeat their songs all day; this is a few days of several of them. */
const KEPT = 500;
/** A song that is not found is asked for again later: it can be new, or one country did not answer. */
const MISS_MS = 60 * 60 * 1000;

const LIVE = /\b(live|unplugged|karaoke|tribute|instrumental|cover version)\b/i;
const MIXED = /\b(re)?mix(ed)?\b|\bedit\b|\bversion\b/i;
const COLLECTED = /\b(best of|greatest|hits|collection|essentials?|anthology|playlist|now that's what)\b/i;

/** The covers of songs by their title and artist, each asked for once. */
export class SongCovers {
  private readonly kept = new Map<string, { cover: string | null; until: number }>();
  private readonly asked = new Map<string, Promise<string | null>>();

  constructor(private readonly lookup: Pick<AlbumLookup, 'albumsWith'>) {}

  /** What is known without asking: the cover, null when there is none, undefined when it was not asked for. */
  public known(title: string, artist: string): string | null | undefined {
    const id = idOf(title, artist);
    const entry = this.kept.get(id);
    if (!entry || entry.until < Date.now()) return undefined;
    this.kept.delete(id);
    this.kept.set(id, entry);
    return entry.cover;
  }

  /** Rejects when the catalogue cannot be asked, which is not kept. */
  public async find(title: string, artist: string): Promise<string | null> {
    const known = this.known(title, artist);
    if (known !== undefined) return known;
    const id = idOf(title, artist);
    const running = this.asked.get(id);
    if (running) return running;
    const asking = this.lookup
      .albumsWith(title, artist)
      .then((songs) => {
        // Some stations send the title before the artist. The question has the same words either way.
        const cover = coverOf(songs, title, artist) ?? coverOf(songs, artist, title);
        this.kept.delete(id);
        this.kept.set(id, { cover, until: cover ? Infinity : Date.now() + MISS_MS });
        if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
        return cover;
      })
      .finally(() => this.asked.delete(id));
    this.asked.set(id, asking);
    return asking;
  }
}

function idOf(title: string, artist: string): string {
  return `${artist}\n${title}`.toLowerCase();
}

/** The cover of the record the song came out on, before those it was gathered on or played live on. */
function coverOf(songs: AlbumSong[], title: string, artist: string): string | null {
  let best: { cover: string; doubt: number } | null = null;
  for (const song of songs) {
    if (!song.coverurl || !sameTitle(song.title, title) || !sharesArtist(song.artist, artist)) continue;
    const doubt = doubtOf(song, title);
    if (!best || doubt < best.doubt) best = { cover: song.coverurl, doubt };
  }
  return best?.cover ?? null;
}

function doubtOf(song: AlbumSong, title: string): number {
  const other = (words: RegExp, text: string): boolean => words.test(text) && !words.test(title);
  return (
    (other(LIVE, song.title) || other(LIVE, song.albumName) ? 4 : 0) +
    (other(MIXED, song.title) ? 2 : 0) +
    (song.gathered || other(COLLECTED, song.albumName) ? 1 : 0)
  );
}
