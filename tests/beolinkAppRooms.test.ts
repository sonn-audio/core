import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from './testHarness';
import type { AppLeader, ConnectCoreOptions, AppSource } from '@sonn-audio/node-beolink';
import { BeolinkAppRooms, type BeolinkAppProduct } from '../src/adapters/inputs/beolink/beolinkAppRooms';
import type { BeoremoteCandidate } from '../src/application/beoremote/beoremoteMenu';
import type { ApiEvent, ApiZoneState } from '../src/domain/zones/apiTypes';

type Playing = { source: string | null; state: string; track?: { title: string; duration?: number; disc?: number; number?: number } | null; position?: number; leader?: AppLeader | null };

class FakeProduct extends EventEmitter {
  running = false;
  sources: AppSource[] = [];
  borrowed: AppLeader[] = [];
  playing: Playing | null = null;
  volume: [number, boolean | undefined] | null = null;
  offered: { available: string[]; playing: string[] } | null = null;
  readonly jid: string;
  constructor(readonly options: ConnectCoreOptions, readonly sourceManager = false) {
    super();
    this.jid = `room ${options.serial}`;
  }
  async start() {
    this.running = true;
  }
  async stop() {
    this.running = false;
  }
  setSources(sources: AppSource[]) {
    this.sources = sources;
  }
  setBorrowed(borrowed: AppLeader[]) {
    this.borrowed = borrowed;
  }
  setListeners(listeners: { available: string[]; playing: string[] }) {
    this.offered = listeners;
  }
  setPlaying(playing: Playing) {
    this.playing = playing;
  }
  queueChanges = 0;
  queueChanged() {
    this.queueChanges += 1;
  }
  setVolume(level: number, muted?: boolean) {
    this.volume = [level, muted];
  }
}

const zone = (id: number, name: string, rest: Partial<ApiZoneState> = {}): ApiZoneState =>
  ({ id, name, state: 'stopped', position: 0, duration: 0, volume: 20, muted: false, track: null, source: null, ...rest }) as unknown as ApiZoneState;

const turntable: BeoremoteCandidate = { name: 'Platenspeler', id: 'linein-tt', action: { kind: 'lineIn', inputId: 'tt' } };
const station: BeoremoteCandidate = { name: 'Radio 1', id: 'favorite-3', action: { kind: 'favorite', favoriteId: 3, audiopath: 'tunein:s1' } };

const lineIn: AppLeader = { jid: 'core', name: 'Beosound Core', source: { id: 'linein', name: 'Line-In', type: 'LINE IN' } };

function house(on = true) {
  const receivers = {
    on,
    leader: null as AppLeader | null,
    manager: null as number | null,
    serialOf: (id: number): string | null => (receivers.on && id < 1000 ? String(90000000 + id + (receivers.manager === id ? 500 : 0)) : null),
    isSourceManager: (id: number) => receivers.manager === id,
    speakers: null as { type: string; serial: string } | null,
    speakersOf: (id: number) => (receivers.manager === id ? receivers.speakers : null),
    leaderOf: (): AppLeader | null => receivers.leader,
    leave: (id: number) => void asked.push([id, 'leave']),
    borrowable: async (): Promise<AppLeader[]> => [lineIn],
    borrow: async (id: number, leader: AppLeader) => void asked.push([id, 'borrow', leader]),
    setVolume: (id: number, level: number, muted: boolean) => void volumes.push([id, level, muted]),
  };
  const volumes: unknown[] = [];
  const products: FakeProduct[] = [];
  const asked: unknown[] = [];
  const state = { zones: [zone(9, 'Woonkamer'), zone(10, 'Keuken')], choices: [turntable, station], stopped: 0, deck: { disc: null, track: null } as { disc: number | null; track: number | null } };
  let tell: ((event: ApiEvent) => void) | null = null;
  const rooms = new BeolinkAppRooms(
    {
      receivers,
      configPort: { getSystemConfig: () => ({ audioserver: { ip: '192.0.2.1', uuid: 'u', macId: 'm' } }) } as never,
      eventHub: { subscribe: (fn: (event: ApiEvent) => void) => ((tell = fn), () => void (tell = null)) } as never,
      getZones: () => state.zones,
      speakerOf: (id) => (id === 20 ? 'shape' : null),
      groups: {
        canJoin: (id) => id !== 21,
        join: (id, target) => void asked.push([id, 'join', target]),
        leave: (id) => void asked.push([id, 'leave group']),
      },
      choices: async () => state.choices,
      choose: async (id, action) => void asked.push([id, action]),
      discs: { has: (inputId) => inputId === 'cd', play: (inputId, disc) => void asked.push(['disc', inputId, disc]), now: () => state.deck },
      speakersLinked: (id, speakers) => void asked.push([id, 'speakers', speakers]),
      handleCommand: (id, command, payload) => void asked.push([id, command, payload]),
      powerOff: (id) => void asked.push([id, 'off']),
      queue: {
        read: (zoneId, start, limit) => {
          const items = ['a', 'b', 'c'].map((id) => ({ id, title: `Nummer ${id}`, artist: 'Miles Davis', album: '', duration: 60, coverUrl: '', source: `library:${id}` }));
          return { zoneId, items: items.slice(start, start + limit), start, total: items.length, currentIndex: 1 };
        },
        change: (id, change) => void asked.push([id, change]),
        audiopathOf: (url) => (url.startsWith('http://192.0.2.1/') ? `library:${url.slice(17)}` : null),
        insert: async (id, audiopath, index, play) => {
          // The first one takes the longest to find.
          await new Promise((resolve) => setTimeout(resolve, play ? 20 : 0));
          asked.push([id, 'insert', audiopath, index, play]);
        },
      },
    },
    {
      publisher: () => ({ start: async () => undefined, stop: async () => void state.stopped++, publish: () => undefined, unpublish: () => undefined }),
      product: (options, sourceManager) => {
        const product = new FakeProduct(options, sourceManager);
        products.push(product);
        return product as unknown as BeolinkAppProduct;
      },
    },
  );
  return { rooms, receivers, volumes, products, asked, state, tell: (event: unknown) => tell?.(event as ApiEvent), listens: () => tell !== null };
}

