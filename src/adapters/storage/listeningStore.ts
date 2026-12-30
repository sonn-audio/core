/**
 * Where the house keeps what it listened to: `listening.db`, a row for every stretch of a song.
 *
 * A file of its own, because it is the one thing here that can be thrown away by itself: clearing it
 * empties it and gives the disk back, so what was listened to is gone and not merely unlisted.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { HeardHour } from '@/application/listening/forNow';
import type { HeardSong, ListeningSource, ListeningStore, ListeningStretch, ListeningTotals } from '@/application/listening/listeningLog';
import { createLogger } from '@/shared/logging/logger';
import { resolveDataDir } from '@/shared/utils/file';

const log = createLogger('Storage', 'Listening');

/** An artist or a record counts once a song of it was heard for this long; skipping past it is not listening. */
const HEARD_SECONDS = 30;

/** How many artists and albums are told. */
const MOST = 20;

type AlbumRow = { album: string; artist: string; coverUrl: string; seconds: number };

export class SqliteListeningStore implements ListeningStore {
  private db: Database.Database | null = null;
  private broken = false;
  private readonly dbPath: string;

  public constructor(options: { dbPath?: string } = {}) {
    this.dbPath = options.dbPath ?? resolveDataDir('listening.db');
  }

  public save(stretch: ListeningStretch, row: number | null): number | null {
    return this.attempt('write', row, (db) => {
      if (row !== null) {
        db.prepare(
          `UPDATE stretch SET room = @room, title = @title, artist = @artist, album = @album, cover = @coverUrl,
             context = @context, context_name = @contextName,
             seconds = @seconds, house_seconds = @houseSeconds WHERE id = @id`,
        ).run({
          id: row,
          room: stretch.room,
          title: stretch.title,
          artist: stretch.artist,
          album: stretch.album,
          coverUrl: stretch.coverUrl,
          context: stretch.context,
          contextName: stretch.contextName,
          seconds: stretch.seconds,
          houseSeconds: stretch.houseSeconds,
        });
        return row;
      }
      const added = db
        .prepare(
          `INSERT INTO stretch (zone_id, room, source, source_name, title, artist, album, cover, started_at, seconds, house_seconds, uri, context, context_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stretch.zoneId,
          stretch.room,
          stretch.source,
          stretch.sourceName,
          stretch.title,
          stretch.artist,
          stretch.album,
          stretch.coverUrl,
          stretch.startedAt,
          stretch.seconds,
          stretch.houseSeconds,
          stretch.uri,
          stretch.context,
          stretch.contextName,
        );
      return Number(added.lastInsertRowid);
    });
  }

  public totals(from: number): ListeningTotals | null {
    return this.attempt('read', null, (db) => {
      const { since } = db.prepare('SELECT MIN(started_at) AS since FROM stretch').get() as { since: number | null };
      const { seconds } = db
        .prepare('SELECT COALESCE(SUM(house_seconds), 0) AS seconds FROM stretch WHERE started_at >= ?')
        .get(from) as { seconds: number };
      /* By the room and not by its name, which may have changed; the name it had last. `MAX` picks the row. */
      const rooms = (
        db
          .prepare(
            `SELECT zone_id AS zoneId, room AS name, SUM(seconds) AS seconds, MAX(started_at) FROM stretch
             WHERE started_at >= ? GROUP BY zone_id ORDER BY SUM(seconds) DESC`,
          )
          .all(from) as { zoneId: number; name: string; seconds: number }[]
      ).map(({ zoneId, name, seconds: played }) => ({ zoneId, name, seconds: played }));
      const sources = db
        .prepare(
          `SELECT source AS kind, source_name AS name, SUM(house_seconds) AS seconds FROM stretch
           WHERE started_at >= ? GROUP BY source, source_name HAVING SUM(house_seconds) > 0 ORDER BY 3 DESC`,
        )
        .all(from) as { kind: ListeningSource; name: string; seconds: number }[];
      const played = db
        .prepare(
          `SELECT album, artist, cover AS coverUrl, SUM(house_seconds) AS seconds FROM stretch
           WHERE started_at >= ? AND seconds >= ? AND (artist <> '' OR album <> '')
           GROUP BY album, artist, cover HAVING SUM(house_seconds) > 0 ORDER BY 4 DESC`,
        )
        .all(from, HEARD_SECONDS) as AlbumRow[];
      return { since, seconds, rooms, sources, artists: artistsOf(played), albums: albumsOf(played) };
    });
  }

  public hours(from: number): HeardHour[] {
    return this.attempt('read', [], (db) =>
      db
        .prepare(
          `SELECT source, source_name AS sourceName, album, artist, MAX(cover) AS coverUrl, MAX(uri) AS uri, context,
             MAX(context_name) AS contextName, MIN(started_at) AS startedAt, SUM(seconds) AS seconds FROM stretch
           WHERE started_at >= ? AND seconds >= ? AND house_seconds > 0 AND source <> 'linein'
           GROUP BY source, source_name, album, artist, context, started_at / 3600000`,
        )
        .all(from, HEARD_SECONDS) as HeardHour[],
    );
  }

  public lastOf(album: string): string[] {
    return this.attempt('read', [], (db) => {
      const songs = db
        .prepare(
          `SELECT title, started_at AS at, seconds FROM stretch
           WHERE album = ? COLLATE NOCASE AND seconds >= ? AND house_seconds > 0 ORDER BY started_at DESC LIMIT 100`,
        )
        .all(album, HEARD_SECONDS) as { title: string; at: number; seconds: number }[];
      /* Back to the first silence of an hour: before that was another time. */
      const gap = songs.findIndex((song, index) => index > 0 && songs[index - 1]!.at - (song.at + song.seconds * 1000) > 3_600_000);
      return (gap < 0 ? songs : songs.slice(0, gap)).map((song) => song.title).reverse();
    });
  }

  public fromDiscs(): HeardSong[] {
    return this.attempt('read', [], (db) =>
      db
        .prepare(
          `SELECT title, album, cover AS coverUrl, started_at AS startedAt, seconds FROM stretch
           WHERE source IN ('record', 'cd') AND seconds >= ? AND house_seconds > 0 ORDER BY started_at`,
        )
        .all(HEARD_SECONDS) as HeardSong[],
    );
  }

  public clear(): void {
    /* Not guarded: whoever asked for it has to hear when it did not go. */
    const db = this.open();
    if (!db) {
      throw new Error('listening-store-unavailable');
    }
    db.exec('DELETE FROM stretch');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  }

  public close(): void {
    this.db?.close();
    this.db = null;
  }

  private attempt<T>(what: string, otherwise: T, does: (db: Database.Database) => T): T {
    const db = this.open();
    if (!db) {
      return otherwise;
    }
    try {
      return does(db);
    } catch (error) {
      log.debug(`listening ${what} failed`, { message: error instanceof Error ? error.message : String(error) });
      return otherwise;
    }
  }

  private open(): Database.Database | null {
    if (this.db || this.broken) {
      return this.db;
    }
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const db = new Database(this.dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.exec(`
        CREATE TABLE IF NOT EXISTS stretch (
          id INTEGER PRIMARY KEY,
          zone_id INTEGER NOT NULL,
          room TEXT NOT NULL,
          source TEXT NOT NULL,
          source_name TEXT NOT NULL,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          cover TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          seconds INTEGER NOT NULL,
          house_seconds INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS stretch_started ON stretch (started_at);
      `);
      /* Columns that came after the first of these files. */
      const has = new Set((db.pragma('table_info(stretch)') as { name: string }[]).map((column) => column.name));
      for (const column of ['uri', 'context', 'context_name']) {
        if (!has.has(column)) db.exec(`ALTER TABLE stretch ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
      }
      this.db = db;
      return db;
    } catch (error) {
      this.broken = true;
      log.warn('what is listened to cannot be kept', {
        dbPath: this.dbPath,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}

/** Rows come longest first, so the first sleeve and spelling met are those heard most. */
function artistsOf(rows: AlbumRow[]): ListeningTotals['artists'] {
  const found = new Map<string, { name: string; coverUrl: string | null; seconds: number }>();
  for (const row of rows) {
    if (!row.artist) continue;
    const key = row.artist.toLowerCase();
    const held = found.get(key) ?? { name: row.artist, coverUrl: null, seconds: 0 };
    held.seconds += row.seconds;
    held.coverUrl ??= row.coverUrl || null;
    found.set(key, held);
  }
  return most([...found.values()]);
}

/**
 * One name is not one record (`Greatest Hits`), and one record is not one artist (a compilation): the
 * same name is the same record when the sleeve is the same, or else the artist.
 */
function albumsOf(rows: AlbumRow[]): ListeningTotals['albums'] {
  type Held = { title: string; coverUrl: string | null; seconds: number; covers: Set<string>; artists: Map<string, number> };
  const found = new Map<string, Held[]>();
  for (const row of rows) {
    if (!row.album) continue;
    const key = row.album.toLowerCase();
    const named = found.get(key) ?? [];
    found.set(key, named);
    let held = named.find((one) => (row.coverUrl !== '' && one.covers.has(row.coverUrl)) || one.artists.has(row.artist));
    if (!held) {
      held = { title: row.album, coverUrl: null, seconds: 0, covers: new Set(), artists: new Map() };
      named.push(held);
    }
    held.seconds += row.seconds;
    held.coverUrl ??= row.coverUrl || null;
    if (row.coverUrl) held.covers.add(row.coverUrl);
    held.artists.set(row.artist, (held.artists.get(row.artist) ?? 0) + row.seconds);
  }
  return most(
    [...found.values()].flat().map(({ title, coverUrl, seconds, artists }) => ({
      title,
      /* A record that is nobody's in particular has no artist. */
      artist: [...artists].find(([, played]) => played * 2 > seconds)?.[0] ?? '',
      coverUrl,
      seconds,
    })),
  );
}

function most<T extends { seconds: number }>(list: T[]): T[] {
  return list.sort((a, b) => b.seconds - a.seconds).slice(0, MOST);
}
