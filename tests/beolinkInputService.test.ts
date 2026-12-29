import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { Writable } from 'node:stream';
import { test } from './testHarness';
import type { AppLeader } from '@sonn-audio/node-beolink';
import { BeolinkInputService, type BeolinkLeaderProduct } from '../src/adapters/inputs/beolink/beolinkInputService';
import type { BeolinkRoom } from '../src/adapters/outputs/beolink/beolinkNetwork';
import type { ZoneConfig } from '../src/domain/config/types';
import type { InputPlaybackController } from '../src/ports/InputsPort';
import type { PlaybackSource } from '../src/ports/EngineTypes';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LEADER = '3051.1293042.90000009@products.bang-olufsen.com';
const room = (id: number, name: string, rest: object = {}): ZoneConfig => ({ id, name, inputs: { beolink: { enabled: true } }, ...rest }) as unknown as ZoneConfig;

class FakeRoom extends EventEmitter {
  volume = { level: 0, muted: false };
  left = 0;
  listened: string[] = [];
  async listen(leader: string, source: string): Promise<void> {
    this.listened.push(`${source} ${leader}`);
    this.emit('session', { leader, address: '192.0.2.7', source });
  }
  async leave(): Promise<void> {
    this.left++;
  }
}

class FakeProduct extends EventEmitter {
  commands: string[] = [];
  running = false;
  constructor(readonly address: string) {
    super();
  }
  async sources(): Promise<object[]> {
    const one = (key: string, name: string, shareable: boolean) => ({ id: `${key}:${LEADER}`, name, type: name.toUpperCase(), product: 'Core', shareable });
    return [one('linein', 'Line-In', true), one('spotify', 'Spotify', false)];
  }
  start(): void {
    this.running = true;
  }
  stop(): void {
    this.running = false;
  }
  async command(command: string): Promise<void> {
    this.commands.push(command);
  }
}

function house(managerFits: () => Promise<void> = async () => undefined) {
  const rooms: Array<{ name: string; serial: string; sourceManager?: boolean; room: FakeRoom; released: boolean }> = [];
  const products: FakeProduct[] = [];
  const calls: unknown[][] = [];
  const sources: Array<Extract<PlaybackSource, { kind: 'pipe' }>> = [];
  const state = { changes: 0, leader: null as AppLeader | null };
  const input = new BeolinkInputService(
    { getSystemConfig: () => ({ audioserver: { ip: '192.0.2.1', uuid: 'u', macId: 'm' } }) } as never,
    {
      products: () => [LEADER],
      addressOf: () => '192.0.2.7',
      receive: (product, { onRoom }) => {
        const entry = { ...product, room: new FakeRoom(), released: false };
        rooms.push(entry);
        onRoom(entry.room as unknown as BeolinkRoom);
        return { release: async () => void (entry.released = true), leader: () => state.leader };
      },
    },
    (address) => {
      const product = new FakeProduct(address);
      products.push(product);
      return product as unknown as BeolinkLeaderProduct;
    },
    managerFits,
    1,
  );
  input.configure({
    startPlayback: (zoneId: number, label: string, source: PlaybackSource) => {
      calls.push(['start', zoneId, label]);
      if (source.kind === 'pipe') sources.push(source);
    },
    pausePlayback: (zoneId: number) => void calls.push(['pause', zoneId]),
    stopPlayback: (zoneId: number) => void calls.push(['stop', zoneId]),
    updateMetadata: (zoneId: number, metadata: object) => void calls.push(['metadata', zoneId, metadata]),
    updateTiming: (zoneId: number, elapsed: number, duration: number) => void calls.push(['timing', zoneId, elapsed, duration]),
  } as unknown as InputPlaybackController);
  input.onChange(() => void state.changes++);
  const chunk = (early: number, sampleRate = 44_100) => ({ pcm: Buffer.alloc(882 * 4, 1), playAt: process.hrtime.bigint() + BigInt(early * 1_000_000), sampleRate, missing: false });
  return { input, rooms, products, calls, sources, state, chunk };
}

const session = { leader: LEADER, address: '192.0.2.7', source: 'beoradio' };