test('B&O app: every room that takes BeoLink in is a product under its number there, on a port of its own', async () => {
  const one = house();
  await one.rooms.sync();
  await one.rooms.sync();
  const [a, b] = one.products;
  assert.equal(one.products.length, 2);
  assert.deepEqual([a!.options.name, b!.options.name], ['Woonkamer', 'Keuken']);
  assert.deepEqual([a!.options.serial, b!.options.serial], ['90000009', '90000010']);
  assert.notEqual(a!.options.port, b!.options.port);
  assert.deepEqual(a!.sources, [{ id: 'linein-tt', name: 'Platenspeler' }, { id: 'favorite-3', name: 'Radio 1' }]);
  await one.rooms.stop();
  assert.ok(!a!.running && !b!.running && !one.listens());
  assert.equal(one.state.stopped, 1);

  const again = house();
  await again.rooms.sync();
  assert.equal(again.products[0]!.options.serial, a!.options.serial);
  assert.equal(again.products[0]!.options.port, a!.options.port);
  await again.rooms.stop();
});

test('B&O app: a room can choose the sources of the products, as a product that is linked to them', async () => {
  const { rooms, products, asked } = house();
  await rooms.sync();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(products.map(({ borrowed }) => borrowed), [[lineIn], [lineIn]]);
  products[1]!.emit('borrow', lineIn);
  assert.deepEqual(asked, [[10, 'borrow', lineIn]]);
  await rooms.stop();
});

test('B&O app: nothing is shown until a room is switched on, and it goes when it is switched off', async () => {
  const { rooms, receivers, products, listens } = house(false);
  await rooms.sync();
  assert.equal(products.length, 0);
  receivers.on = true;
  await rooms.sync();
  assert.deepEqual(products.map(({ running }) => running), [true, true]);
  receivers.on = false;
  await rooms.sync();
  assert.ok(products.every(({ running }) => !running) && !listens());
});

test('B&O app: the room that is the source manager is another product, and a disc chosen there plays', async () => {
  const { rooms, receivers, products, state, asked, tell } = house();
  state.choices = [{ name: 'BeoSound 9000', id: 'linein-cd', action: { kind: 'lineIn', inputId: 'cd' } }, turntable];
  await rooms.sync();
  receivers.manager = 9;
  await rooms.sync();
  assert.deepEqual(products.map(({ options, sourceManager, running }) => [options.serial, sourceManager, running]), [['90000009', false, false], ['90000010', false, true], ['90000509', true, true]]);
  const core = products[2]!;
  assert.deepEqual(core.sources, [{ id: 'linein-cd', name: 'BeoSound 9000', discs: true }, { id: 'linein-tt', name: 'Platenspeler' }]);

  core.emit('disc', 'linein-cd', 5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked.splice(0), [[9, { kind: 'lineIn', inputId: 'cd' }], ['disc', 'cd', 5]], 'the changer is on before it gets its disc');
  tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', source: { kind: 'linein', id: 'cd', name: 'BeoSound 9000' } } as never) });
  assert.deepEqual([core.playing!.source, core.playing!.track], ['linein-cd', { title: 'BeoSound 9000', disc: 5 }]);

  core.emit('disc', 'linein-cd', 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, [['disc', 'cd', 2]], 'it plays already, so only the disc changes');
  assert.equal(core.playing!.track!.disc, 2);
  state.deck = { disc: 4, track: 7 };
  tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', source: { kind: 'linein', id: 'cd', name: 'BeoSound 9000' } } as never) });
  assert.deepEqual([core.playing!.track!.disc, core.playing!.track!.number], [4, 7], 'a changer that tells what plays is believed');
  core.emit('disc', 'linein-tt', 3);
  assert.equal(asked.length, 1, 'a turntable has none');
  await rooms.stop();
});

