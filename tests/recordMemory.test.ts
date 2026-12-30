import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import type { AlbumSong } from '../src/shared/appleAlbumLookup';
import { RecordMemory } from '../src/adapters/inputs/linein/recordMemory';

const album = (id: string, artist: string, titles: string[]): AlbumSong[] =>
  titles.map((title, index) => ({ album: id, number: index + 1, count: titles.length, title, artist, albumName: `Album ${id}`, coverurl: `${id}.jpg`, duration: 200 }));
const WAR = album('war', 'U2', ['Sunday Bloody Sunday', 'Seconds', "New Year's Day", 'Like a Song', 'Drowning Man', 'The Refugee', 'Two Hearts Beat as One']);
const DELUXE = album('deluxe', 'U2', [...WAR.map(({ title }) => title), 'Endless Deep']);
const BEST = album('best', 'U2', ['Pride', "New Year's Day", 'With or Without You', 'Seconds', 'Sunday Bloody Sunday', 'Bad']);
const ROPE = album('rope', 'Janet Jackson', ['Velvet Rope', 'You', 'Got Til Its Gone']);
const BOND = album('bond', 'Various Artists', ['Time to Get Out', 'The Palio', 'Inside Man']);

async function turntable() {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'records-')), 'records.json');
  const all = [...BOND, ...DELUXE, ...WAR, ...BEST, ...ROPE];
  const state = { down: false, asked: 0, now: 1_000 };
  const lookup = {
    albumsWith: async (title: string) => {
      state.asked += 1;
      if (state.down) throw new Error('down');
      return all.filter((song) => song.title === title);
    },
    song: async (id: string) => all.filter((song) => `${song.album}-${song.number}` === id),
    songsOf: async (id: string) => all.filter((song) => song.album === id),
  };
  const make = () => new RecordMemory(file, lookup, () => (state.now += 1_000));
  const records = make();
  return { records, state, make, file, lookup, play: (title: string, artist = 'U2', name?: string) => records.learn('lp', { title, artist, album: name }) };
}

test('records of a turntable: two songs in their order give the record, and one is enough the next time', async () => {
  const { records, play, state, make } = await turntable();
  assert.equal((await play('Sunday Bloody Sunday', 'U2', 'Hits')).album, 'Hits', 'one song can be on any album');
  assert.deepEqual([records.playing('lp'), records.contents('lp')], [{ id: null, track: null }, []]);

  const seconds = await play('Seconds (Remastered)');
  assert.deepEqual([seconds.album, seconds.coverurl], ['Album war', 'war.jpg'], 'not the best-of, which has them the other way round, nor the longer edition');
  assert.deepEqual(records.playing('lp'), { id: 'war', track: 2 });
  assert.deepEqual([records.contents('lp')[0]!.artist, records.contents('lp')[0]!.tracks.length], ['U2', 7]);

  const { asked } = state;
  await play('Seconds');
  assert.equal((await play('Drowning Man')).album, 'Album war', 'two songs further, still on it');
  assert.equal(state.asked, asked, 'nothing to look up on a known record');

  await play('You', 'Janet Jackson');
  assert.deepEqual(records.playing('lp'), { id: null, track: null }, 'another record, not known yet');
  await play('Got Til Its Gone', 'Janet Jackson');
  assert.deepEqual(records.contents('lp').map(({ id }) => id), ['rope', 'war'], 'the last one first');

  const later = make();
  await later.load();
  assert.equal(later.recall('lp', { title: 'The Refugee', artist: 'U2' })!.album, 'Album war');
  await later.learn('lp', { title: 'The Refugee', artist: 'U2' });
  assert.deepEqual([later.playing('lp'), later.contents('lp')[0]!.id], [{ id: 'war', track: 6 }, 'war'], 'known again after one song');
  state.now += 16 * 60_000;
  assert.deepEqual(later.playing('lp'), { id: null, track: null }, 'nobody knows what lies there after a while');
});

