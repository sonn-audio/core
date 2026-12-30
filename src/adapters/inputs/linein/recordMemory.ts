import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';
import type { ApiRecord } from '@/domain/zones/apiTypes';
import { ANYBODY, recordOf, titleOf, type DiscTitle } from '@/adapters/inputs/linein/discMemory';
import type { AlbumLookup, AlbumSong } from '@/shared/appleAlbumLookup';
import { plain, sameArtist, sameTitle } from '@/shared/sameSong';

/** What was recognized; `appleId` is its number at Apple Music. */
type Recognized = DiscTitle & { appleId?: string };
/** With the albums it is on; without them while the catalogue did not answer. */
type Heard = Recognized & { albums?: Array<Pick<AlbumSong, 'album' | 'number' | 'count' | 'albumName'>> };
type Known = {
  songs: Record<string, DiscTitle>;
  /** The titles that were recognized on it. */
  heard: string[];
  /** When it was last heard. */
  at: number;
  /** Which edition of the album it is, as told by its owner. */
  edition?: string;
  /** The sleeve of that edition; null when it is not to be found, absent while nobody answered. */
  editionCover?: string | null;
};
type Player = {
  records: Record<string, Known>;
  /** The last songs, oldest first. */
  heard: Heard[];
  /** The record they are on; null while that is not known. */
  on: string | null;
  /** When the last of them was heard. */
  at: number;
};
type Kept = Record<string, Player>;

/** How many songs back are looked at. */
const BACK = 4;
/** After this long without a song nobody knows what lies on the player. */
const LEFT_MS = 15 * 60_000;

/**
 * The records that were played on a turntable, or the CDs in a player that says as little. It tells nothing itself, so all there is to go by are the songs that
 * are recognized. One song is on many albums, but a record is played in its order: two songs that follow each other on
 * an album, heard after each other, are that album. It is kept, and from then on one song is enough to know it again.
 */
