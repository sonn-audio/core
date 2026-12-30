import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { DiscMemory, type DiscTitle } from '../src/adapters/inputs/linein/discMemory';
import { LineInMetadataService } from '../src/adapters/inputs/linein/lineInMetadataService';
import type { AlbumSong } from '../src/shared/appleAlbumLookup';

const song = (album: string, number: number, count: number, title: string, artist = 'U2'): AlbumSong => ({ album, number, count, title, artist, albumName: `Album ${album}`, coverurl: `${album}.jpg`, duration: 200 + number });
const BEST = [song('best/1', 1, 16, 'Even Better Than the Real Thing'), song('best/1', 4, 16, 'Electrical Storm (William Orbit Mix)'), song('best/1', 5, 16, 'One')];
const LONG = BEST.map((entry) => ({ ...entry, album: 'long/1', count: 17, albumName: 'Album long' }));
const OTHERS = [song('achtung/1', 3, 12, 'One'), song('tribute/1', 5, 9, 'One', 'The Cover Band'), song('hits/1', 4, 30, 'Electrical Storm')];
const JANET = [song('rope/1', 5, 22, 'You', 'Janet Jackson'), song('rope/1', 4, 22, 'My Need', 'Janet Jackson')];
const PRAYER = [song('prayer/1', 1, 8, 'Eighth Night', 'A Reciter')];

async function memory() {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'discs-')), 'discs.json');
  const all = [...LONG, ...BEST, ...OTHERS, ...JANET, ...PRAYER];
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
  const known: string[] = [];
  return { file, state, known, discs: new DiscMemory(file, lookup, (inputId) => void known.push(inputId)), again: () => new DiscMemory(file, lookup) };
}

test('discs of a changer: two songs on their place give the album, and with it the other tracks', async () => {
  const { discs, state, known: told, again } = await memory();
  assert.equal(discs.recall('cd', 1, 5), null);
  const one = { title: 'One', artist: 'U2', album: 'Achtung Baby', coverurl: 'achtung.jpg', duration: 276 };
  assert.deepEqual(await discs.learn('cd', 1, 5, one), one, 'one song can be on any album, so it stays as it was recognized');
  assert.equal(discs.recall('cd', 1, 1), null);
  assert.deepEqual(discs.contents('cd'), [{ disc: 1, album: 'Achtung Baby', artist: 'U2', coverUrl: 'achtung.jpg', tracks: [] }], 'a guess, and not known what else is on it');
  assert.deepEqual([discs.albumOn('cd', 1), told], [null, ['cd']]);

  const storm = await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2', album: 'Hits' });
  assert.deepEqual([storm.album, storm.coverurl, storm.duration], ['Album best/1', 'best/1.jpg', 204], 'the shortest of the albums that have both');
  assert.equal(discs.recall('cd', 1, 5)!.album, 'Album best/1', 'the first one moves to the album too');
  assert.equal(discs.recall('cd', 1, 1)!.title, 'Even Better Than the Real Thing', 'never heard, still known');
  assert.equal(discs.recall('cd', 2, 1), null);
  assert.deepEqual([discs.albumOn('cd', 1), discs.albumOn('cd', 2), told], ['Album best/1', null, ['cd', 'cd']]);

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

test('discs of a changer: a song that was recognized wrong does not keep the others from naming the disc', async () => {
  const { discs } = await memory();
  await discs.learn('cd', 1, 1, { title: 'Eighth Night', artist: 'A Reciter', album: 'Prayers' });
  await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2' });
  assert.equal(discs.recall('cd', 1, 5), null, 'one against one says nothing');
  assert.equal((await discs.learn('cd', 1, 5, { title: 'One', artist: 'U2' })).album, 'Album best/1');
  assert.equal(discs.recall('cd', 1, 1)!.title, 'Even Better Than the Real Thing', 'and the wrong one is put right');
});

test('discs of a changer: another song than is kept is only believed when a longer capture says it too', async () => {
  const { discs } = await memory();
  await discs.learn('cd', 1, 5, { title: 'One', artist: 'U2' });
  await discs.learn('cd', 1, 4, { title: 'Electrical Storm', artist: 'U2' });
  const stream = new EventEmitter();
  const registry = { getSession: () => ({ format: { sampleRate: 100, channels: 1, bitDepth: 8 } }), getStream: () => stream, getActiveSessions: () => [], onAnyStart: () => () => undefined };
  const room = { id: 1, audiopath: 'linein:cd', title: '' };
  const service = new LineInMetadataService(registry as never, discs);
  service.initOnce({
    configPort: { getConfig: () => ({ zones: [{ id: 1 }], inputs: { lineIn: { inputs: [{ id: 'cd', name: 'CD' }] } } }) } as never,
    zoneManager: {
      getZoneState: () => room,
      getAllZoneStates: () => [room],
      applyPatch: (_id: number, patch: object) => void Object.assign(room, patch),
      inputs: { updateInputMetadata: (_id: number, { title }: DiscTitle) => void (room.title = title ?? ''), updateInputTiming: () => undefined },
    } as never,
  });
  const inside = service as unknown as { lookupMetadata: (pcm: Buffer, seconds: number) => Promise<DiscTitle | null>; captureSnippet: (inputId: string, stream: unknown) => { stop: () => void } };
  /** Plays the first track, which is recognized as these, by the length of what was captured. */
  const play = async (as: Record<number, DiscTitle | null>): Promise<number[]> => {
    const asked: number[] = [];
    inside.lookupMetadata = async (_pcm, seconds) => (asked.push(seconds), as[seconds] ?? null);
    service.trackChanged('cd', { disc: 1, track: 1, position: 0 });
    service.showKept('cd');
    inside.captureSnippet('cd', stream);
    for (let i = 0; i < 3; i++) {
      stream.emit('data', Buffer.alloc(5000));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    service.stop();
    return asked;
  };
  const wrong = { title: 'Eighth Night', artist: 'A Reciter' };
  const right = { title: 'Even Better Than the Real Thing', artist: 'U2' };

  assert.deepEqual(await play({ 5: right }), [5], 'what is kept needs no second time');
  assert.deepEqual(await play({ 5: wrong, 12: right }), [5, 12]);
  assert.deepEqual([room.title, discs.recall('cd', 1, 4)?.album], [right.title, 'Album best/1']);
  await play({ 5: wrong, 12: null });
  assert.deepEqual([room.title, discs.recall('cd', 1, 4)?.album], [right.title, 'Album best/1'], 'nothing the second time leaves it as it was');
  await play({ 5: wrong, 12: wrong });
  assert.deepEqual([room.title, discs.recall('cd', 1, 1)?.title, discs.recall('cd', 1, 4)], [wrong.title, wrong.title, null], 'another disc after all');
});