test('B&O app: a choice, a button and the volume reach the room', async () => {
  const { rooms, products, asked } = house();
  await rooms.sync();
  const [living] = products;
  living!.emit('source', 'favorite-3');
  living!.emit('source', 'favorite-99');
  living!.emit('command', 'next');
  living!.emit('level', 35);
  living!.emit('muted', true);
  living!.emit('off');
  assert.deepEqual(asked, [[9, station.action], [9, 'next', undefined], [9, 'volume', '35'], [9, 'mute', '1'], [9, 'off']]);
  await rooms.stop();
});

test('B&O app: it shows what the room plays, from which choice, also under another name', async () => {
  const { rooms, products, volumes, tell } = house();
  await rooms.sync();
  const [living] = products;
  const track = { title: 'So What', artist: 'Miles Davis', album: '', coverUrl: '' };
  tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', duration: 562, volume: 33, track: track as never, source: { id: 'library:1' } as never }) });
  assert.deepEqual(living!.playing, { source: null, state: 'play', kind: 'music', track: { title: 'So What', artist: 'Miles Davis', duration: 562 }, position: 0, leader: null });
  assert.deepEqual(living!.volume, [33, false]);
  assert.deepEqual(volumes.at(-1), [9, 33, false]);
  tell({ type: 'zone.progress', id: 9, position: 12 });
  assert.equal(living!.playing!.position, 12);

  living!.emit('source', 'favorite-3');
  const playing = (id: string, kind = 'track') => tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', track: track as never, source: { id, kind } as never }) });
  playing('library:1');
  assert.equal(living!.playing!.source, null, 'what still plays is not the choice yet');
  playing('http://stream/1');
  assert.equal(living!.playing!.source, 'favorite-3');
  playing('library:2');
  assert.equal(living!.playing!.source, null);
  playing('tt', 'linein');
  assert.deepEqual([living!.playing!.source, living!.playing!.kind], ['linein-tt', 'linein']);
  tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', track: track as never, source: { id: 'tunein:s1', kind: 'radio', name: 'Radio 1' } as never }) });
  assert.deepEqual([living!.playing!.source, living!.playing!.kind, (living!.playing!.track as { station?: string }).station], ['favorite-3', 'radio', 'Radio 1']);
  await rooms.stop();
});

test('B&O app: it shows the queue of the room, only while the room plays from it', async () => {
  const { rooms, products, asked, tell } = house();
  await rooms.sync();
  const [living, kitchen] = products;
  const queue = living!.options.queue!;
  const plays = (kind: string, rest: Partial<ApiZoneState> = {}) =>
    tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', shuffle: false, repeat: 'off', source: { id: 'x', kind } as never, group: { members: [9, 30] } as never, ...rest }) });
  assert.equal(queue(0, 1), null, 'nothing plays');
  plays('track');
  assert.deepEqual(queue(1, 1), {
    items: [{ id: 'b', title: 'Nummer b', artist: 'Miles Davis', album: '', image: '', duration: 60 }],
    total: 3,
    current: 1,
    shuffle: false,
    repeat: 'off',
  });
  const before = living!.queueChanges;
  tell({ type: 'queue.changed', id: 9, size: 3 });
  tell({ type: 'queue.changed', id: 30, size: 3 });
  assert.deepEqual([living!.queueChanges - before, kitchen!.queueChanges], [2, 0], 'its own, and that of a room it is grouped with');

  living!.emit('command', 'shuffle');
  living!.emit('command', 'repeat');
  plays('track', { shuffle: true, repeat: 'all' });
  assert.equal(living!.queueChanges - before, 3);
  living!.emit('command', 'shuffle');
  living!.emit('command', 'repeat');
  living!.emit('queue', { action: 'play', id: 'c' });
  assert.deepEqual(asked, [[9, 'shuffle', 'on'], [9, 'repeat', 'all'], [9, 'shuffle', 'off'], [9, 'repeat', 'off'], [9, { action: 'play', id: 'c' }]]);
  plays('airplay');
  assert.equal(queue(0, 1), null);
  await rooms.stop();
});