test('BeoLink input: a room is on the network only when it is switched on and plays on no product itself', () => {
  const { input, rooms } = house();
  const own = room(3, 'Zolder', { transports: [{ id: 'beolink', jid: LEADER }], output: { id: 'beolink', jid: LEADER } });
  const off = room(4, 'Gang', { inputs: { beolink: { enabled: false } } });
  input.syncZones([room(1, 'Woonkamer'), room(2, 'Keuken'), own, off]);
  input.syncZones([room(1, 'Woonkamer'), room(2, 'Keuken'), own, off]);
  assert.deepEqual(rooms.map(({ name }) => name), ['Woonkamer', 'Keuken']);
  assert.match(rooms[0]!.serial, /^9000\d{4}$/);
  assert.notEqual(rooms[0]!.serial, rooms[1]!.serial);
  assert.equal(input.serialOf(1), rooms[0]!.serial);
  assert.equal(input.serialOf(3), null);

  input.syncZones([room(2, 'Bijkeuken')]);
  assert.deepEqual(rooms.map(({ name, released }) => [name, released]), [['Woonkamer', true], ['Keuken', true], ['Bijkeuken', false]]);
  assert.equal(rooms[2]!.serial, rooms[1]!.serial, 'another name, the same product');
  input.shutdown();
  assert.equal(rooms[2]!.released, false, 'the room stays known to the products when the server stops');
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

test('BeoLink input: one room is the source manager, under a number of its own', async () => {
  let taken = 2;
  const { input, rooms, state } = house(async () => {
    if (taken-- > 0) throw new Error('EADDRINUSE');
  });
  const manager = { inputs: { beolink: { enabled: true, sourceManager: true } } };
  input.syncZones([room(1, 'Woonkamer'), room(2, 'Keuken')]);
  const before = rooms[0]!.serial;
  input.syncZones([room(1, 'Woonkamer', manager), room(2, 'Keuken', manager)]);
  assert.deepEqual([rooms[0]!.released, input.serialOf(1), input.sourceManager()], [true, null, null], 'first it lets go of the ports');
  input.syncZones([room(1, 'Woonkamer', manager), room(2, 'Keuken', manager)]);
  const { changes } = state;
  await settle();
  assert.equal(rooms.length, 3);
  assert.equal(rooms[2]!.sourceManager, true);
  assert.notEqual(rooms[2]!.serial, before);
  assert.ok(state.changes > changes);
  assert.deepEqual([input.sourceManager(), input.isSourceManager(1), input.isSourceManager(2)], [{ zoneId: 1, refused: false }, true, false]);

  input.syncZones([room(1, 'Woonkamer'), room(2, 'Keuken')]);
  assert.deepEqual([rooms[3]!.serial, rooms[3]!.sourceManager, input.sourceManager()], [before, undefined, null]);
  input.shutdown();
});

test('BeoLink input: without the ports for it, the source manager stays the product it was', async () => {
  const { input, rooms } = house(async () => Promise.reject(new Error('EADDRINUSE')));
  input.syncZones([room(1, 'Woonkamer', { inputs: { beolink: { enabled: true, sourceManager: true } } })]);
  await settle();
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0]!.sourceManager, undefined);
  assert.deepEqual([input.sourceManager(), input.isSourceManager(1)], [{ zoneId: 1, refused: true }, false]);
  input.shutdown();
});

test('BeoLink input: a source manager switched off while it is found out does not come up', async () => {
  const { input, rooms } = house();
  input.syncZones([room(1, 'Woonkamer', { inputs: { beolink: { enabled: true, sourceManager: true } } })]);
  input.syncZones([]);
  await settle();
  assert.equal(rooms.length, 0);
  input.shutdown();
});

