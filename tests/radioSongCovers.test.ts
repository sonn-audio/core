import assert from 'node:assert/strict';
import type { AlbumSong } from '@/shared/appleAlbumLookup';
import { sharesArtist } from '@/shared/sameSong';
import { SongCovers } from '@/application/zones/radio/songCovers';
import { RadioSongCoverService, songCoverOn } from '@/application/zones/radio/radioSongCoverService';
import type { ZoneContext } from '@/application/zones/internal/zoneTypes';
import { test } from './testHarness';

const song = (title: string, artist: string, albumName: string, more: Partial<AlbumSong> = {}): AlbumSong => ({ album: `${albumName}/1`, number: 1, count: 1, title, artist, albumName, coverurl: albumName, ...more });
const find = (songs: AlbumSong[], title: string, artist: string): Promise<string | null> => new SongCovers({ albumsWith: async () => songs }).find(title, artist);

test('song cover: the record it came out on goes before a compilation, a mix and a concert', async () => {
  const songs = [
    song('Yellow (Live)', 'Coldplay', 'Live 2012'),
    song('Yellow', 'Coldplay', 'Hits of 2000', { gathered: true }),
    song('Yellow (Club Mix)', 'Coldplay', 'Yellow Mixes'),
    song('Yellow', 'Coldplay', 'Parachutes'),
  ];
  assert.equal(await find(songs, 'YELLOW', 'coldplay'), 'Parachutes');
  assert.equal(await find(songs.slice(0, 1), 'Yellow', 'Coldplay'), 'Live 2012');
});

test('song cover: another song or another act has none', async () => {
  assert.equal(await find([song('Clocks', 'Coldplay', 'A'), song('Yellow', 'Somebody', 'B')], 'Yellow', 'Coldplay'), null);
  assert.equal(sharesArtist('Queen', 'Queensrÿche'), false);
  assert.equal(sharesArtist('Kygo & Ryan Tedder', 'Kygo'), true);
  assert.equal(sharesArtist('The Prodigy', 'Prodigy'), true);
  assert.equal(sharesArtist('Queen feat. David Bowie', 'David Bowie, Queen'), true);
});

test('song cover: a station that sends the title before the artist has its covers too', async () => {
  assert.equal(await find([song('Jump for Joy', '2 Unlimited', 'Real Things')], '2 UNLIMITED', 'Jump For Joy'), 'Real Things');
});

test('song cover: a song is asked for once, and a catalogue that fails is asked again', async () => {
  let asked = 0;
  let down = true;
  const covers = new SongCovers({
    albumsWith: async () => {
      asked += 1;
      if (down) throw new Error('down');
      return [song('Yellow', 'Coldplay', 'Parachutes')];
    },
  });
  await assert.rejects(covers.find('Yellow', 'Coldplay'));
  down = false;
  await Promise.all([covers.find('Yellow', 'Coldplay'), covers.find('Yellow', 'Coldplay')]);
  assert.equal(await covers.find('yellow', 'Coldplay'), 'Parachutes');
  assert.equal(asked, 2);
});

function room(options: { on?: boolean; waitMs?: number; row?: string } = {}) {
  const answers = new Map<string, (cover: string | null) => void>();
  const known = new Map<string, string | null>();
  let on = options.on ?? true;
  const ctx = { metadata: {}, state: { mode: 'play', title: '', artist: '', coverurl: 'logo' }, queueController: { current: () => ({ coverurl: options.row ?? 'logo' }) } } as unknown as ZoneContext;
  const service = new RadioSongCoverService({
    covers: { known: (title) => known.get(title), find: (title) => new Promise((resolve) => answers.set(title, resolve)) },
    isOn: () => on,
    getZone: () => ctx,
    show: (_id, title, cover) => Object.assign(ctx.state, title, cover === undefined ? {} : { coverurl: cover }),
    log: { debug: () => undefined } as never,
    waitMs: options.waitMs ?? 1000,
  });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    ctx,
    known,
    play: (title: string, artist = 'Act') => service.title(1, { title, artist }),
    answer: async (title: string, cover: string | null) => { answers.get(title)!(cover); await settle(); },
    asked: () => [...answers.keys()],
    off: () => { on = false; },
  };
}

test('radio cover: the title is there at once, its cover follows, and the news has the logo', async () => {
  const { ctx, play, answer } = room();
  play('One');
  assert.equal(ctx.state.title, 'One');
  await answer('One', 'cover 1');
  assert.equal(ctx.state.coverurl, 'cover 1');
  assert.equal(songCoverOn(ctx)?.logo, 'logo');
  play('News', '');
  assert.equal(ctx.state.coverurl, 'logo');
  assert.equal(songCoverOn(ctx), null);
});

test('radio cover: from song to song the logo is remembered, and an unknown song shows it', async () => {
  const { ctx, known, play, answer } = room();
  known.set('One', 'cover 1').set('Two', 'cover 2');
  play('One');
  play('Two');
  assert.equal(ctx.state.coverurl, 'cover 2');
  play('Three');
  await answer('Three', null);
  assert.equal(ctx.state.coverurl, 'logo');
});

test('radio cover: an answer that comes after the next title is left out', async () => {
  const { ctx, play, answer } = room();
  play('One');
  play('Two');
  await answer('One', 'cover 1');
  assert.equal(ctx.state.coverurl, 'logo');
  await answer('Two', 'cover 2');
  assert.equal(ctx.state.coverurl, 'cover 2');
});

test('radio cover: a slow answer does not leave the last cover by the next song', async () => {
  const { ctx, known, play, answer } = room({ waitMs: 5 });
  known.set('One', 'cover 1');
  play('One');
  play('Two');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ctx.state.coverurl, 'logo');
  await answer('Two', 'cover 2');
  assert.equal(ctx.state.coverurl, 'cover 2');
});

test('radio cover: a station without a logo has no cover left when the song is over', () => {
  const { ctx, known, play } = room({ row: '' });
  ctx.state.coverurl = '';
  known.set('One', 'cover 1');
  play('One');
  play('News', '');
  assert.equal(ctx.state.coverurl, '');
});

test('radio cover: switched off nothing is asked, and the next title brings the logo back', () => {
  const { ctx, known, play, asked, off } = room();
  known.set('One', 'cover 1');
  play('One');
  off();
  play('Two');
  assert.equal(ctx.state.coverurl, 'logo');
  assert.deepEqual(asked(), []);
});

test('radio cover: a station that names itself is no song to look up', () => {
  const { ctx, play, asked } = room();
  ctx.state.station = 'NPO Radio 2';
  play('NPO Radio 2 Top 2000 - NPO', 'NPO Radio 2');
  assert.equal(ctx.state.coverurl, 'logo');
  assert.deepEqual(asked(), []);
});
