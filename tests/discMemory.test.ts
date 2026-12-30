import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { DiscMemory } from '../src/adapters/inputs/linein/discMemory';
import type { AlbumSong } from '../src/shared/appleAlbumLookup';

const song = (album: string, number: number, count: number, title: string, artist = 'U2'): AlbumSong => ({ album, number, count, title, artist, albumName: `Album ${album}`, coverurl: `${album}.jpg`, duration: 200 + number });
const BEST = [song('best/1', 1, 16, 'Even Better Than the Real Thing'), song('best/1', 4, 16, 'Electrical Storm (William Orbit Mix)'), song('best/1', 5, 16, 'One')];
const LONG = BEST.map((entry) => ({ ...entry, album: 'long/1', count: 17, albumName: 'Album long' }));
const OTHERS = [song('achtung/1', 3, 12, 'One'), song('tribute/1', 5, 9, 'One', 'The Cover Band'), song('hits/1', 4, 30, 'Electrical Storm')];
const JANET = [song('rope/1', 5, 22, 'You', 'Janet Jackson'), song('rope/1', 4, 22, 'My Need', 'Janet Jackson')];

async function memory() {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'discs-')), 'discs.json');
  const all = [...LONG, ...BEST, ...OTHERS, ...JANET];
  const state = { down: false, asked: 0 };
  const lookup = {
    albumsWith: async (title: string) => {
      state.asked += 1;
      if (state.down) throw new Error('down');
      return all.filter((entry) => entry.title.startsWith(title));
    },
    song: async () => [],
    songsOf: async (album: string) => all.filter((entry) => entry.album === album),
  };
  return { file, state, discs: new DiscMemory(file, lookup), again: () => new DiscMemory(file, lookup) };
}

test('discs of a changer: two songs on their place give the album, and with it the other tracks', async () => {
  const { discs, state, again } = await memory();
  assert.equal(discs.recall('cd', 1, 5), null);
  const one = { title: 'One', artist: 'U2', album: 'Achtung Baby', coverurl: 'achtung.jpg', duration: 276 };
  assert.deepEqual(await discs.learn('cd', 1, 5, one), one, 'one song can be on any album, so it stays as it was recognized');
  assert.equal(discs.recall('cd', 1, 1), null);
  assert.deepEqual(discs.contents('cd'), [{ disc: 1, album: 'Achtung Baby', artist: 'U2', coverUrl: 'achtung.jpg', tracks: [] }], 'a guess, and not known what else is on it');

  const storm = await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2', album: 'Hits' });
  assert.deepEqual([storm.album, storm.coverurl, storm.duration], ['Album best/1', 'best/1.jpg', 204], 'the shortest of the albums that have both');
  assert.equal(discs.recall('cd', 1, 5)!.album, 'Album best/1', 'the first one moves to the album too');
  assert.equal(discs.recall('cd', 1, 1)!.title, 'Even Better Than the Real Thing', 'never heard, still known');
  assert.equal(discs.recall('cd', 2, 1), null);

  const [known] = discs.contents('cd');
  assert.deepEqual([known!.disc, known!.album, known!.artist, known!.coverUrl, known!.tracks.map(({ track }) => track)], [1, 'Album best/1', 'U2', 'best/1.jpg', [1, 4, 5]]);

  const { asked } = state;
  assert.equal((await discs.learn('cd', 1, 5, { title: 'One (Remastered)', artist: 'U2', album: 'Elsewhere' })).album, 'Album best/1');
  assert.equal(state.asked, asked, 'nothing to look up for what is known');

  const later = again();
  await later.load();
  assert.equal(later.recall('cd', 1, 4)!.album, 'Album best/1', 'also after a restart');
});

test('discs of a changer: another song on a place is another disc, which is learned anew', async () => {
  const { discs } = await memory();
  await discs.learn('cd', 1, 5, { title: 'One', artist: 'U2' });
  await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2' });
  const you = await discs.learn('cd', 1, 5, { title: 'You', artist: 'Janet Jackson', album: 'The Velvet Rope' });
  assert.equal(you.album, 'The Velvet Rope');
  assert.deepEqual([discs.recall('cd', 1, 1), discs.recall('cd', 1, 4)], [null, null]);
  assert.equal((await discs.learn('cd', 1, 4, { title: 'My Need', artist: 'Janet Jackson' })).album, 'Album rope/1');
});

test('discs of a changer: without the catalogue the recognized titles are kept, and it is asked again', async () => {
  const { discs, state, file } = await memory();
  state.down = true;
  await discs.learn('cd', 1, 5, { title: 'One', artist: 'U2', album: 'Achtung Baby' });
  await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2' });
  assert.equal(discs.recall('cd', 1, 5)!.album, 'Achtung Baby');
  assert.ok((await readFile(file, 'utf8')).includes('Achtung Baby'));
  state.down = false;
  await Promise.all([discs.learn('cd', 1, 5, { title: 'One', artist: 'U2' }), discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2' })]);
  assert.equal(discs.recall('cd', 1, 1)!.album, 'Album best/1');
});

test('discs of a changer: a disc that was taken out stays on the shelf, and is known by one song when it comes back', async () => {
  const { discs, again } = await memory();
  const shelf = (from = discs) => from.everHeard('cd').map(({ id }) => id);
  const one = { title: 'One', artist: 'U2', album: 'Achtung Baby' };
  const storm = { title: 'Electrical Storm', artist: 'U2' };
  const you = { title: 'You', artist: 'Janet Jackson' };
  await discs.learn('cd', 1, 5, one);
  assert.deepEqual(shelf(), [], 'a guess is not on it');
  await discs.learn('cd', 1, 4, storm);
  await discs.learn('cd', 1, 5, you);
  await discs.learn('cd', 1, 4, { title: 'My Need', artist: 'Janet Jackson' });
  assert.deepEqual(shelf(), ['rope/1', 'best/1']);
  assert.deepEqual([discs.everHeard('cd')[1]!.album, discs.everHeard('cd')[1]!.tracks.length], ['Album best/1', 3]);

  const later = again();
  await later.load();
  assert.equal((await later.learn('cd', 3, 5, one)).album, 'Album best/1', 'in another place, after a restart');
  assert.deepEqual(shelf(later), ['best/1', 'rope/1']);
  await later.learn('cd', 1, 5, you);
  assert.deepEqual(shelf(later), ['rope/1', 'best/1'], 'the last one played first');
});