test('BeoLink input: a room taken along plays what comes, at its moments, and stops when it ends', async () => {
  const { input, rooms, calls, sources, chunk } = house();
  input.syncZones([room(1, 'Woonkamer')]);
  const { room: receiver } = rooms[0]!;
  receiver.emit('audio', chunk(2000));
  assert.deepEqual(calls, [], 'audio of no session is nobody\'s');
  receiver.emit('session', session);
  assert.equal(input.leaderOf(1)?.jid, LEADER);
  receiver.emit('audio', chunk(2000));
  receiver.emit('audio', chunk(2020));
  assert.deepEqual(calls, [['start', 1, 'beolink']]);
  const early = sources[0]!.heardAlong!.nextAt() - performance.now();
  assert.ok(early > 1900 && early < 2010, String(early));
  assert.equal(sources[0]!.heardAlong!.bySpeaker, undefined, 'the music is that of the room');

  receiver.emit('audio', chunk(2040, 48_000));
  assert.deepEqual(sources.map(({ sampleRate }) => sampleRate), [44_100, 48_000]);
  receiver.emit('end', undefined);
  assert.deepEqual(calls.at(-1), ['stop', 1]);
  assert.equal(input.leaderOf(1), null);
  receiver.emit('audio', chunk(2000));
  assert.equal(sources.length, 2);
  input.shutdown();
});

test('BeoLink input: a room plays a source of a product by itself, without a group', async () => {
  const { input, rooms, products, calls, chunk } = house();
  let joins = 0;
  input.setGroups({ roomOf: () => 7, join: () => (joins++, true), leave: () => undefined });
  input.syncZones([room(1, 'Woonkamer')]);
  const [lineIn, ...rest] = await input.borrowable();
  assert.deepEqual([lineIn, rest], [{ jid: LEADER, name: 'Core', source: { id: 'linein', name: 'Line-In', type: 'LINE-IN', category: undefined } }, []]);
  const { room: receiver } = rooms[0]!;
  await input.borrow(1, lineIn!);
  assert.deepEqual([receiver.listened, joins, input.leaderOf(1)], [[`linein ${LEADER}`], 0, lineIn]);
  receiver.emit('audio', chunk(2000));
  assert.deepEqual(calls, [['start', 1, 'beolink']]);
  // The product begins with what it was on: that is not what the room plays, and not for its keys.
  const product = products.at(-1)!;
  product.emit('news', { type: 'source', source: { id: `beoradio:${LEADER}`, name: 'B&O Radio' } });
  product.emit('news', { type: 'station', name: 'Radio 1' });
  input.control(1, 'pause');
  assert.deepEqual([calls.length, product.commands, input.leaderOf(1)], [1, [], lineIn]);
  product.emit('news', { type: 'source', source: { id: `linein:${LEADER}`, name: 'Line-In' } });
  input.control(1, 'pause');
  assert.deepEqual(product.commands, ['pause']);
  // From then on the room goes along with it.
  product.emit('news', { type: 'source', source: { id: `beoradio:${LEADER}`, name: 'B&O Radio' } });
  assert.equal(input.leaderOf(1)?.source.name, 'B&O Radio');
  input.shutdown();
});

test('BeoLink input: taken along by the speaker of another room, a room joins that room', async () => {
  const { input, rooms, products, calls, state, chunk } = house();
  const asked: string[] = [];
  let together = true;
  input.setGroups({
    roomOf: (jid) => (jid === LEADER ? 7 : null),
    join: (zoneId, targetId) => (asked.push(`join ${zoneId} ${targetId}`), together),
    leave: (zoneId) => void asked.push(`leave ${zoneId}`),
  });
  input.syncZones([room(1, 'Woonkamer')]);
  const { room: receiver } = rooms[0]!;
  receiver.emit('session', session);
  receiver.emit('audio', chunk(2000));
  assert.deepEqual([asked, products.length, calls], [['join 1 7'], 0, []], 'its music is that of the group');
  // The group listens through the room.
  state.leader = { jid: LEADER, source: { id: 'linein' } };
  receiver.emit('session', session);
  assert.deepEqual([asked.length, input.leaderOf(1)], [1, state.leader]);
  input.leave(1);
  assert.deepEqual([asked.at(-1), receiver.left], ['leave 1', 0]);
  // Rooms that cannot play together: it plays by itself.
  state.leader = null;
  together = false;
  receiver.emit('session', session);
  receiver.emit('audio', chunk(2000));
  assert.deepEqual(calls, [['start', 1, 'beolink']]);
  input.shutdown();
});

