import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Choice, Source } from '@sonn-audio/node-beolink';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { BeolinkSharedSources } from '../src/adapters/inputs/beolink/beolinkSharedSources';
import { BeolinkNetwork, type BeolinkLink, type BeolinkRoom } from '../src/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkOutput } from '../src/adapters/outputs/beolink/beolinkOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';

const JID = '2797.1293039.12345678@products.bang-olufsen.com';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a product that chose something gets. */
class FakePlayback extends EventEmitter {
  written = 0;
  readonly told: unknown[] = [];
  readonly did: string[] = [];
  async invite(): Promise<void> {
    this.did.push('invite');
  }
  async dismiss(): Promise<void> {
    this.did.push('dismiss');
  }
  write(): void {
    this.written++;
  }
  nowPlaying(track: unknown): void {
    this.told.push(track);
  }
  setPaused(paused: boolean): void {
    if (this.did.at(-1) !== `paused ${paused}`) this.did.push(`paused ${paused}`);
  }
  async stop(): Promise<void> {
    this.did.push('stop');
  }
}

function house() {
  const events: string[] = [];
  const config = {
    system: { audioserver: { ip: '127.0.0.1', macId: 'aa' } },
    beolink: { sources: true } as { sources?: boolean },
    inputs: { lineIn: { inputs: [{ id: 'cd', name: 'CD' }, { name: 'Deck' }, { id: 'core', name: 'Core', source: { type: 'beolink', jid: JID, source: 'linein' } }] as object[] } },
    zones: [{ id: 9, name: 'Shape', output: { id: 'beolink', jid: JID } }],
  };
  const configPort = { getConfig: () => config, getSystemConfig: () => config.system } as unknown as ConfigPort;
  const rooms: Array<EventEmitter & { sources: Source[] }> = [];
  const link: BeolinkLink = {
    start: async () => undefined,
    stop: async () => void events.push('closed'),
    addRoom: ({ name }, options) => {
      const room = Object.assign(new EventEmitter(), {
        jid: name,
        sources: options?.sources ?? [],
        volume: { level: 0, muted: false },
        register: async () => {
          events.push(`register ${name}: ${room.sources.map((source) => source.name).join(', ')}`);
          return true;
        },
        unregister: async () => void events.push(`unregister ${name}`),
        leave: async () => undefined,
        setSources: (sources: Source[]) => void (room.sources = sources),
        play: async () => assert.fail('no place is asked for'),
      });
      rooms.push(room);
      return room as unknown as BeolinkRoom;
    },
    removeRoom: async () => undefined,
    products: () => [],
    addressOf: () => '127.0.0.1',
    clock: { state: {} },
  };
  const network = new BeolinkNetwork(configPort, () => link, { findMs: 200, leaveMs: 20 });
  const shared = new BeolinkSharedSources(configPort, network);
  const world = { station: null as string | null, stations: ['one', 'two', 'three'] };
  shared.configure({
    stations: async () => world.stations.map((name) => ({ name, action: { kind: 'radio' as const, audiopath: `radio:${name}` } })),
    playsNow: () => (world.station ? { audiopath: world.station, isRadio: false } : null),
    clear: (zoneId) => void events.push(`clear ${zoneId}`),
    stop: (zoneId) => void events.push(`stop ${zoneId}`),
    choose: async (zoneId, action) => {
      if (action.kind === 'radio') world.station = action.audiopath;
      events.push(`play ${zoneId} ${action.kind === 'lineIn' ? action.inputId : 'audiopath' in action ? action.audiopath : ''}`);
    },
  });
  const choose = (id: string, jid = JID): FakePlayback => {
    const playback = new FakePlayback();
    const source = rooms[0]!.sources.find((one) => one.id === id)!;
    const choice: Choice = { jid, source, playing: [], play: () => (events.push('answer'), playback as never), refuse: () => void events.push('refuse') };
    rooms[0]!.emit('choose', choice);
    return playback;
  };
  return { events, config, network, shared, world, choose, rooms };
}

test('BeoLink sources: the line-ins and the radio are shared when switched on, and follow the settings', async () => {
  const { events, config, shared } = house();
  config.beolink = {};
  shared.start();
  await wait(5);
  assert.deepEqual(events, [], 'nothing without the setting');
  config.beolink = { sources: true };
  shared.sync();
  shared.sync();
  await wait(5);
  assert.deepEqual(events.splice(0), ['register Sonn Sources: CD, Deck, Core, Sonn Radio']);
  config.inputs.lineIn.inputs.shift();
  shared.sync();
  await wait(5);
  assert.deepEqual(events.splice(0), ['register Sonn Sources: Deck, Core, Sonn Radio']);
  config.beolink = { sources: false };
  shared.sync();
  await wait(5);
  assert.deepEqual(events, ['unregister Sonn Sources', 'closed']);
});

