import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ListeningLog, type ListeningLogOptions } from '../src/application/listening/listeningLog';
import { SqliteListeningStore } from '../src/adapters/storage/listeningStore';
import type { ApiZoneState } from '../src/domain/zones/apiTypes';

const MINUTE = 60_000;

function setUp(options: Partial<ListeningLogOptions> = {}) {
  /* A Wednesday, noon. */
  const clock = { at: new Date(2026, 11, 30, 12).getTime() };
  const store = new SqliteListeningStore({ dbPath: ':memory:' });
  const log = new ListeningLog({ store, enabled: () => true, now: () => clock.at, ...options });
  /** Plays these rooms for so long, heard of once a minute as the heartbeat does. */
  const play = (minutes: number, ...zones: ApiZoneState[]): void => {
    for (let minute = 0; minute <= minutes; minute += 1) {
      if (minute > 0) clock.at += MINUTE;
      zones.forEach((zone) => log.observe(zone));
    }
  };
  return { clock, log, play };
}

function zone(change: Record<string, unknown> = {}): ApiZoneState {
  return {
    id: 1,
    name: 'Kitchen',
    state: 'playing',
    track: { title: 'Goldfinger', artist: 'Shirley Bassey', album: 'Goldfinger', coverUrl: 'http://x/g.jpg' },
    source: { kind: 'track', id: 'applemusic:track:1', name: 'Apple Music', seekable: true },
    group: null,
    ...change,
  } as unknown as ApiZoneState;
}

test('listening: what sounds is counted and a pause is not', () => {
  const { log, play } = setUp();
  play(10, zone());
  play(30, zone({ state: 'paused' }));
  play(5, zone());
  log.observe(zone({ state: 'stopped' }));
  const week = log.describe('week');
  assert.equal(week.seconds, 16 * 60 - 60);
  assert.equal(week.artists[0]?.name, 'Shirley Bassey');
  assert.equal(week.days, 1);
  assert.equal(week.secondsPerDay, week.seconds);
});

test('listening: rooms together count once for the house and one each for the room', () => {
  const { log, play } = setUp();
  const group = { members: [1, 2, 3] };
  play(60, zone({ group }), zone({ id: 2, name: 'Study', group }), zone({ id: 3, name: 'Hall', group }));
  const week = log.describe('week');
  assert.equal(week.seconds, 3600);
  assert.deepEqual(week.rooms.map((room) => room.seconds), [3600, 3600, 3600]);
  assert.equal(week.artists[0]?.seconds, 3600);
});

test('listening: the house goes on when the room that counted for it stops', () => {
  const { log, play } = setUp();
  const group = { members: [1, 2] };
  play(10, zone({ group }), zone({ id: 2, name: 'Study', group }));
  play(10, zone({ state: 'stopped' }), zone({ id: 2, name: 'Study', group }));
  assert.equal(log.describe('week').seconds, 20 * 60);
});

test('listening: a television, an announcement and a browser do not count', () => {
  const { log, play } = setUp({ alertPlays: (id) => id === 2, isGuest: (id) => id >= 9000 });
  play(10, zone({ source: { kind: 'external', name: 'TV', seekable: false } }), zone({ id: 2 }), zone({ id: 9000 }));
  assert.equal(log.describe('week').seconds, 0);
  assert.equal(log.describe('week').since, null);
});

test('listening: a song that was skipped is time but no artist', () => {
  const { clock, log } = setUp();
  log.observe(zone());
  clock.at += 20_000;
  log.observe(zone({ track: { title: 'Thunderball', artist: 'Tom Jones', album: '', coverUrl: '' }, source: { kind: 'track', id: 'b', name: '', seekable: true } }));
  clock.at += 40_000;
  const week = log.describe('week');
  assert.equal(week.seconds, 60);
  assert.deepEqual(week.artists.map((artist) => artist.name), ['Tom Jones']);
});

test('listening: a record that ran out does not play all night', () => {
  const { log, play } = setUp();
  play(8 * 60, zone({ source: { kind: 'linein', id: 'lp', name: 'Turntable', seekable: false, record: { id: null, track: null } } }));
  const week = log.describe('week');
  assert.equal(week.seconds, 30 * 60);
  assert.deepEqual(week.sources, [{ kind: 'record', name: 'Turntable', seconds: 30 * 60 }]);
});