test('BeoLink input: the product pauses, and the room with it; it goes on when audio comes again', async () => {
  const { input, rooms, calls, sources, chunk } = house();
  input.syncZones([room(1, 'Woonkamer')]);
  const { room: receiver } = rooms[0]!;
  receiver.emit('session', session);
  receiver.emit('audio', chunk(2000));
  await wait(2800);
  assert.deepEqual(calls, [['start', 1, 'beolink'], ['pause', 1]]);
  assert.ok(input.leaderOf(1), 'still in the group');
  receiver.emit('audio', chunk(2000));
  assert.equal(sources.length, 2);
  assert.deepEqual(calls.at(-1), ['start', 1, 'beolink']);
  input.shutdown();
});

test('BeoLink input: a product that says it pauses has the room pause at once', () => {
  const { input, rooms, products, calls, sources, chunk } = house();
  input.syncZones([room(1, 'Woonkamer')]);
  const { room: receiver } = rooms[0]!;
  receiver.emit('session', session);
  receiver.emit('audio', chunk(2000));
  products[0]!.emit('news', { type: 'source', source: { id: `beoradio:${LEADER}`, name: 'B&O Radio' } });
  products[0]!.emit('news', { type: 'station', name: 'Radio 4', text: 'Bach' });
  const shown = calls.splice(1).at(-1);
  receiver.emit('paused', true);
  receiver.emit('paused', false);
  assert.deepEqual(calls, [['start', 1, 'beolink'], ['pause', 1]]);
  assert.equal((sources[0]!.stream as unknown as Writable).writableEnded, true);
  receiver.emit('audio', chunk(2000));
  // The product does not tell again what plays.
  assert.deepEqual(calls.slice(-2), [['start', 1, 'beolink'], shown]);
  assert.equal((shown![2] as { title: string }).title, 'Radio 4');
  receiver.emit('end', undefined);
});

test('BeoLink input: the room shows what the product plays, its buttons go there, and leaving is its own', async () => {
  const { input, rooms, products, calls, chunk } = house();
  input.syncZones([room(1, 'Woonkamer')]);
  const { room: receiver } = rooms[0]!;
  input.control(1, 'next');
  input.leave(1);
  assert.equal(receiver.left, 0);
  receiver.emit('session', session);
  const [product] = products;
  assert.deepEqual([product!.address, product!.running], ['192.0.2.7', true]);
  product!.emit('news', { type: 'source', source: { id: 'beoradio:x', name: 'B&O Radio', type: 'BEO RADIO', category: 'RADIO' } });
  assert.deepEqual(input.leaderOf(1), { jid: LEADER, source: { id: 'beoradio', name: 'B&O Radio', type: 'BEO RADIO', category: 'RADIO' } });
  product!.emit('news', { type: 'track', title: 'So What', artist: 'Miles Davis', duration: 562 });
  product!.emit('news', { type: 'progress', position: 12, duration: 562 });
  assert.deepEqual(calls.slice(-2), [['metadata', 1, { title: 'So What', artist: 'Miles Davis', album: '', coverurl: '', duration: 562 }], ['timing', 1, 12, 562]]);
  input.control(1, 'next');
  assert.deepEqual(product!.commands, ['next']);
  input.setVolume(1, 35, true);
  assert.deepEqual(receiver.volume, { level: 35, muted: true });
  input.leave(1);
  input.leave(1);
  assert.equal(receiver.left, 1);
  const { length } = calls;
  receiver.emit('audio', chunk(2000));
  assert.equal(calls.length, length, 'what still comes is not played');

  receiver.emit('session', { ...session, address: '192.0.2.8' });
  assert.deepEqual(products.map(({ running }) => running), [false, true]);
  input.syncZones([]);
  assert.equal(products[1]!.running, false);
  assert.deepEqual(calls.at(-1), ['stop', 1]);
});

test('BeoLink input: only the source manager has speakers on USB, and only complete ones', async () => {
  const { input } = house();
  const speakers = { type: 'Beolab 50', serial: '90000060' };
  const manager = (rest: object) => room(1, 'Woonkamer', { inputs: { beolink: { enabled: true, sourceManager: true, ...rest } } });
  const other = room(2, 'Keuken', { inputs: { beolink: { enabled: true, speakers } } });
  input.syncZones([manager({ speakers }), other]);
  await settle();
  assert.deepEqual([input.speakersOf(1), input.speakersOf(2)], [speakers, null]);
  input.syncZones([manager({ speakers: { type: 'Beolab 50' } }), other]);
  assert.equal(input.speakersOf(1), null);
});