test('B&O app: rooms and favorites that change are followed, a browser tab is not a room', async () => {
  const { rooms, products, state, tell } = house();
  await rooms.sync();
  state.choices = [station];
  tell({ type: 'favorites.changed', id: 9, count: 1 });
  await rooms.sync();
  assert.deepEqual(products[0]!.sources.map(({ name }) => name), ['Radio 1']);
  tell({ type: 'zone.changed', zone: zone(5000, 'Tabblad') });
  state.zones = [zone(9, 'Zitkamer')];
  tell({ type: 'zone.changed', zone: state.zones[0] });
  await rooms.sync();
  assert.deepEqual(products.map(({ options, running }) => [options.name, running]), [['Woonkamer', false], ['Keuken', false], ['Zitkamer', true]]);
  assert.equal(products[2]!.options.serial, products[0]!.options.serial);
  await rooms.stop();
});

test('B&O app: a room that plays along shows with whom, and off takes it out', async () => {
  const { rooms, receivers, products, asked } = house();
  await rooms.sync();
  receivers.leader = { jid: '3051.1293042.90000099@products.bang-olufsen.com', source: { id: 'beoradio', name: 'B&O Radio' } };
  await rooms.sync();
  assert.deepEqual(products[0]!.playing!.leader, receivers.leader);
  products[0]!.emit('off');
  assert.deepEqual(asked, [[9, 'leave']]);
  await rooms.stop();
});

test('B&O app: multiroom offers the rooms it can know, and a choice there groups them', async () => {
  const { rooms, products, state, receivers, asked, tell } = house();
  receivers.serialOf = (id) => (id < 20 ? String(90000000 + id) : null);
  state.zones = [zone(9, 'Woonkamer'), zone(10, 'Keuken'), zone(20, 'Zolder'), zone(22, 'Schuur')];
  await rooms.sync();
  assert.deepEqual(products[0]!.offered, { available: ['room 90000010', 'shape'], playing: [] });
  products[0]!.emit('join', 'shape');
  products[0]!.emit('leave', 'room 90000010');
  products[0]!.emit('join', 'a stranger');
  assert.deepEqual(asked, [[20, 'join', 9], [10, 'leave group']]);
  const group = { members: [9, 20] } as never;
  state.zones = state.zones.map((one) => ([9, 20].includes(one.id) ? { ...one, group } : one));
  tell({ type: 'group.changed', group });
  assert.deepEqual(products.map(({ offered }) => offered!.playing), [['shape'], []]);
  await rooms.stop();
});

test('B&O app rooms: speakers on USB are told, and the room is shown anew when they change', async () => {
  const { rooms, receivers, products, asked } = house();
  receivers.manager = 9;
  receivers.speakers = { type: 'Beolab 50', serial: '90000060' };
  await rooms.sync();
  assert.deepEqual(products.map(({ options }) => options.speakers), [receivers.speakers, undefined]);
  const linked = { ...receivers.speakers, linked: true };
  products[0]!.emit('speakers', linked);
  assert.deepEqual(asked, [[9, 'speakers', linked]]);
  receivers.speakers = linked;
  await rooms.sync();
  assert.equal(products.length, 2);
  receivers.speakers = null;
  await rooms.sync();
  assert.equal(products.length, 3);
  assert.deepEqual([products[2]!.options.name, products[2]!.options.speakers], ['Woonkamer', undefined]);
  await rooms.stop();
});

test('B&O app: tracks of our media server chosen in the app play as what they are, in the order they were sent', async () => {
  const { rooms, products, asked, tell } = house();
  await rooms.sync();
  const product = products[0]!;
  assert.deepEqual([product.options.plays?.('http://192.0.2.1/1'), product.options.plays?.('http://192.0.2.7/1')], [true, false]);
  const add = (n: number, index: number, play = false) => product.emit('queue', { action: 'add', url: `http://192.0.2.1/${n}`, title: `Track ${n}`, artist: 'Miles Davis', index, play });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

  add(1, 0, true);
  add(2, 1);
  await settled();
  assert.deepEqual(asked.splice(0), [[9, { kind: 'content', audiopath: 'library:1', title: 'Track 1', artist: 'Miles Davis' }], [9, 'insert', 'library:2', null, false]], 'nothing played, so there was no queue to keep');

  tell({ type: 'zone.changed', zone: zone(9, 'Woonkamer', { state: 'playing', source: { kind: 'track', id: 'library:1' } } as never) });
  add(3, 2, true);
  add(4, 3);
  await settled();
  assert.deepEqual(asked.splice(0), [[9, 'insert', 'library:3', 2, true], [9, 'insert', 'library:4', 3, false]]);

  product.emit('seek', 61.5);
  assert.deepEqual(asked, [[9, 'position', '62']]);
  await rooms.stop();
});