test('BeoLink sources: a choice plays in the room of the product, and a product without a room is refused', async () => {
  const { events, shared, choose, rooms } = house();
  shared.start();
  await wait(5);
  events.length = 0;
  choose('cd');
  await wait(5);
  assert.deepEqual(events.splice(0), ['answer', 'clear 9', 'play 9 cd']);
  choose(rooms[0]!.sources[1]!.id);
  await wait(5);
  assert.deepEqual(events.splice(0), ['answer', 'clear 9', 'play 9 AA#1000002']);
  // Its own source: it goes there by itself, and does not wait for us.
  choose('core');
  await wait(5);
  assert.deepEqual(events.splice(0), ['refuse', 'play 9 core']);
  choose('cd', '3051.1293042.11111111@products.bang-olufsen.com');
  await wait(5);
  assert.deepEqual(events, ['refuse']);
});

test('BeoLink sources: the radio goes on with the last station, and the keys go through them', async () => {
  const { events, network, shared, world, choose } = house();
  shared.start();
  await wait(5);
  events.length = 0;
  const press = async (command: 'next' | 'previous'): Promise<boolean> => {
    const taken = network.pressed(9, command);
    await wait(5);
    return taken;
  };
  choose('stations');
  await wait(5);
  assert.equal(await press('previous'), true);
  assert.equal(await press('next'), true);
  assert.equal(await press('next'), true);
  assert.deepEqual(events.splice(0), ['answer', 'clear 9', 'play 9 radio:one', 'play 9 radio:three', 'play 9 radio:one', 'play 9 radio:two']);
  world.station = null;
  assert.equal(await press('next'), false, 'no station: the key is for the room');
  choose('stations');
  await wait(5);
  assert.equal(events.at(-1), 'play 9 radio:two');
  world.stations = [];
  world.station = null;
  const playback = choose('stations');
  await wait(5);
  assert.deepEqual(playback.did, ['stop'], 'without stations the product is let go');
});

test('BeoLink sources: a product that goes before its room plays ends the choice', async () => {
  const { events, network, shared, choose } = house();
  shared.start();
  await wait(5);
  const playback = choose('cd');
  await wait(5);
  assert.equal(network.hasChosen(JID), true);
  playback.emit('leave', JID);
  assert.deepEqual([network.hasChosen(JID), events.at(-1), playback.did], [false, 'stop 9', ['stop']]);
});

test('BeoLink sources: the room plays to what the product chose, takes its keys, and shows a station there', async () => {
  const { network } = house();
  const commands: string[] = [];
  const room = { volume: 20, mode: 'play' };
  const timers: NodeJS.Timeout[] = [];
  const ports = makeOutputPortsFake({} as ConfigPort);
  Object.assign(ports, {
    beolink: network,
    config: { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }) },
    engine: {
      ...ports.engine,
      createStream: () => {
        const stream = new PassThrough({ highWaterMark: 1 << 22 });
        timers.push(setInterval(() => stream.write(Buffer.alloc(8820, 1)), 20));
        return stream;
      },
    },
    audioManager: {
      ...ports.audioManager,
      keyOfRoom: () => 9,
      getSession: () => ({ stream: { id: 'a' }, elapsed: 3, duration: 0, metadata: { title: 'Bach', artist: '', album: '', station: 'Radio 4', isRadio: true } }),
    },
    zoneManager: { ...ports.zoneManager, getZoneState: () => room, handleCommand: (_zone: number, command: string) => void commands.push(command) },
  });
  const zone = new BeolinkOutput(9, { jid: JID }, ports, 200, 1000);
  const playback = new FakePlayback();
  network.keepChosen(JID, { playback: playback as never, radio: true }, () => commands.push('gone'));
  await zone.play({ zoneId: 9, stream: { id: 'a' }, playbackSource: { kind: 'url', url: 'http://localhost/a' } } as never);
  await wait(60);
  assert.ok(playback.written > 0);
  assert.deepEqual(playback.told[0], { station: 'Radio 4', live: 'Bach' });
  playback.emit('command', 'next', JID);
  await zone.pause(null);
  assert.equal(playback.did.at(-1), 'paused true');
  await zone.resume(null);
  assert.equal(playback.did.at(-1), 'paused false');
  // Radio is stopped at a pause, and the room says so right after. Its product stays for the key that has it go on.
  void zone.stop(null);
  void zone.stop(null);
  room.mode = 'pause';
  await wait(20);
  assert.equal(playback.did.at(-1), 'paused true');
  await zone.play({ zoneId: 9, stream: { id: 'b' }, playbackSource: { kind: 'url', url: 'http://localhost/b' } } as never);
  assert.equal(playback.did.at(-1), 'paused false');
  assert.deepEqual(commands, ['next']);
  playback.emit('leave', JID);
  assert.deepEqual(commands, ['next', 'stop'], 'the product went, so its room stops');
  await zone.dispose();
  timers.forEach(clearInterval);
});
