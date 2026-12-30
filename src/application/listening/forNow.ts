/**
 * What the house would want to hear now, each with why.
 *
 * Read off what it listened to (`ListeningLog`) and nothing else: something it often plays at this
 * time, a record it left halfway, one it loved and has not had on for weeks, and what is new from
 * someone it plays a lot. Nothing is put forward without such a reason, so a house that has only just
 * begun gets a short list or none.
 *
 * About the house and the moment, not about who listens: that is not known and not kept.
 */
import type { ApiForNowReason, ApiDayPart } from '@/domain/zones/apiTypes';

/** An hour in which something was heard: the unit all of this is counted in. */
export interface HeardHour {
  source: string;
  sourceName: string;
  album: string;
  artist: string;
  coverUrl: string;
  uri: string;
  /** The playlist it was played from, when it was. */
  context: string;
  contextName: string;
  startedAt: number;
  seconds: number;
}

/** What was put on: a record, a playlist or a station. */
export interface Work {
  key: string;
  kind: 'album' | 'playlist' | 'radio';
  title: string;
  artist: string;
  coverUrl: string;
  /** The playlist's or the station's own address; a record is looked up by its name. */
  uri: string;
}

export type Suggestion = { work: Work; reason: ApiForNowReason };

export type ForNowPlan = {
  /** Each longest first, and longer than what is shown: not all of them can be found again. */
  unfinished: Suggestion[];
  moment: Suggestion[];
  forgotten: Suggestion[];
  /** Who is played a lot, by the first name on the record, with the name to say. */
  favourites: Map<string, string>;
  /** Everything the house has heard, by key: that is not new to it. */
  known: ReadonlySet<string>;
};

const DAY_MS = 86_400_000;
/** How often makes it a habit. */
const HABIT_DAYS = 3;
/** A habit is of these last days; what was one in spring is not one now. */
const HABIT_SPAN = 60;
const FORGOTTEN_AFTER = 28;
const UNFINISHED_WITHIN = 7;
const FAVOURITE_SECONDS = 3600;

type Seen = {
  work: Work;
  seconds: number;
  last: number;
  days: Set<number>;
  /** Of the last weeks: on which day, a day once. */
  recentDays: Set<number>;
  /** Of the last weeks, in the part of the day it is now: day → weekday. */
  now: Map<number, number>;
};

export function dayPart(hour: number): ApiDayPart {
  return hour < 6 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

/** The first who is named: services do not agree on who else to list. */
export function leadOf(artist: string): string {
  return artist.split(/,|&|\bfeat\b|\bft\b/i)[0]!.trim().toLowerCase();
}

/** A record's name without its edition, by which two services mean the same one. */
export function bareName(title: string): string {
  return title
    .replace(/\s*[([][^)\]]*[)\]]/g, '')
    .replace(/\s+-\s+(single|ep)$/i, '')
    .trim()
    .toLowerCase();
}

export function albumKey(title: string, artist: string): string {
  return `album\n${bareName(title)}\n${leadOf(artist)}`;
}

function workOf(hour: HeardHour): Work | null {
  if (hour.source === 'radio') {
    return hour.sourceName && hour.uri
      ? { key: `radio\n${hour.sourceName.toLowerCase()}`, kind: 'radio', title: hour.sourceName, artist: '', coverUrl: hour.coverUrl, uri: hour.uri }
      : null;
  }
  if (hour.context) {
    return { key: `playlist\n${hour.context}`, kind: 'playlist', title: hour.contextName, artist: '', coverUrl: hour.coverUrl, uri: hour.context };
  }
  return hour.album && hour.artist
    ? { key: albumKey(hour.album, hour.artist), kind: 'album', title: hour.album, artist: hour.artist, coverUrl: hour.coverUrl, uri: '' }
    : null;
}

