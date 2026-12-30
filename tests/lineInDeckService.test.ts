import assert from 'node:assert/strict';
import { test } from './testHarness';
import { LineInDeckService, type DeckNews } from '../src/application/inputs/lineInDeckService';
import { DiscTitleService } from '../src/application/inputs/discTitleService';
import { SonnClientApiHandler } from '../src/adapters/http/sonnClientApi/sonnClientApiHandler';
import { Readable } from 'node:stream';

function house() {
  const rooms: Array<Record<string, any>> = [
    { id: 1, mode: 'play', audiopath: 'linein://cd', title: 'Zoo Station', time: 40 },
    { id: 2, mode: 'stop', audiopath: 'linein:cd', title: 'Old' },
    { id: 3, mode: 'play', audiopath: 'linein:tape', title: 'Tape' },
  ];
  const asked: unknown[] = [];
  const shown: string[] = [];
  const decks = new LineInDeckService({
    zones: () =>
      ({
        getAllZoneStates: () => rooms,
        applyPatch: (id: number, patch: object) => void Object.assign(rooms.find((room) => room.id === id)!, patch),
        inputs: { updateInputTiming: (id: number, time: number, duration: number) => void (asked.push([id, time, duration]), (rooms.find((room) => room.id === id)!.time = time)) },
      }) as never,
    titles: {
      trackChanged: (inputId, { position }) => void asked.push([inputId, position !== undefined ? 'track' : 'track, place unknown']),
      showKept: (inputId) => void shown.push(rooms[0]!.title + '|' + inputId),
      unfollow: (inputId) => void asked.push([inputId, 'unfollow']),
    },
  });
  return { rooms, asked, shown, decks, room: rooms[0]! };
}

test('line-in player: another track shows in the rooms that listen, and is recognized again', () => {
  const { rooms, asked, shown, decks, room } = house();
  decks.hear('cd', { state: 'playing', disc: 1, track: 1 });
  assert.deepEqual(asked.splice(0), [['cd', 'track, place unknown']]);
  assert.equal(room.title, 'Zoo Station', 'the first word of the player changes nothing that was known');

  decks.hear('cd', { state: 'playing', disc: 1, track: 2, position: 0.4 });
  assert.deepEqual(asked.splice(0), [['cd', 'track'], [1, 0.4, 0]], 'without a length, at which the clock would stop the room');
  assert.deepEqual([room.title, room.album, room.artist, room.duration], ['Track 2', 'CD 1', '', 0]);
  assert.deepEqual([rooms[1]!.title, rooms[2]!.title], ['Old', 'Tape']);
  assert.deepEqual(shown, ['Zoo Station|cd', 'Track 2|cd'], 'what is kept of the track comes over its number');

  room.title = 'Even Better Than the Real Thing';
  decks.hear('cd', { state: 'playing', disc: 1, track: 2, position: 1.4 });
  assert.deepEqual(asked, [], 'the clock of the room is close enough');
  decks.hear('cd', { state: 'playing', disc: 1, track: 2, position: 9 });
  assert.deepEqual(asked.splice(0), [[1, 9, 0]]);
  assert.equal(room.title, 'Even Better Than the Real Thing');

  decks.hear('cd', { state: 'playing', disc: 5 });
  assert.equal(room.title, 'CD 5', 'on its way to another disc');
  assert.deepEqual([decks.discOf('cd'), decks.trackOf('cd'), decks.discOf('tape')], [5, null, null]);
});

test('line-in player: a pause on the player itself pauses the room, and switching off does not', () => {
  const { asked, decks, room } = house();
  decks.hear('cd', { state: 'playing', disc: 1, track: 1 });
  decks.hear('cd', { state: 'paused', disc: 1, track: 1 });
  assert.equal(room.mode, 'pause');
  decks.hear('cd', { state: 'playing', disc: 1, track: 1 });
  assert.equal(room.mode, 'play');
  assert.deepEqual(asked.at(-1), [1, 40, 0], 'on from where the room stopped');
  decks.hear('cd', { state: 'stopped' });
  assert.deepEqual([room.mode, room.title], ['play', 'Zoo Station'], 'the end of its sound says that');
  room.mode = 'pause';
  decks.hear('cd', { state: 'playing', disc: 1 });
  assert.equal(room.mode, 'pause', 'switched on: the room starts when there is sound');
  decks.hear('cd', null);
  decks.hear('cd', null);
  assert.deepEqual(asked.filter((entry) => (entry as unknown[])[1] === 'unfollow').length, 1);
  assert.equal(decks.discOf('cd'), null);
});

