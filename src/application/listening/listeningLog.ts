/**
 * What the house listened to, and for how long.
 *
 * An observer on the one signal that carries every zone change. It keeps *stretches*: one room, one
 * song (or one station, or a record nobody could name), and the seconds it sounded. Everything the
 * API tells is added up from those.
 *
 * Only music that sounds is counted. A pause is not, nor is an announcement, nor what a speaker plays
 * of its own accord, a television on one of its inputs being the usual case. A browser that plays
 * the audio itself is no room of the house and is left out as well.
 *
 * Rooms that play together count one each for the room and one between them for the house, so an
 * evening in three rooms is not three evenings. Who listened is not known here and not kept.
 */
import type { HeardHour } from '@/application/listening/forNow';
import type { ZonePlayContext } from '@/domain/zones/playContext';
import type { ApiListening, ApiListeningPeriod, ApiRecord, ApiRecordPlays, ApiZoneState } from '@/domain/zones/apiTypes';
import { sameTitle } from '@/shared/sameSong';

/** Where music came from, in the words the listener has for it. */
export type ListeningSource = 'record' | 'cd' | 'linein' | 'radio' | 'library' | 'streaming';

export interface ListeningStretch {
  zoneId: number;
  room: string;
  source: ListeningSource;
  /** The service, the station or the input. */
  sourceName: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  /** What plays it again, and the playlist it was played from; empty when there is none. */
  uri: string;
  context: string;
  contextName: string;
  /** Unix milliseconds. */
  startedAt: number;
  /** How long it sounded in this room. */
  seconds: number;
  /** The part of it that counts for the house: none while another room of the group counts it. */
  houseSeconds: number;
}

export interface ListeningStore {
  /** Keeps a stretch, or what a kept one has become; answers with its row. */
  save: (stretch: ListeningStretch, row: number | null) => number | null;
  /** Adds up what was heard from `from` on. Null when there is no reading it. */
  totals: (from: number) => ListeningTotals | null;
  /** What was heard from `from` on, hour by hour. */
  hours: (from: number) => HeardHour[];
  /** The songs of the last time this record was on, in order. */
  lastOf: (album: string) => string[];
  /** Every song that was heard from a record or a CD, the first one first. */
  fromDiscs: () => HeardSong[];
  clear: () => void;
  close: () => void;
}

export interface HeardSong {
  title: string;
  album: string;
  coverUrl: string;
  startedAt: number;
  seconds: number;
}

export type ListeningTotals = Pick<ApiListening, 'seconds' | 'rooms' | 'artists' | 'albums' | 'sources'> & {
  /** When the first stretch ever kept began; null while nothing is. */
  since: number | null;
};

/** A kept stretch is written again at most this often while it goes on. */
const SAVE_EVERY_MS = 60_000;

/** Every room is heard of once a minute at least; a longer gap is a computer that slept. */
const LONGEST_GAP_MS = 150_000;

/** Within this, what becomes known about the same source belongs to the song that just began. */
const SETTLING_MS = 10_000;

/** A record or cd that shows no new song for this long is taken to have run out: a side of an LP. */
const LONGEST_SIDE_MS = 30 * 60_000;

/** A record that was silent for this long was put on another time. */
const APART_MS = 60 * 60_000;

type Open = ListeningStretch & {
  key: string;
  /** The source by itself, without what plays on it. */
  sourceKey: string;
  group: number[];
  /** Milliseconds, kept whole until they are written. */
  ms: number;
  houseMs: number;
  heardAt: number;
  savedAt: number;
  row: number | null;
};

export type ListeningLogOptions = {
  store: ListeningStore;
  /** Whether it is kept at all; asked every time, so switching it off works at once. */
  enabled: () => boolean;
  /** What a room plays from: the playlist it was put on with. */
  contextOf?: (zoneId: number) => ZonePlayContext | null;
  /** Whether a line-in is a CD player, also one that does not say which disc is in. */
  isCdPlayer?: (inputId: string) => boolean;
  /** Whether a room plays an announcement now. */
  alertPlays?: (zoneId: number) => boolean;
  /** Whether a zone is a browser's own and no room. */
  isGuest?: (zoneId: number) => boolean;
  now?: () => number;
};

export class ListeningLog {
  private readonly open = new Map<number, Open>();
  private readonly now: () => number;

