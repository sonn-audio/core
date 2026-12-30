import type { PressedSong } from '@/adapters/content/enrichment/vinylPressings';
import type { ApiRecord, ApiRecordSide } from '@/domain/zones/apiTypes';
import { createLogger } from '@/shared/logging/logger';
import { sameTitle } from '@/shared/sameSong';
import { readJson, writeJson } from '@/shared/utils/file';

/** The side and the place on it of every song, by its number on the album. */
type Sides = Record<string, { side: string; place: number }>;
/** `sides` is null for an album that is not known on vinyl. */
type Kept = Record<string, { sides: Sides | null; at: number }>;

/** Somebody can have entered the record since. */
const ASK_AGAIN_MS = 30 * 24 * 60 * 60_000;
/** After a catalogue that did not answer. */
const RETRY_MS = 5 * 60_000;
/** Of songs that are as many on both, how many have to have the same name: the others are spelled differently. */
const ENOUGH = 0.75;

/**
 * On which side of a record its songs are. The album in a streaming catalogue has no sides, so they come
 * from the pressings that are known of it. They are looked up behind the back of whoever asks, once a record.
 */
export class RecordSides {
  private readonly log = createLogger('Audio', 'RecordSides');
  private kept: Kept = {};
  private readonly waiting = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private last: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly pressings: (album: string, artist: string) => Promise<PressedSong[][]>,
    private readonly now: () => number = Date.now,
  ) {}

  public async load(): Promise<void> {
    const stored = await readJson<Kept>(this.file);
    if (stored && typeof stored === 'object') this.kept = { ...stored, ...this.kept };
  }

  /** The record with the sides as far as they are known now, in the order of the record. */
  public on(record: ApiRecord): ApiRecord {
    const known = this.kept[record.id];
    if (!known || (!known.sides && this.now() - known.at > ASK_AGAIN_MS)) this.ask(record);
    const sides = known?.sides;
    if (!sides) return record;
    const tracks = record.tracks.map((song) => ({ ...song, ...sides[song.track] }));
    return { ...record, tracks: tracks.sort((a, b) => orderOf(a.side) - orderOf(b.side) || (a.place ?? 0) - (b.place ?? 0)) };
  }

  /** Resolves when nothing is being looked up any more. */
  public settled(): Promise<void> {
    return this.last;
  }

  private ask(record: ApiRecord): void {
    if (!record.album || !record.tracks.length || this.waiting.has(record.id) || this.now() < (this.retryAt.get(record.id) ?? 0)) return;
    this.waiting.add(record.id);
    this.last = this.last.then(() => this.find(record)).finally(() => this.waiting.delete(record.id));
  }

  private async find(record: ApiRecord): Promise<void> {
    try {
      const sides = sidesOf(record.tracks, await this.pressings(record.album, record.artist));
      this.kept[record.id] = { sides, at: this.now() };
      this.log.info(sides ? 'sides known' : 'no pressing found', { album: record.album });
      await writeJson(this.file, this.kept);
    } catch (error) {
      this.retryAt.set(record.id, this.now() + RETRY_MS);
      this.log.debug('sides not found', { album: record.album, message: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** The side the song is on, and when it is over, for a song that began at `began`. */
export function sideOf(tracks: ApiRecord['tracks'], track: number | null, began: number | null): ApiRecordSide | null {
  const song = tracks.find((one) => one.track === track);
  if (!song?.side) return null;
  const sides = [...new Set(tracks.map(({ side }) => side))];
  const rest = tracks.filter(({ side, place = 0 }) => side === song.side && place >= (song.place ?? 0));
  const known = began !== null && rest.every(({ duration }) => duration > 0);
  return {
    name: song.side,
    disc: sides.length > 2 ? Math.floor(sides.indexOf(song.side) / 2) + 1 : null,
    last: rest.length === 1,
    ends: known ? began + rest.reduce((sum, { duration }) => sum + duration, 0) * 1000 : null,
  };
}

/** Of the pressings with exactly these songs, the division most of them have; the first one of those that are as common. */
export function sidesOf(songs: ApiRecord['tracks'], pressings: PressedSong[][]): Sides | null {
  const found = new Map<string, { sides: Sides; times: number }>();
  for (const pressing of pressings) {
    const sides = divide(songs, pressing);
    if (!sides) continue;
    const key = JSON.stringify(sides);
    const same = found.get(key);
    if (same) same.times += 1;
    else found.set(key, { sides, times: 1 });
  }
  return [...found.values()].sort((a, b) => b.times - a.times)[0]?.sides ?? null;
}

function divide(songs: ApiRecord['tracks'], pressing: PressedSong[]): Sides | null {
  if (pressing.length !== songs.length) return null;
  const left = [...pressing];
  const named = new Map<number, PressedSong>();
  for (const song of songs) {
    const index = left.findIndex(({ title }) => sameTitle(title, song.title));
    if (index >= 0) named.set(song.track, left.splice(index, 1)[0]!);
  }
  if (named.size < songs.length * ENOUGH) return null;
  // What is spelled differently fills the places that are left, in their order.
  return Object.fromEntries(
    songs.map(({ track }) => {
      const { side, place } = named.get(track) ?? left.shift()!;
      return [track, { side, place }];
    }),
  );
}

/** A to Z, and AA after Z. */
function orderOf(side: string | undefined): number {
  return [...(side ?? '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
}