test('listening: a computer that slept did not play', () => {
  const { clock, log } = setUp();
  log.observe(zone());
  clock.at += 6 * 60 * MINUTE;
  log.observe(zone());
  assert.ok(log.describe('week').seconds <= 150);
});

test('listening: a station that names itself is hours and no artist', () => {
  const { log, play } = setUp();
  play(10, zone({ track: { title: 'News', artist: 'Radio 2', album: 'x', coverUrl: '' }, source: { kind: 'radio', id: 'r', name: 'Radio 2', seekable: false } }));
  const week = log.describe('week');
  assert.deepEqual([week.seconds, week.artists.length, week.albums.length], [600, 0, 0]);
  assert.equal(week.sources[0]?.kind, 'radio');
});

test('listening: a compilation is one record, two records of one name are two', () => {
  const { log, play } = setUp();
  const song = (artist: string, album: string, coverUrl: string): ApiZoneState =>
    zone({ track: { title: artist, artist, album, coverUrl } });
  play(5, song('Shirley Bassey', 'Best Of Bond', 'bond'));
  play(5, song('Tom Jones', 'Best Of Bond', 'bond'));
  play(5, song('Queen', 'Greatest Hits', 'queen'));
  play(5, song('ABBA', 'Greatest Hits', 'abba'));
  const { albums } = log.describe('week');
  assert.equal(albums.length, 3);
  assert.equal(albums.find((album) => album.title === 'Best Of Bond')?.artist, '');
  assert.deepEqual(albums.filter((album) => album.title === 'Greatest Hits').map((album) => album.artist).sort(), ['ABBA', 'Queen']);
});

test('listening: the week begins on Monday and the average is over the days kept', () => {
  const { clock, log, play } = setUp();
  play(60, zone());
  clock.at = new Date(2027, 0, 4, 9).getTime();
  assert.equal(log.describe('week').seconds, 0);
  log.observe(zone({ state: 'stopped' }));
  play(60, zone());
  assert.equal(log.describe('week').seconds, 3600);
  assert.equal(log.describe('year').days, 4);
});

test('listening: switched off it keeps nothing new, cleared it has nothing left', () => {
  let on = true;
  const { log, play } = setUp({ enabled: () => on });
  play(10, zone());
  on = false;
  play(10, zone());
  assert.deepEqual([log.describe('week').enabled, log.describe('week').seconds], [false, 600]);
  log.clear();
  assert.deepEqual([log.describe('year').seconds, log.describe('year').since], [0, null]);
});

test('listening: a CD player that does not say which disc is in counts as a CD', () => {
  const { log, play } = setUp({ isCdPlayer: (inputId) => inputId === 'cd' });
  play(10, zone({ source: { kind: 'linein', id: 'cd', name: 'CD', seekable: false } }));
  play(5, zone({ source: { kind: 'linein', id: 'jack', name: 'Jack', seekable: false } }));
  const sources = JSON.stringify(log.describe('week'));
  assert.match(sources, /"cd"/);
  assert.match(sources, /"linein"/);
});

test('listening: a record knows how often it was put on, and is not taken for another of its name', () => {
  const { log, play, clock } = setUp();
  const on = (title: string, album: string, coverUrl: string) =>
    zone({ track: { title, artist: 'X', album, coverUrl }, source: { kind: 'linein', id: 'w', name: 'Wheel', seekable: false, record: { id: null, track: null, speed: null } } });
  play(3, on('One', 'Greatest Hits', 'http://x/1.jpg'));
  play(3, on('Two', 'Greatest Hits', 'http://x/1.jpg'));
  play(90, zone({ state: 'paused' }));
  play(3, on('One', 'greatest hits', 'http://x/other-size.jpg'));
  const last = clock.at;
  play(3, on('Else', 'Greatest Hits', 'http://x/2.jpg'));
  log.observe(zone({ state: 'stopped' }));
  const tracks = [{ track: 1, title: 'One', artist: 'X', duration: 0 }, { track: 2, title: 'Two', artist: 'X', duration: 0 }];
  const [mine, never] = log.playsOf([
    { album: 'Greatest Hits', coverUrl: 'http://x/1.jpg', tracks },
    { album: 'Unplayed', coverUrl: null, tracks },
  ]);
  assert.equal(mine?.times, 2);
  assert.ok(Math.abs(mine!.last - last) <= MINUTE);
  assert.equal(never, undefined);
});