test('line-in player: a device speaks only for its own inputs, and nonsense is no news', async () => {
  const heard: Array<[string, DeckNews | null]> = [];
  const config = {
    zones: [],
    inputs: { lineIn: { inputs: [{ id: 'cd', source: { type: 'sendspin', clientId: 'pi-in' } }, { id: 'other', source: { type: 'sendspin', clientId: 'attic-in' } }] } },
    sonnClients: { devices: [{ deviceId: 'pi', sources: [{ clientId: 'pi-in' }] }] },
  };
  const handler = new SonnClientApiHandler({ getConfig: () => config, updateConfig: async () => config } as never, 7090, undefined, undefined, { setClientAlias: () => undefined }, { hear: (id, news) => void heard.push([id, news]) });
  const post = async (sources: unknown[]): Promise<void> => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ sources }))]), { method: 'POST', headers: { host: 'h' } });
    const res = { writeHead: () => res, end: () => undefined, setHeader: () => undefined };
    await (handler as any).handleStatus(req, res, 'pi');
  };
  await post([{ client_id: 'pi-in', playing: { state: 'playing', disc: 3, track: 2, position: 1.5 } }, { client_id: 'attic-in', playing: { state: 'playing' } }]);
  await post([{ client_id: 'pi-in', playing: { state: 'playing', disc: 'x', track: -1, position: -3 } }]);
  await post([{ client_id: 'pi-in', playing: { state: 'dancing' } }]);
  await post([{ client_id: 'pi-in' }]);
  assert.deepEqual(heard, [['cd', { state: 'playing', disc: 3, track: 2, position: 1.5 }], ['cd', { state: 'playing' }], ['cd', null], ['cd', null]]);
});

test('line-in player: a changer is told what its disc is called, once at every track', () => {
  const { decks, room } = house();
  const albums: Record<number, string> = { 4: 'Sacred Love (Bonus Track Version)' };
  const songs: Record<string, string> = {};
  const shown: string[] = [];
  const titles = new DiscTitleService({
    stateOf: (id) => decks.stateOf(id),
    discOf: (id) => decks.discOf(id),
    trackOf: (id) => decks.trackOf(id),
    albumOn: (_id, disc) => albums[disc] ?? null,
    songOn: (_id, disc, track) => songs[`${disc}/${track}`] ?? null,
    isHeard: () => room.mode === 'play',
    show: (_id, title) => void shown.push(title),
  });
  const hear = (news: DeckNews | null): string[] => {
    decks.hear('cd', news);
    titles.update('cd');
    return shown.splice(0);
  };
  assert.deepEqual(hear({ state: 'playing', disc: 4 }), [], 'the disc is still being read');
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 1 }), ['Sacred Love']);
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 1, position: 9 }), []);
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 2 }), ['Sacred Love'], 'the next track wiped it off');
  assert.deepEqual(hear({ state: 'paused', disc: 4, track: 2 }), []);
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 2 }), []);

  room.mode = 'stop';
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 1 }), [], 'nobody listens, so it is not going to be known either');
  room.mode = 'play';
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 1 }), ['Detecting CD']);
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 1 }), []);
  songs['1/1'] = 'Not for Sale';
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 1 }), ['Not for Sale'], 'one song does not say which album');
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 2 }), ['Detecting CD'], 'the song before is not what plays now');
  albums[1] = 'Nux Vomica';
  assert.deepEqual(hear({ state: 'playing', disc: 1, track: 2 }), ['Nux Vomica'], 'as soon as it is known');
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 1 }), ['Sacred Love'], 'back on the first one');
  hear({ state: 'stopped' });
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 1 }), ['Sacred Love'], 'switched on again');
  albums[4] = 'Brand New Day';
  assert.deepEqual(hear({ state: 'playing', disc: 4, track: 2 }), ['Brand New Day'], 'another disc was put in its place');
});