test('records of a turntable: the edition its owner names is kept, also when the record turns out to be a longer album', async () => {
  const { records, play, make } = await turntable();
  await play('The Refugee');
  await play('Two Hearts Beat as One');
  assert.equal(await records.setEdition('lp', 'nope', 'Mono'), false);
  assert.equal(await records.setEdition('lp', 'war', 'Mono'), true);
  const later = make();
  await later.load();
  assert.equal(later.contents('lp')[0]!.edition, 'Mono');
  await play('Endless Deep');
  assert.deepEqual(records.contents('lp').map(({ id, edition }) => [id, edition]), [['deluxe', 'Mono']]);
  await records.setEdition('lp', 'deluxe', null);
  assert.equal('edition' in records.contents('lp')[0]!, false);
});

test('records of a turntable: an edition brings its own sleeve, once somebody has answered', async () => {
  const { records, play, state, file, lookup } = await turntable();
  await play('Sunday Bloody Sunday');
  await play('Seconds');
  await records.setEdition('lp', 'war', 'Mono');
  assert.equal(records.contents('lp')[0]!.coverUrl, 'war.jpg');

  const answers: Array<string | null | Error> = [new Error('down'), 'mono.jpg', null];
  const asked: string[] = [];
  const later = new RecordMemory(file, lookup, () => (state.now += 1_000), async (...what) => {
    asked.push(what.join('/'));
    const answer = answers.shift()!;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  await later.load();
  await later.setEdition('lp', 'war', 'Mono');
  assert.deepEqual([later.contents('lp')[0]!.coverUrl, later.song('lp')!.coverurl], ['war.jpg', 'war.jpg']);
  await later.setEdition('lp', 'war', 'Mono Mix');
  assert.deepEqual([later.contents('lp')[0]!.coverUrl, later.song('lp')!.coverurl], ['mono.jpg', 'mono.jpg']);
  await later.setEdition('lp', 'war', null);
  assert.equal(later.contents('lp')[0]!.coverUrl, 'war.jpg');
  assert.deepEqual(asked.slice(-1), ['Album war/U2/Mono Mix']);
});

test('records of a turntable: a record that has all of it takes the place of one that was guessed', async () => {
  const { records, play } = await turntable();
  await play('Drowning Man', 'U2', 'Album deluxe');
  await play('Two Hearts Beat as One', 'U2', 'Album deluxe');
  assert.deepEqual(records.contents('lp').map(({ id }) => id), ['deluxe'], 'the one the songs were recognized with goes before the shortest');
  assert.equal((await play('Endless Deep')).album, 'Album deluxe');

  const other = await turntable();
  await other.play('The Refugee');
  await other.play('Two Hearts Beat as One');
  assert.equal(other.records.playing('lp').id, 'war');
  await other.play('Endless Deep');
  assert.deepEqual(other.records.contents('lp').map(({ id }) => id), ['deluxe']);
});

test('records of a turntable: without the catalogue it is asked again while the song plays', async () => {
  const { records, play, state } = await turntable();
  await play('Sunday Bloody Sunday');
  state.down = true;
  await play('Seconds');
  assert.equal(records.playing('lp').id, null);
  state.down = false;
  await play('Seconds');
  assert.equal(records.playing('lp').id, 'war');
});

test('records of a turntable: a soundtrack the catalogue signs with nobody in particular keeps the artist that was heard', async () => {
  const { records } = await turntable();
  const heard = (title: string, appleId: string) => records.learn('lp', { title, artist: 'David Arnold', appleId });
  await heard('Time to Get Out', 'bond-1');
  const palio = await heard('The Palio', 'bond-2');
  assert.deepEqual([palio.album, palio.artist, records.playing('lp').track], ['Album bond', 'David Arnold', 2]);
  assert.equal(records.contents('lp')[0]!.artist, '');
});