  constructor(private readonly options: ListeningLogOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  public observe(zone: ApiZoneState): void {
    const now = this.now();
    const was = this.open.get(zone.id);
    if (was) {
      this.count(was, now);
    }
    const heard = this.options.enabled() ? this.heard(zone, now) : null;
    if (!heard) {
      this.end(zone.id);
      return;
    }
    if (was && this.sameStretch(was, heard, now)) {
      was.key = heard.key;
      was.title = heard.title;
      was.artist = heard.artist;
      was.album = heard.album;
      was.coverUrl = heard.coverUrl || was.coverUrl;
      was.group = heard.group;
      /* The name of a playlist is looked up, and comes a moment after its first song. */
      was.context = heard.context || was.context;
      was.contextName = heard.contextName || was.contextName;
      if (now - was.savedAt >= SAVE_EVERY_MS) {
        this.save(was, now);
      }
      return;
    }
    this.end(zone.id);
    this.open.set(zone.id, heard);
  }

  /** What was heard in this week, month or year, and on average on a day of it. */
  public describe(period: ApiListeningPeriod): ApiListening {
    const now = this.now();
    for (const stretch of this.open.values()) {
      this.count(stretch, now);
      this.save(stretch, now);
    }
    const start = startOf(period, now);
    const totals = this.options.store.totals(start);
    const since = totals?.since ?? null;
    /* A day before anything was kept says nothing about how much is listened to. */
    const from = since === null ? start : Math.max(start, since);
    const days = daysBetween(from, now);
    const seconds = totals?.seconds ?? 0;
    return {
      enabled: this.options.enabled(),
      period,
      since,
      days,
      seconds,
      secondsPerDay: Math.round(seconds / days),
      rooms: totals?.rooms ?? [],
      artists: totals?.artists ?? [],
      albums: totals?.albums ?? [],
      sources: totals?.sources ?? [],
    };
  }

  /** The last year, hour by hour; nothing while it is switched off. */
  public heardHours(): HeardHour[] {
    return this.options.enabled() ? this.options.store.hours(this.now() - 365 * 86_400_000) : [];
  }

  public lastHeardOf(album: string): string[] {
    return this.options.store.lastOf(album);
  }

  /** For each of these records or CDs how often it was put on and when last; undefined for one that was not. */
  public playsOf(records: Array<Pick<ApiRecord, 'album' | 'coverUrl' | 'tracks'>>): Array<ApiRecordPlays | undefined> {
    if (!records.length || !this.options.enabled()) return records.map(() => undefined);
    const heard = new Map<string, HeardSong[]>();
    for (const song of this.options.store.fromDiscs()) {
      const album = song.album.toLowerCase();
      const songs = heard.get(album);
      if (songs) songs.push(song);
      else heard.set(album, [song]);
    }
    return records.map(({ album, coverUrl, tracks }) => {
      let plays: ApiRecordPlays | undefined;
      for (const song of heard.get(album.toLowerCase()) ?? []) {
        // There is more than one `Greatest Hits`.
        if (song.coverUrl !== coverUrl && !tracks.some(({ title }) => sameTitle(title, song.title))) continue;
        const again = plays === undefined || song.startedAt - plays.last > APART_MS;
        plays = { times: (plays?.times ?? 0) + Number(again), last: song.startedAt + song.seconds * 1000 };
      }
      return plays;
    });
  }

  /** Forgets everything. What plays now begins anew. */
  public clear(): void {
    this.open.clear();
    this.options.store.clear();
  }

  public stop(): void {
    const now = this.now();
    for (const [zoneId, stretch] of [...this.open]) {
      this.count(stretch, now);
      this.end(zoneId);
    }
    this.options.store.close();
  }

  private heard(zone: ApiZoneState, now: number): Open | null {
    const source = zone.source;
    if (zone.state !== 'playing' || !source || source.kind === 'external') {
      return null;
    }
    if (this.options.isGuest?.(zone.id) || this.options.alertPlays?.(zone.id)) {
      return null;
    }
    const kind = sourceOf(source.kind, source.id ?? '', {
      cd: Boolean(source.changer) || this.options.isCdPlayer?.(source.id ?? '') === true,
      record: Boolean(source.record),
    });
    const title = zone.track?.title?.trim() ?? '';
    /* A station that does not say what plays puts its own name where the artist stands. */
    const named = zone.track?.artist?.trim() ?? '';
    const artist = kind === 'radio' && same(named, source.name) ? '' : named;
    const album = kind === 'radio' ? '' : (zone.track?.album?.trim() ?? '');
    const sourceKey = `${source.kind}\n${source.id ?? ''}`;
    const context = kind === 'streaming' || kind === 'library' ? (this.options.contextOf?.(zone.id) ?? null) : null;
    const list = context && /playlist/i.test(context.path) ? context : null;
    const place = source.changer ? `${source.changer.disc}/${source.changer.track}` : '';
    return {
      key: [sourceKey, place, title, artist, album].join('\n'),
      sourceKey,
      zoneId: zone.id,
      room: zone.name,
      source: kind,
      sourceName: source.name || nameOfKind(source.kind),
      title,
      artist,
      album,
      coverUrl: zone.track?.coverUrl ?? '',
      uri: source.kind === 'linein' ? '' : (source.id ?? ''),
      context: list?.path ?? '',
      contextName: list?.name ?? '',
      group: zone.group?.members ?? [],
      startedAt: now,
      seconds: 0,
      houseSeconds: 0,
      ms: 0,
      houseMs: 0,
      heardAt: now,
      savedAt: now,
      row: null,
    };
  }

  private sameStretch(was: Open, heard: Open, now: number): boolean {
    if (dayOf(was.startedAt) !== dayOf(now)) {
      return false;
    }
    return was.key === heard.key || (was.sourceKey === heard.sourceKey && was.ms < SETTLING_MS);
  }

  /** Adds the time since the room was last heard of, to what it played in that time. */
  private count(stretch: Open, now: number): void {
    let ms = Math.min(Math.max(0, now - stretch.heardAt), LONGEST_GAP_MS);
    stretch.heardAt = now;
    if (stretch.source === 'record' || stretch.source === 'cd') {
      ms = Math.min(ms, Math.max(0, LONGEST_SIDE_MS - stretch.ms));
    }
    stretch.ms += ms;
    /* One room of a group counts for the house: the first of those that sound. */
    const first = stretch.group.filter((id) => this.open.has(id)).sort((a, b) => a - b)[0];
    if (first === undefined || first === stretch.zoneId) {
      stretch.houseMs += ms;
    }
  }

  private end(zoneId: number): void {
    const stretch = this.open.get(zoneId);
    if (!stretch) {
      return;
    }
    this.open.delete(zoneId);
    this.save(stretch, stretch.heardAt);
  }

  private save(stretch: Open, now: number): void {
    stretch.savedAt = now;
    stretch.seconds = Math.round(stretch.ms / 1000);
    stretch.houseSeconds = Math.round(stretch.houseMs / 1000);
    if (stretch.seconds > 0) {
      stretch.row = this.options.store.save(stretch, stretch.row);
    }
  }
}

function sourceOf(kind: string, id: string, machine: { cd: boolean; record: boolean }): ListeningSource {
  if (kind === 'linein') {
    return machine.cd ? 'cd' : machine.record ? 'record' : 'linein';
  }
  if (kind === 'radio') {
    return 'radio';
  }
  return id.toLowerCase().startsWith('library://') ? 'library' : 'streaming';
}

function nameOfKind(kind: string): string {
  switch (kind) {
    case 'airplay':
      return 'AirPlay';
    case 'spotify':
      return 'Spotify';
    case 'bluetooth':
      return 'Bluetooth';
    default:
      return '';
  }
}

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function dayOf(at: number): string {
  const day = new Date(at);
  return `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
}

/** The days from one moment to another, both counted. By the calendar, so a clock change is no day. */
function daysBetween(from: number, to: number): number {
  const a = new Date(from);
  const b = new Date(to);
  const span = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  return Math.max(1, Math.round(span / 86_400_000) + 1);
}

/** Midnight, here, of the Monday, the first of the month or the first of January. */
function startOf(period: ApiListeningPeriod, now: number): number {
  const day = new Date(now);
  const [year, month, date] = [day.getFullYear(), day.getMonth(), day.getDate()];
  switch (period) {
    case 'year':
      return new Date(year, 0, 1).getTime();
    case 'month':
      return new Date(year, month, 1).getTime();
    default:
      return new Date(year, month, date - ((day.getDay() + 6) % 7)).getTime();
  }
}
