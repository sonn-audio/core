import assert from 'node:assert/strict';
import { test } from './testHarness';
import { albumKey, leftAt, planForNow, type HeardHour } from '../src/application/listening/forNow';
import { ListeningLog } from '../src/application/listening/listeningLog';
import { SqliteListeningStore } from '../src/adapters/storage/listeningStore';
import { ForNowService } from '../src/adapters/http/api/forNowService';
import { parseParentContext } from '../src/application/zones/policies/ParentContextPolicy';
import type { ApiBrowseItem, ApiZoneState } from '../src/domain/zones/apiTypes';

/* A Wednesday morning. */
const NOW = new Date(2026, 11, 30, 9).getTime();
const at = (daysAgo: number, hour: number): number => new Date(2026, 11, 30 - daysAgo, hour).getTime();

function heard(album: string, daysAgo: number, hour: number, change: Partial<HeardHour> = {}): HeardHour {
  return { source: 'streaming', sourceName: 'x', album, artist: `${album} band`, coverUrl: '', uri: '', context: '', contextName: '', startedAt: at(daysAgo, hour), seconds: 1800, ...change };
}

const titles = (list: { work: { title: string } }[]): string[] => list.map((one) => one.work.title);

test('for now: a habit of this weekday, one of every morning, and none of another day or time', () => {
  const plan = planForNow(
    [
      ...[7, 14, 21].map((ago) => heard('Wednesdays', ago, 8)),
      ...[1, 2, 5, 9].map((ago) => heard('Mornings', ago, 8)),
      ...[3, 10, 17].map((ago) => heard('Sundays', ago, 8)),
      ...[1, 2, 3, 4].map((ago) => heard('Evenings', ago, 20)),
    ],
    NOW,
  );
  assert.deepEqual(titles(plan.moment), ['Wednesdays', 'Mornings']);
  assert.deepEqual(plan.moment.map((one) => one.reason), [
    { kind: 'moment', part: 'morning', weekday: 3 },
    { kind: 'moment', part: 'morning' },
  ]);
});

test('for now: forgotten is what was played often and not for four weeks', () => {
  const plan = planForNow(
    [
      ...[40, 50, 60].map((ago) => heard('Loved', ago, 20)),
      heard('Once', 45, 20),
      ...[10, 40, 50].map((ago) => heard('Still', ago, 20)),
    ],
    NOW,
  );
  assert.deepEqual(titles(plan.forgotten), ['Loved']);
});

test('for now: a playlist is itself and not the records in it', () => {
  const list = { context: 'applemusic:playlist:1', contextName: 'Coffee' };
  const plan = planForNow([1, 2, 5].map((ago) => heard(`Record ${ago}`, ago, 8, list)), NOW);
  assert.deepEqual(titles(plan.moment), ['Coffee']);
});

test('for now: a record left halfway goes on with the next song', () => {
  const songs = ['A', 'B', 'C', 'D', 'E', 'F'];
  assert.equal(leftAt(songs, ['A', 'B', 'C']), 3);
  assert.equal(leftAt(songs, ['A', 'B', 'C', 'D', 'E']), null, 'as good as finished');
  assert.equal(leftAt(songs, ['D']), null, 'one song');
  assert.equal(leftAt(songs, ['A', 'D', 'B']), null, 'shuffled');
});

test('for now: editions and guests are the same record', () => {
  assert.equal(albumKey('Golden Heart (Remastered)', 'Mark Knopfler, Friends'), albumKey('golden heart', 'Mark Knopfler'));
});

test('for now: from what was heard to what can be played, with why, and nothing twice', async () => {
  const clock = { at: 0 };
  const log = new ListeningLog({ store: new SqliteListeningStore({ dbPath: ':memory:' }), enabled: () => true, now: () => clock.at });
  const play = (from: number, album: string, artist: string, songs: string[]): void => {
    clock.at = from;
    for (const title of songs) {
      const zone = (state: string): ApiZoneState =>
        ({ id: 1, name: 'Kitchen', state, track: { title, artist, album, coverUrl: '' }, source: { kind: 'track', id: `applemusic:track:${title}`, name: 'Apple Music', seekable: true }, group: null }) as unknown as ApiZoneState;
      for (let minute = 0; minute < 4; minute += 1) {
        log.observe(zone('playing'));
        clock.at += 60_000;
      }
    }
    log.observe({ id: 1, name: 'Kitchen', state: 'stopped', source: null, track: null, group: null } as unknown as ApiZoneState);
  };
  const songs = ['A', 'B', 'C', 'D', 'E', 'F'];
  for (const ago of [40, 50, 60]) play(at(ago, 20), 'Loved', 'Sting', songs);
  play(at(1, 20), 'Halfway', 'U2', ['A', 'B']);
  play(at(1, 22), 'Nowhere', 'Nobody', songs);
  clock.at = NOW;

  const album = (name: string, artist: string, addedAt?: string): ApiBrowseItem & { addedAt?: string } =>
    ({ id: `b1.c.album.${Buffer.from('applemusic').toString('base64url')}.${Buffer.from(`applemusic:album:${name}`).toString('base64url')}`, name, artist, kind: 'album', browsable: true, playable: true, service: 'applemusic', ...(addedAt ? { addedAt } : {}) }) as never;
  const searched: string[] = [];
  const service = new ForNowService({
    listeningLog: log,
    collection: { list: async () => ({ items: [album('Loved (Deluxe)', 'Sting'), album('Fresh', 'Sting', new Date(at(3, 9)).toISOString())] }) } as never,
    discover: { describe: async () => ({ shelves: [{ items: [album('Loved', 'Sting'), album('More', 'Sting'), album('Else', 'Someone')] }] }) } as never,
    browse: {
      describeItem: async () => null,
      search: async ({ query }: { query: string }) => {
        searched.push(query);
        return { items: { album: query.startsWith('Halfway') ? [album('Halfway', 'U2')] : [album('Something', 'Other')] } } as never;
      },
      browse: async () => ({ items: songs.map((name) => ({ id: `applemusic:track:${name}`, name, kind: 'track' })) }) as never,
    },
    playing: () => new Set(),
    now: () => clock.at,
  });
  const { items } = await service.describe();
  assert.deepEqual(items.map((item) => [item.title, item.reason.kind]), [
    ['Halfway', 'unfinished'],
    ['Fresh', 'new'],
    ['Loved (Deluxe)', 'forgotten'],
    ['More', 'artist'],
  ]);
  const goesOn = parseParentContext(items[0]!.uri);
  assert.deepEqual([goesOn?.startItem, goesOn?.parent, goesOn?.startIndex], ['applemusic:track:C', 'applemusic:album:Halfway', 2]);
  const asked = searched.length;
  await service.describe();
  assert.equal(searched.length, asked, 'what was looked up is not asked again');
});