export function planForNow(hours: HeardHour[], now: number): ForNowPlan {
  const today = new Date(now);
  const part = dayPart(today.getHours());
  const seen = new Map<string, Seen>();
  const artists = new Map<string, { name: string; seconds: number }>();
  for (const hour of hours) {
    if (hour.artist) {
      const lead = leadOf(hour.artist);
      const held = artists.get(lead) ?? { name: hour.artist.split(/,|&|\bfeat\b|\bft\b/i)[0]!.trim(), seconds: 0 };
      held.seconds += hour.seconds;
      artists.set(lead, held);
    }
    const work = workOf(hour);
    if (!work) continue;
    const held: Seen = seen.get(work.key) ?? { work, seconds: 0, last: 0, days: new Set(), recentDays: new Set(), now: new Map() };
    seen.set(work.key, held);
    const at = new Date(hour.startedAt);
    const day = dayNumber(at);
    held.seconds += hour.seconds;
    held.days.add(day);
    if (hour.startedAt > held.last) {
      held.last = hour.startedAt;
      held.work = { ...work, coverUrl: work.coverUrl || held.work.coverUrl };
    }
    if (now - hour.startedAt < HABIT_SPAN * DAY_MS) {
      held.recentDays.add(day);
      if (dayPart(at.getHours()) === part) held.now.set(day, at.getDay());
    }
  }

  const all = [...seen.values()];
  const moment: (Suggestion & { often: number })[] = [];
  for (const one of all) {
    const reason = habit(one, today.getDay(), part);
    if (reason) moment.push({ work: one.work, reason, often: one.now.size });
  }
  return {
    unfinished: all
      .filter((one) => one.work.kind === 'album' && now - one.last < UNFINISHED_WITHIN * DAY_MS)
      .sort((a, b) => b.last - a.last)
      .map((one) => ({ work: one.work, reason: { kind: 'unfinished' } })),
    /* A habit of this weekday says more than one of every day. */
    moment: moment
      .sort((a, b) => Number('weekday' in b.reason) - Number('weekday' in a.reason) || b.often - a.often)
      .map(({ work, reason }) => ({ work, reason })),
    /* Not the same ones every day: where the list begins moves along with the date. */
    forgotten: turned(
      all
        .filter((one) => one.days.size >= HABIT_DAYS && now - one.last > FORGOTTEN_AFTER * DAY_MS)
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, 12)
        .map((one): Suggestion => ({ work: one.work, reason: { kind: 'forgotten', lastPlayed: one.last } })),
      dayNumber(today),
    ),
    favourites: new Map(
      [...artists]
        .filter(([, one]) => one.seconds >= FAVOURITE_SECONDS)
        .sort(([, a], [, b]) => b.seconds - a.seconds)
        .slice(0, 25)
        .map(([lead, one]) => [lead, one.name]),
    ),
    known: new Set(seen.keys()),
  };
}

/** Whether it belongs to this part of the day, or to this part of this weekday. */
function habit(one: Seen, weekday: number, part: ApiDayPart): ApiForNowReason | null {
  const days = [...one.now.values()];
  if (days.length < HABIT_DAYS || days.length * 2 < one.recentDays.size) return null;
  const here = days.filter((day) => day === weekday).length;
  if (here >= HABIT_DAYS && here * 2 >= days.length) return { kind: 'moment', part, weekday };
  /* A thing of Sundays is not a thing of every morning. */
  const most = Math.max(...days.map((day) => days.filter((other) => other === day).length));
  return most * 4 >= days.length * 3 ? null : { kind: 'moment', part };
}

/**
 * Where a record was left: the place in it of the song to go on with, or null when it was heard to
 * the end, was not begun at the beginning, or was not played in its order.
 */
export function leftAt(songs: string[], heard: string[]): number | null {
  const names = songs.map(bareName);
  const places = heard.map((title) => names.indexOf(bareName(title))).filter((place) => place >= 0);
  const next = (places.at(-1) ?? -1) + 1;
  const ordered = places.every((place, index) => index === 0 || place >= places[index - 1]!);
  if (songs.length < 5 || new Set(places).size < 2 || !ordered || places[0]! > 1 || songs.length - next < 2) {
    return null;
  }
  return next;
}

function dayNumber(day: Date): number {
  return Math.round(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) / DAY_MS);
}

function turned<T>(list: T[], by: number): T[] {
  if (list.length === 0) return list;
  const start = (by * 2) % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}
