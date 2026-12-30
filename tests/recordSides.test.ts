import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { fetchPressings, type PressedSong } from '../src/adapters/content/enrichment/vinylPressings';
import { RecordSides, sideOf, sidesOf } from '../src/adapters/inputs/linein/recordSides';
import type { ApiRecord } from '../src/domain/zones/apiTypes';

const TITLES = ['Born to Die', 'Off to the Races', 'Blue Jeans', 'Video Games'];
const record = (titles = TITLES): ApiRecord => ({
  id: '1/1', album: 'Born to Die', artist: 'Lana Del Rey', coverUrl: null,
  tracks: titles.map((title, index) => ({ track: index + 1, title, artist: 'Lana Del Rey', duration: 200 })),
});
const pressed = (places: string, titles = TITLES): PressedSong[] => places.split(' ').map((at, index) => ({ side: at[0]!, place: Number(at[1]), title: titles[index]! }));
const shortOf = ({ tracks }: ApiRecord) => tracks.map(({ track, side, place }) => `${track}${side ?? '-'}${place ?? ''}`).join(' ');

test('sides of a record: the division most pressings with these songs have', () => {
  const { tracks } = record();
  const sides = sidesOf(tracks, [pressed('A1 A2 B1 B2'), pressed('A1 B1 C1 D1'), pressed('A1 B1 C1 D1'), pressed('A1 A2 B1', TITLES.slice(1))]);
  assert.deepEqual(Object.values(sides!).map(({ side }) => side), ['A', 'B', 'C', 'D']);
  const other = pressed('A1 A2 B1 B2', ['Born to Die (Remastered)', 'Off 2 the Races', 'Blue Jeans', 'Video Games']);
  assert.equal(sidesOf(tracks, [other])![2]!.side, 'A', 'one that is spelled differently has the place that is left');
  assert.equal(sidesOf(tracks, [pressed('A1 A2 B1 B2', ['Ride', 'American', 'Cola', 'Video Games'])]), null, 'another record');
});

test('sides of a record: looked up once, kept, and asked again only when nothing answered', async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'sides-')), 'sides.json');
  const state = { asked: 0, down: true, now: 1_000 };
  const pressings = async () => {
    state.asked += 1;
    if (state.down) throw new Error('busy');
    return [pressed('B1 A1 A2 B2')];
  };
  const make = () => new RecordSides(file, pressings, () => state.now);
  const sides = make();
  assert.equal(shortOf(sides.on(record())), '1- 2- 3- 4-');
  await sides.settled();
  sides.on(record());
  await sides.settled();
  assert.equal(state.asked, 1, 'not at once again');

  Object.assign(state, { down: false, now: state.now + 6 * 60_000 });
  sides.on(record());
  sides.on(record());
  await sides.settled();
  assert.equal(shortOf(sides.on(record())), '2A1 3A2 1B1 4B2', 'in the order of the record');
  assert.equal(state.asked, 2);

  const later = make();
  await later.load();
  assert.equal(shortOf(later.on(record())), '2A1 3A2 1B1 4B2');
  assert.equal(state.asked, 2);
});

test('sides of a record: read from the vinyl among the releases of an album', async () => {
  const real = globalThis.fetch;
  const song = (number: string) => ({ number, title: `Song ${number}` });
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname.split('/').at(-1)} ${url.searchParams.get('query') ?? url.searchParams.get('offset')}`);
    const body = url.pathname.endsWith('release-group')
      ? { 'release-groups': [{ id: 'bond', title: 'Best of Bond… James Bond' }, { id: 'other', title: 'The Best of Bond' }] }
      : url.searchParams.get('offset') === '0'
        ? { 'release-count': 3, releases: [{ media: [{ format: 'CD', tracks: [song('1')] }] }, { media: [{ format: '12" Vinyl', tracks: [song('1'), song('2')] }] }] }
        : { 'release-count': 3, releases: [{ media: [{ format: '12" Vinyl', tracks: [song('A1'), song('B')] }, { format: '12" Vinyl', tracks: [song('C1')] }] }] };
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  try {
    const found = await fetchPressings('The Best Of Bond... James Bond', '', []);
    assert.deepEqual(found.map((songs) => songs.map(({ side, place }) => side + place)), [['A1', 'B1', 'C1']]);
    assert.deepEqual(asked, ['release-group releasegroup:"Best Of Bond... James Bond"', 'release 0', 'release 2']);
  } finally {
    globalThis.fetch = real;
  }
});

test('sides of a record: which one is up, and when it has to be turned', () => {
  const onSides = (places: string) => record().tracks.map((song, index) => ({ ...song, ...pressed(places)[index]! }));
  assert.deepEqual(sideOf(onSides('A1 A2 A3 B1'), 2, 1_000), { name: 'A', disc: null, last: false, ends: 401_000 });
  assert.deepEqual(sideOf(onSides('A1 A2 A3 B1'), 3, null), { name: 'A', disc: null, last: true, ends: null });
  assert.deepEqual(sideOf(onSides('A1 B1 C1 C2'), 3, 0), { name: 'C', disc: 2, last: false, ends: 400_000 });
  assert.equal(sideOf(onSides('A1 A2 B1 B2').map((song) => ({ ...song, duration: song.track === 2 ? 0 : 200 })), 1, 0)!.ends, null);
  assert.equal(sideOf(record().tracks, 1, 0), null, 'no pressing');
  assert.equal(sideOf(onSides('A1 A2 B1 B2'), null, 0), null);
});