export class RecordMemory {
  private readonly log = createLogger('Audio', 'RecordMemory');
  private kept: Kept = {};
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly lookup: AlbumLookup,
    private readonly now: () => number = Date.now,
    private readonly coverOf: (album: string, artist: string, edition: string) => Promise<string | null> = async () => null,
  ) {}

  public async load(): Promise<void> {
    const stored = await readJson<Kept>(this.file);
    if (stored && typeof stored === 'object') this.kept = stored;
    for (const { records } of Object.values(this.kept)) {
      for (const [id, record] of Object.entries(records)) void this.findCover(id, record);
    }
  }

  /** The song by the name it has on a record that is known: the one that lies there, or else the last one that has it. */
  public recall(inputId: string, heard: DiscTitle): DiscTitle | null {
    const found = this.find(inputId, heard);
    if (!found) return null;
    const { songs, editionCover } = this.kept[inputId]!.records[found.id]!;
    const song = songs[found.track]!;
    return { ...song, ...(song.artist === ANYBODY ? { artist: heard.artist } : {}), ...(editionCover ? { coverurl: editionCover } : {}) };
  }

  /** The song that is on now, by the name and with the sleeve it has on its record. */
  public song(inputId: string): DiscTitle | null {
    const { track } = this.playing(inputId);
    return track === null ? null : this.recall(inputId, this.kept[inputId]!.heard.at(-1)!);
  }

  /** The record that lies there and the song it is at, as far as that is known. */
  public playing(inputId: string): { id: string | null; track: number | null } {
    const player = this.kept[inputId];
    if (!player?.on || this.now() - player.at > LEFT_MS) return { id: null, track: null };
    return { id: player.on, track: trackOf(player.records[player.on], player.heard.at(-1)) };
  }

  /** The record that lies there with when a song of it was last recognized. */
  public lying(inputId: string): { id: string; at: number } | null {
    const { id } = this.playing(inputId);
    return id === null ? null : { id, at: this.kept[inputId]!.at };
  }

  /** The records that were heard, the last one first. */
  public contents(inputId: string): ApiRecord[] {
    const records = Object.entries(this.kept[inputId]?.records ?? {});
    return records.sort(([, a], [, b]) => b.at - a.at).map(([id, { songs, edition, editionCover }]) => ({
      ...recordOf(id, songs),
      ...(edition ? { edition } : {}),
      ...(editionCover ? { coverUrl: editionCover } : {}),
    }));
  }

  /** Keeps which edition a record is, with its sleeve, or that it is the album as anyone knows it. False for a record that is not known. */
  public async setEdition(inputId: string, recordId: string, edition: string | null): Promise<boolean> {
    const records = this.kept[inputId]?.records;
    const record = records && Object.hasOwn(records, recordId) ? records[recordId] : undefined;
    if (!record) return false;
    if (edition) record.edition = edition;
    else delete record.edition;
    delete record.editionCover;
    await this.keep();
    await this.findCover(recordId, record);
    return true;
  }

  private async findCover(id: string, record: Known): Promise<void> {
    const { edition } = record;
    if (!edition || record.editionCover !== undefined) return;
    const { album, artist } = recordOf(id, record.songs);
    try {
      const cover = await this.coverOf(album, artist, edition);
      // It can have been called otherwise in the meantime.
      if (record.edition !== edition) return;
      record.editionCover = cover;
      this.log.info(cover ? 'sleeve of the edition found' : 'no sleeve of the edition', { album, edition });
      await this.keep();
    } catch (error) {
      this.log.debug('sleeve of the edition not found', { album, edition, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Takes in what was recognized, and answers with what the song is called from now on. */
  public learn(inputId: string, heard: Recognized): Promise<DiscTitle> {
    const learned = this.last.then(() => this.take(inputId, heard));
    this.last = learned.catch(() => undefined);
    return learned;
  }

  private async take(inputId: string, heard: Recognized): Promise<DiscTitle> {
    if (!heard.title || !heard.artist) return heard;
    const player = (this.kept[inputId] ??= { records: {}, heard: [], on: null, at: 0 });
    const before = player.heard.at(-1);
    const again = before !== undefined && sameSong(before, heard);
    player.at = this.now();
    if (!again) {
      const { title, artist, album, appleId } = heard;
      player.heard = [...player.heard, { title, artist, album, appleId }].slice(-BACK);
    }
    const known = this.find(inputId, heard);
    if (known) {
      const record = player.records[known.id]!;
      const title = record.songs[known.track]!.title!;
      if (again && player.on === known.id) {
        record.at = player.at;
        return this.recall(inputId, heard)!;
      }
      if (player.on !== known.id) void this.findCover(known.id, record);
      player.on = known.id;
      record.at = player.at;
      if (!record.heard.includes(title)) record.heard.push(title);
    } else {
      // Heard before and nothing came of it: only worth asking again when the catalogue did not answer.
      if (again && player.heard.every(({ albums }) => albums)) return heard;
      player.on = null;
      for (const song of player.heard) song.albums ??= await this.albumsWith(song);
      await this.settle(inputId, player);
    }
    await this.keep();
    return this.recall(inputId, heard) ?? heard;
  }

  private async keep(): Promise<void> {
    await writeJson(this.file, this.kept).catch((error: unknown) => {
      this.log.warn('records not kept', { message: error instanceof Error ? error.message : String(error) });
    });
  }

  private async settle(inputId: string, player: Player): Promise<void> {
    const album = albumOf(player.heard);
    if (!album) return;
    const songs = await this.lookup.songsOf(album).catch(() => []);
    if (!songs.length) return;
    const record: Known = { songs: Object.fromEntries(songs.map((song) => [song.number, titleOf(song)])), heard: [], at: player.at };
    record.heard = player.heard.filter((song) => trackOf(record, song) !== null).map(({ title }) => title!);
    // What was taken for another record on the strength of the same songs was this one.
    for (const [id, other] of Object.entries(player.records)) {
      if (other.heard.every((title) => record.heard.some((mine) => sameTitle(mine, title)))) {
        if (other.edition) Object.assign(record, { edition: other.edition, editionCover: other.editionCover });
        delete player.records[id];
      }
    }
    player.records[album] = record;
    player.on = album;
    this.log.info('record known', { inputId, album: songs[0]!.albumName, tracks: songs.length });
  }

  private find(inputId: string, heard: DiscTitle): { id: string; track: number } | null {
    const player = this.kept[inputId];
    if (!player) return null;
    const order = Object.keys(player.records).sort((a, b) => Number(b === player.on) - Number(a === player.on) || player.records[b]!.at - player.records[a]!.at);
    for (const id of order) {
      const track = trackOf(player.records[id], heard);
      if (track !== null) return { id, track };
    }
    return null;
  }

  private async albumsWith({ title, artist, appleId }: Recognized): Promise<Heard['albums']> {
    try {
      const [own, others] = await Promise.all([appleId ? this.lookup.song(appleId) : [], this.lookup.albumsWith(plain(title!), plain(artist!))]);
      return [...own, ...others.filter(({ album }) => album !== own[0]?.album)]
        .filter((song) => sameSong(song, { title, artist }))
        .map(({ album, number, count, albumName }) => ({ album, number, count, albumName }));
    } catch (error) {
      this.log.debug('albums of a song not found', { title, message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }
}

/**
 * The album on which the songs before the last one come before it, each at most one song further away than it was heard:
 * one can have been missed. The one with most of them; then the one the songs were recognized with; then the shortest.
 */
function albumOf(heard: Heard[]): string | null {
  const now = heard.at(-1);
  const names = heard.flatMap(({ album }) => album ?? []);
  const found = (now?.albums ?? []).map((candidate) => {
    const before = heard.slice(0, -1).reverse().filter(({ albums }, index) =>
      albums?.some(({ album, number }) => album === candidate.album && number < candidate.number && candidate.number - number <= 2 * (index + 1)));
    return { ...candidate, before: before.length, named: names.some((name) => sameTitle(name, candidate.albumName)) };
  });
  return found.filter(({ before }) => before > 0).sort((a, b) => b.before - a.before || Number(b.named) - Number(a.named) || a.count - b.count)[0]?.album ?? null;
}

function trackOf(record: Known | undefined, heard: DiscTitle | undefined): number | null {
  const found = Object.entries(record?.songs ?? {}).find(([, song]) => heard && sameSong(song, heard));
  return found ? Number(found[0]) : null;
}

function sameSong(a: DiscTitle, b: DiscTitle): boolean {
  return sameTitle(a.title, b.title) && (a.artist === ANYBODY || b.artist === ANYBODY || sameArtist(a.artist ?? '', b.artist ?? ''));
}
