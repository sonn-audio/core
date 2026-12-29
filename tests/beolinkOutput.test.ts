import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { makeOutputDiscoveryFake } from './fakes/outputDiscovery';
import { BeolinkNetwork, type BeolinkLink, type BeolinkRoom } from '../src/adapters/outputs/beolink/beolinkNetwork';
import type { ListeningRoom } from '../src/adapters/outputs/beolink/beolinkListener';
import { BeolinkOutput } from '../src/adapters/outputs/beolink/beolinkOutput';
import { BeolinkQueueRoute } from '../src/adapters/outputs/beolink/beolinkQueueRoute';
import { BeolinkPacer } from '../src/adapters/outputs/beolink/beolinkPacer';
import { toBeolinkDevice } from '../src/adapters/outputs/beolink/beolinkDiscovery';
import { buildTransportsRoutes, type TransportsHandlerDeps } from '../src/adapters/http/adminApi/transports/transportsHandlers';
import { isSonnRoomJid, readBeolinkOutputSettings, roomSerial } from '../src/domain/outputs/beolinkOutputConfig';
import type { ConfigPort } from '../src/ports/ConfigPort';

const JID = '2797.1293039.12345678@products.bang-olufsen.com';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('beolink: a room keeps its made-up serial, and no two rooms share one', () => {
  const serial = roomSerial('server', 3);
  assert.match(serial, /^9000\d{4}$/);
  assert.equal(roomSerial('server', 3), serial);
  assert.notEqual(roomSerial('server', 3, new Set([serial])), serial);
  assert.equal(isSonnRoomJid(`1790.1179011.${serial}@products.bang-olufsen.com`), true);
  assert.equal(isSonnRoomJid(JID), false);
  assert.equal(readBeolinkOutputSettings({ jid: 'BeoSound' }), null);
  assert.deepEqual(readBeolinkOutputSettings({ jid: ` ${JID} `, host: '' }), { jid: JID });
});

test('beolink: the search offers products, not our own rooms and not Mozart', () => {
  const service = { addresses: ['fe80::1', '192.0.2.5'], txt: { jid: JID, name: 'Shape' } as Record<string, unknown> };
  assert.deepEqual(toBeolinkDevice(service), { id: JID, jid: JID, name: 'Shape', host: '192.0.2.5' });
  assert.equal(toBeolinkDevice({ ...service, txt: { jid: '1790.1179011.90001234@products.bang-olufsen.com' } }), null);
  assert.equal(toBeolinkDevice({ ...service, txt: { jid: JID, renderDelayMs: '12' } }), null);
  assert.equal(toBeolinkDevice({ txt: { jid: JID } }), null);
});

test('beolink: audio goes out a fixed time ahead, silence fills a gap, a pause goes on where it was heard', () => {
  let now = 0n;
  const pieces: number[] = [];
  const source = { take: (size: number) => (pieces.length ? Buffer.alloc(size, pieces.shift()!) : null) };
  const pacer = new BeolinkPacer(source, 100, () => now);
  const out: Array<[number, number]> = [];
  const write = (pcm: Buffer, at: bigint): void => void out.push([pcm[0]!, Number(at / 1_000_000n)]);
  const at = (ms: number): void => {
    now = BigInt(ms) * 1_000_000n;
    pacer.pump(write);
  };
  pacer.start(write);
  pieces.push(1, 2, 3, 4);
  at(20);
  assert.deepEqual(out, [[1, 100], [2, 110]]);
  at(40);
  assert.deepEqual(out.slice(2), [[3, 120], [4, 130]]);
  // Nothing to send: it waits until half the lead is gone, then goes back to all of it.
  at(90);
  assert.equal(out.length, 4);
  at(100);
  assert.deepEqual(out.slice(4).map(([value]) => value), [0, 0, 0, 0, 0, 0]);
  assert.equal(out.at(-1)![1], 190);
  // At 115 pieces 1 and 2 have sounded; 3 and 4 were on their way.
  now = 115_000_000n;
  pacer.stop();
  out.length = 0;
  pacer.start(write);
  at(135);
  pacer.stop();
  assert.deepEqual(out, [[3, 215], [4, 225]]);
  // Held it gives silence, and goes on with what comes next.
  pacer.clear();
  pacer.start(write);
  pieces.push(7, 8);
  pacer.hold();
  out.length = 0;
  at(155);
  assert.ok(out.length > 0 && out.every(([value]) => value === 0));
  assert.equal(pacer.sounding, false);
  pacer.go();
  out.length = 0;
  at(175);
  assert.deepEqual(out.map(([value]) => value), [7, 8]);
  pacer.stop();
});

/** Nobody listens along here; see `speakerSourceSharing.test`. */
const listening = {} as ListeningRoom;

/** A BeoLink network with one product on it, and what happened to it. */
function house(checkMs?: number) {
  const events: string[] = [];
  const playbacks: Array<{ written: number; heard: number; told: unknown[]; place?: string; leave(jid?: string): void }> = [];
  let places = 0;
  const control = { invite: async (): Promise<void> => undefined };
  const link: BeolinkLink & { address?: string } = {
    start: async () => void events.push('start'),
    stop: async () => void events.push('stop'),
    addRoom: ({ name }, options): BeolinkRoom => {
     const place = `${name}${options?.source ? '' : ' without a source'} ${++places}`;
     return {
      ...listening,
      jid: place,
      volume: { level: 0, muted: false },
      leave: async () => void events.push(`leave ${place}`),
      session: null,
      register: async () => {
        events.push(`register ${place}`);
        return false;
      },
      unregister: async () => void events.push(`unregister ${place}`),
      setSources: () => undefined,
      play: async () => {
        const state = { written: 0, heard: 0, told: [] as unknown[], place: undefined as string | undefined, leave: (_jid?: string): void => undefined };
        playbacks.push(state);
        return {
          on: (event: string, listener: (jid: string) => void) => {
            if (event === 'leave') state.leave = (jid = JID) => listener(jid);
          },
          invite: async (jid: string) => {
            await control.invite();
            events.push(jid === JID ? `invite` : `invite ${jid}`);
          },
          dismiss: async (jid: string) => void events.push(jid === JID ? 'let go' : `let go ${jid}`),
          write: (pcm: Buffer) => {
            state.written++;
            if (pcm[0]) state.heard++;
          },
          nowPlaying: (track: unknown, position: number, places: Map<string, string>) => {
            state.told.push([track, position]);
            state.place = places.get(JID);
          },
          setPaused: () => undefined,
          stop: async () => void events.push('dismiss'),
        } as never;
      },
     };
    },
    removeRoom: async (room) => void events.push(`remove ${room.jid}`),
    products: () => [],
    addressOf: () => link.address ?? '127.0.0.1',
    clock: { state: {} },
  };
  const config = { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1', macId: 'aa' } }) } as unknown as ConfigPort;
  const network = new BeolinkNetwork(config, () => link, { findMs: 200, leaveMs: 20, checkMs });
  return { events, playbacks, control, network, link };
}

function output(network: BeolinkNetwork, zoneId = 5, jid = JID, holdMs = 0, host?: string) {
  const commands: string[] = [];
  const errors: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  const streams: PassThrough[] = [];
  const state: { volume: number; qid?: string } = { volume: 20 };
  const own: { session: unknown; key: number } = { session: { state: 'playing' }, key: zoneId };
  const ports = makeOutputPortsFake({} as ConfigPort);
  Object.assign(ports, {
    beolink: network,
    config: { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }) },
    engine: {
      ...ports.engine,
      createStream: () => {
        const stream = new PassThrough({ highWaterMark: 1 << 22 });
        const timer = setInterval(() => stream.write(Buffer.alloc(8820, 1)), 20);
        timers.push(timer);
        streams.push(stream);
        stream.once('close', () => clearInterval(timer));
        return stream;
      },
    },
    audioManager: { ...ports.audioManager, getSession: () => own.session, keyOfRoom: () => own.key },
    zoneManager: { ...ports.zoneManager, getZoneState: () => state, handleCommand: (_zone: number, command: string, value?: string) => void commands.push(value ? `${command} ${value}` : command) },
    outputHandlers: { ...ports.outputHandlers, onOutputError: (_zone: number, reason: string) => void errors.push(reason) },
  });
  const zone = new BeolinkOutput(zoneId, { jid, ...(host ? { host } : {}) }, ports, 200, holdMs);
  return { zone, state, own, streams, commands, errors, close: () => timers.forEach(clearInterval) };
}

const session = (id: string) => ({ zoneId: 5, stream: { id }, playbackSource: { kind: 'url', url: `http://localhost/${id}` } }) as never;

test('beolink: a room plays, is let go on a pause, and comes back', async () => {
  const { events, playbacks, network } = house();
  const { zone, errors, close } = output(network);
  await zone.play(session('a'));
  await wait(100);
  assert.deepEqual(events, ['start', 'register Sonn 1', 'invite']);
  assert.ok(playbacks[0]!.written > 0);
  await zone.play(session('b'));
  assert.equal(playbacks.length, 1, 'another track plays on in the same session');
  await zone.pause(null);
  await wait(20);
  const written = playbacks[0]!.written;
  await wait(60);
  assert.equal(playbacks[0]!.written, written);
  assert.equal(events.at(-1), 'dismiss');
  await zone.resume(session('b'));
  await wait(60);
  assert.ok(playbacks[1]!.written > 0);
  // Faster than the product can follow: it is not let go at all.
  void zone.pause(null);
  await zone.resume(session('b'));
  const before = playbacks[1]!.written;
  await wait(80);
  assert.ok(playbacks[1]!.written > before);
  void zone.stop(null);
  await zone.play(session('c'));
  const again = playbacks[1]!.written;
  await wait(80);
  assert.ok(playbacks[1]!.written > again);
  assert.equal(playbacks.length, 2);
  await zone.dispose();
  await wait(60);
  assert.deepEqual(events.slice(-4), ['dismiss', 'unregister Sonn 1', 'remove Sonn 1', 'stop']);
  assert.deepEqual(errors, []);
  close();
});

test('beolink: a room has the delay it was set up with, and takes another one at once', () => {
  const { network } = house();
  const { zone, close } = output(network);
  assert.equal(zone.getSyncStatus().delayMs, 0);
  zone.setLatencyMs(35);
  assert.equal(zone.getSyncStatus().delayMs, 35);
  assert.deepEqual(readBeolinkOutputSettings({ jid: JID, latencyMs: '35' }), { jid: JID, latencyMs: 35 });
  assert.deepEqual(readBeolinkOutputSettings({ jid: JID, latencyMs: 0 }), { jid: JID });
  close();
});

test('beolink: the product is told what plays, with a cover it can fetch, and radio has no end', async () => {
  const { playbacks, network } = house();
  const { zone, close } = output(network);
  await zone.play(session('a'));
  const { told } = playbacks[0]!;
  told.length = 0;
  const stream = { id: 'a', coverUrl: '/streams/a/cover' };
  await zone.updateMetadata({ metadata: { title: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', coverurl: '/covers/1.jpg' }, stream, elapsed: 12, duration: 562 } as never);
  await zone.updateMetadata({ metadata: { title: '', artist: '', album: '', station: 'Radio 1', isRadio: true }, stream, elapsed: 3, duration: 9 } as never);
  assert.deepEqual(told, [
    [{ title: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', image: 'http://127.0.0.1:7090/covers/1.jpg', duration: 562 }, 12],
    [{ title: 'Radio 1', artist: '', album: 'Radio 1' }, 3],
  ]);
  await zone.stop(null);
  await zone.updateMetadata({ metadata: { title: 'x' }, stream } as never);
  assert.equal(told.length, 2);
  await zone.dispose();
  await network.stop();
  close();
});

test('beolink: a product that chooses another source stops the zone, one that does not come is reported', async () => {
  const { events, playbacks, control, network } = house();
  const { zone, own, commands, errors, close } = output(network);
  await zone.play(session('a'));
  playbacks[0]!.leave();
  assert.deepEqual(commands, ['stop']);
  await zone.stop(null);
  await zone.play(session('a'));
  own.session = null;
  playbacks[1]!.leave();
  await wait(20);
  assert.deepEqual(commands, ['stop'], 'a zone that gave the product up does not stop what it plays now');
  assert.equal(events.at(-1), 'dismiss');
  await zone.stop(null);
  control.invite = () => Promise.reject(new Error('Device not found in config'));
  await zone.play(session('b'));
  assert.deepEqual(errors, ['beolink Device not found in config']);
  assert.equal(events.at(-1), 'dismiss');
  await zone.dispose();
  await network.stop();
  close();
});

test('beolink: a new output for the same room keeps its place, a restart leaves it on the list', async () => {
  const { events, network } = house();
  const first = network.open(5);
  await wait(20);
  const second = network.open(5);
  first.release();
  await wait(50);
  assert.deepEqual(events, ['start', 'register Sonn 1']);
  await network.stop();
  second.release();
  await wait(50);
  assert.deepEqual(events, ['start', 'register Sonn 1', 'stop']);
  network.open(5);
  await wait(20);
  assert.deepEqual(events.slice(3), ['start', 'register Sonn 2']);
  await network.stop();
});

test('beolink: rooms in a group play one session, and any of them can go without a break for the others', async () => {
  const { events, playbacks, network } = house();
  const [kitchen, tv] = [output(network), output(network, 6, 'tv')];
  await kitchen.zone.play(session('a'));
  // The television comes along: its product is asked to the music that plays.
  tv.own.key = 5;
  await tv.zone.play(session('a'));
  assert.deepEqual(events.filter((event) => !/^(start|reg)/.test(event)), ['invite', 'invite tv']);
  assert.equal(playbacks.length, 1);
  // The first room goes, and plays something of its own while the other plays on.
  const before = playbacks[0]!.written;
  await kitchen.zone.stop(null);
  kitchen.own.key = 77;
  await kitchen.zone.play(session('b'));
  await wait(80);
  assert.equal(events.at(-2), 'let go');
  assert.equal(playbacks.length, 2);
  assert.ok(playbacks[0]!.written > before && playbacks[1]!.written > 0);
  // A pause of music in one room leaves the other alone, and a product that goes by itself takes only its room along.
  await kitchen.zone.pause(null);
  await wait(20);
  const paused = playbacks[1]!.written;
  const playing = playbacks[0]!.written;
  await wait(60);
  assert.equal(playbacks[1]!.written, paused);
  assert.ok(playbacks[0]!.written > playing);
  playbacks[0]!.leave('somebody else');
  assert.deepEqual([kitchen.commands, tv.commands], [[], []]);
  playbacks[0]!.leave('tv');
  assert.deepEqual([kitchen.commands, tv.commands], [[], ['stop']]);
  await Promise.all([kitchen.zone.dispose(), tv.zone.dispose()]);
  assert.equal(network.sessions.size, 0);
  await network.stop();
  assert.deepEqual([...kitchen.errors, ...tv.errors], []);
  kitchen.close();
  tv.close();
});

test('beolink: a group that pauses lets all go at once and comes back together', async () => {
  const { events, playbacks, network } = house();
  const [kitchen, tv] = [output(network), output(network, 6, 'tv')];
  tv.own.key = 5;
  await Promise.all([kitchen.zone.play(session('a')), tv.zone.play(session('a'))]);
  await Promise.all([kitchen.zone.pause(null), tv.zone.pause(null)]);
  await wait(20);
  assert.deepEqual(events.slice(-2), ['let go', 'dismiss']);
  const { written } = playbacks[0]!;
  await wait(50);
  assert.equal(playbacks[0]!.written, written);
  await Promise.all([kitchen.zone.resume(session('a')), tv.zone.resume(session('a'))]);
  await wait(50);
  assert.equal(playbacks.length, 2);
  assert.ok(playbacks[1]!.written > 0);
  await Promise.all([kitchen.zone.dispose(), tv.zone.dispose()]);
  await network.stop();
  kitchen.close();
  tv.close();
});

test('beolink: at a pause the product is held on silence, goes on at once, and is let go after a while', async () => {
  const { events, playbacks, network } = house();
  const { zone, commands, close } = output(network, 5, JID, 150);
  await zone.play(session('a'));
  await wait(60);
  await zone.pause(null);
  const { written, heard } = playbacks[0]!;
  await wait(80);
  assert.ok(playbacks[0]!.written > written);
  assert.equal(playbacks[0]!.heard, heard, 'only silence');
  await zone.resume(session('a'));
  await wait(200);
  assert.ok(playbacks[0]!.heard > heard);
  assert.equal(events.at(-1), 'invite');
  // Somebody takes the product during a pause: it is asked again to resume.
  await zone.pause(null);
  playbacks[0]!.leave();
  await wait(20);
  assert.equal(events.at(-1), 'dismiss');
  await zone.resume(session('a'));
  assert.equal(playbacks.length, 2);
  await zone.pause(null);
  await wait(200);
  assert.equal(events.at(-1), 'dismiss');
  await zone.pause(null);
  assert.deepEqual(commands, []);
  await zone.dispose();
  await network.stop();
  close();
});

test('beolink: a stop does not wait for a television that is still waking', async () => {
  const { events, control, network } = house();
  const { zone, errors, close } = output(network);
  let wake = (): void => undefined;
  control.invite = () => new Promise((_resolve, reject) => (wake = () => reject(new Error('the playback has stopped'))));
  void zone.play(session('a'));
  await wait(150);
  void zone.stop(null);
  await wait(20);
  assert.equal(events.at(-1), 'dismiss');
  wake();
  await wait(20);
  assert.deepEqual(errors, []);
  await zone.dispose();
  await network.stop();
  close();
});

test('beolink: the product gets the level of the room before any audio, and again after it fell back to its own', async () => {
  const levels: number[] = [];
  let asleep = 2;
  const web = createServer((request, response) => {
    if (asleep-- > 0) {
      response.statusCode = 404;
      response.end('{}');
      return;
    }
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      if (request.method === 'PUT') levels.push((JSON.parse(body) as { level: number }).level);
      response.end(JSON.stringify({ speaker: { level: 25, range: { maximum: 90 } } }));
    });
  });
  const free = await new Promise<boolean>((resolve) => web.once('error', () => resolve(false)).listen(8080, '127.0.0.1', () => resolve(true)));
  if (!free) return; // the port of the products is taken on this machine
  const { playbacks, network } = house();
  const { zone, state, close } = output(network);
  state.volume = 30;
  await zone.setVolume(30);
  assert.deepEqual(levels, []);
  await zone.play(session('a'));
  assert.deepEqual(levels, [30]);
  assert.equal(playbacks[0]!.written, 0);
  await zone.setVolume(100);
  assert.deepEqual(levels, [30, 90]);
  state.volume = 41;
  await zone.pause(null);
  await wait(20);
  await zone.setVolume(41);
  await zone.resume(session('a'));
  assert.deepEqual(levels, [30, 90, 41]);
  // It says its own level as it starts, and is set back at once; its answer to that is no reason to do it again.
  network.saysLevel(JID, 25);
  network.saysLevel(JID, 41);
  await wait(50);
  assert.deepEqual(levels, [30, 90, 41, 41]);
  assert.equal(network.hasRoomLevel(JID), false);
  await wait(3050);
  assert.deepEqual(levels, [30, 90, 41, 41, 41]);
  assert.equal(network.hasRoomLevel(JID), true);
  // From here on somebody turned it.
  network.saysLevel(JID, 25);
  await wait(50);
  assert.equal(levels.length, 5);
  await zone.dispose();
  await network.stop();
  web.closeAllConnections();
  web.close();
  close();
});

test('beolink: products are searched for and offered only when it is switched on', async () => {
  let searched = 0;
  const ask = async (enabled: boolean, path: string): Promise<any> => {
    let answer: unknown;
    const deps = {
      log: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
      discovery: makeOutputDiscoveryFake({
        definitions: [{ id: 'beolink', label: 'BeoLink', fields: [] }],
        beolink: async () => {
          searched++;
          return [{ id: JID, jid: JID, name: 'Shape', host: '192.0.2.5' }];
        },
      }),
      configPort: { getConfig: () => ({ zones: [], beolink: { enabled } }) },
      mdns: { browse: () => ({ stop: () => undefined }) },
      snapcastCore: { listClients: () => [] },
      squeezeliteCore: { players: [] },
      stateControllerDefinitions: [],
      sendJson: (_res: ServerResponse, _status: number, body: unknown) => (answer = body),
    } as unknown as TransportsHandlerDeps;
    const route = buildTransportsRoutes(deps).find((entry) => entry.method === 'GET' && entry.pattern.test(path))!;
    await (route.handler as (...args: unknown[]) => unknown)({ url: path }, {}, []);
    return answer;
  };
  assert.deepEqual((await ask(false, '/transports')).transports, []);
  assert.deepEqual((await ask(false, '/transports/speakers')).speakers, []);
  assert.equal(searched, 0);
  assert.equal((await ask(true, '/transports')).transports.length, 1);
  assert.equal((await ask(true, '/transports/speakers')).speakers[0].suggested, 'beolink');
});

test('beolink: a room others can play to keeps the network open, and is taken off it when released', async () => {
  const { events, network } = house();
  const got: string[] = [];
  const receive = (zoneId: number, name: string, serial: string) => network.receive({ zoneId, name, serial }, { onRoom: (room) => void got.push(room.jid), onLeader: () => undefined });
  const one = receive(2, 'Keuken', '90000002');
  const two = receive(3, 'Gang', '90000003');
  await wait(30);
  assert.deepEqual(got, ['Keuken without a source 1', 'Gang without a source 2']);
  assert.deepEqual(events, ['start', ...got.map((jid) => `register ${jid}`)]);
  events.length = 0;
  await one.release();
  await one.release();
  assert.deepEqual(events, ['leave', 'unregister', 'remove'].map((what) => `${what} ${got[0]}`));
  await two.release();
  assert.equal(events.at(-1), 'stop');
});

test('beolink: what the products lost of us is put back, but not under music that plays', async () => {
  const { events, network } = house(40);
  const lease = network.open(5);
  const free = network.open(6);
  const room = network.receive({ zoneId: 2, name: 'Keuken', serial: '90000002' }, { onRoom: () => undefined, onLeader: () => undefined });
  const place = await network.take(5);
  await wait(20);
  events.length = 0;
  await wait(40);
  assert.deepEqual(events.sort(), ['register Keuken without a source 3', 'register Sonn 2']);
  place.release();
  events.length = 0;
  await wait(40);
  assert.deepEqual(events.sort(), ['register Keuken without a source 3', 'register Sonn 1', 'register Sonn 2']);
  await room.release();
  lease.release();
  free.release();
  await wait(60);
  events.length = 0;
  await wait(60);
  assert.deepEqual(events, []);
});

test('beolink: a room of the group that is a product itself listens under its own name, others take a place', async () => {
  const names: string[] = [];
  const rooms = new Map<string, EventEmitter>();
  const link = {
    start: async () => undefined,
    stop: async () => undefined,
    addRoom: ({ name }: { name: string }) => {
      const room = Object.assign(new EventEmitter(), {
        jid: name,
        session: null,
        register: async () => false,
        unregister: async () => undefined,
        leave: async () => undefined,
        listen: async () => {
          names.push(name);
          setTimeout(() => room.emit('audio', { pcm: Buffer.alloc(1920), playAt: process.hrtime.bigint() + 2_000_000_000n, sampleRate: 48_000 }), 5);
        },
      });
      rooms.set(name, room);
      return room;
    },
    removeRoom: async () => undefined,
    addressOf: () => '192.0.2.1',
    clock: { state: {} },
  } as unknown as BeolinkLink;
  const network = new BeolinkNetwork({ getSystemConfig: () => ({ audioserver: { ip: '192.0.2.9', uuid: 'u', macId: 'm' } }) } as never, () => link, { findMs: 200, leaveMs: 1 });
  const lease = network.open(1);
  const told: Array<string | null> = [];
  const receiver = network.receive({ zoneId: 2, name: 'Keuken', serial: '90000002' }, { onRoom: () => undefined, onLeader: () => void told.push(receiver.leader()?.jid ?? null) });
  await wait(30);
  const leader = { jid: JID, source: { id: 'linein', name: 'Line-In' } };
  const ends: boolean[] = [];
  const heard = await network.listenAlong(1, leader, [3, 2], (dismissed) => void ends.push(dismissed));
  assert.deepEqual([heard.listener, names, told], [2, ['Keuken'], [JID]]);
  rooms.get('Keuken')!.emit('end', { dismissed: true });
  assert.deepEqual([ends, told], [[true], [JID, null]]);
  const other = await network.listenAlong(1, leader, [3], () => undefined);
  assert.deepEqual([other.listener, names], [undefined, ['Keuken', 'Sonn']]);
  await other.stop();
  await receiver.release();
  lease.release();
  await network.stop();
});

/** A product with a queue, as its web interface has it. */
async function queueProduct() {
  const put: string[][] = [];
  let queue: string[] = [];
  let next = 0;
  const web = createServer((request, response) => {
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      if (!request.url!.includes('/PlayQueue/')) return void response.end(JSON.stringify({ speaker: { level: 20, range: { maximum: 90 } } }));
      if (request.method === 'DELETE') queue = [];
      let given = queue;
      if (request.method === 'POST') {
        const { playQueueItem } = JSON.parse(body) as { playQueueItem: Array<{ track: { id: string } }> };
        put.push(playQueueItem.map(({ track }) => track.id));
        given = playQueueItem.map(() => `plid-${++next}`);
        queue = [...queue, ...given];
      }
      response.end(JSON.stringify({ playQueue: { playQueueItem: given.map((id) => ({ id })) } }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => web.once('listening', resolve));
  const close = (): void => {
    web.closeAllConnections();
    web.close();
  };
  return { put, close, items: () => queue, address: `127.0.0.1:${(web.address() as { port: number }).port}` };
}

test('beolink: the product has the queue of the room, and what is chosen there the room plays', async () => {
  const { events, playbacks, network, link } = house();
  const product = await queueProduct();
  link.address = product.address;
  const { zone, state, commands, close } = output(network);
  const ids = Array.from({ length: 130 }, (_, i) => `item ${i}`);
  let current = 2;
  network.queues = {
    read: (_zone, start, limit) => ({ zoneId: 5, start, total: ids.length, currentIndex: current, items: ids.slice(start, start + limit).map((id) => ({ id, title: id, artist: '', album: '', coverUrl: '/covers/1.jpg', duration: 60 })) }) as never,
    play: (_zone, id) => {
      if (!ids.includes(id)) return false;
      current = ids.indexOf(id);
      state.qid = id;
      void zone.play(session(id));
      return true;
    },
  };
  state.qid = 'item 2';
  await zone.play(session('item 2'));
  await wait(1000);
  assert.deepEqual(product.put.map((part) => part.length), [25, 25, 25, 25]);
  assert.equal(product.put[0]![0], 'http://127.0.0.1:7090/beolink/queue/5/item%202.mp3');
  const tell = () => zone.updateMetadata({ metadata: { title: 'x' }, stream: { id: 'x' }, elapsed: 1 } as never);
  await tell();
  assert.equal(playbacks[0]!.place, 'plid-1');

  // It leaves, and asks for the item just before or just after.
  for (const [at, isFirst] of [[7, true], [9, false]] as const) {
    const playback = playbacks.at(-1)!;
    assert.equal(network.isChoosing(JID), null);
    let back: Promise<boolean>;
    if (isFirst) {
      network.choosing(5);
      back = network.choose(5, `item ${at}`);
      playback.leave();
    } else {
      playback.leave();
      assert.ok(network.isChoosing(JID));
      back = network.choose(5, `item ${at}`);
    }
    assert.equal(await back, true);
    await wait(50);
    assert.equal(events.at(-1), 'invite');
    assert.notEqual(playbacks.at(-1), playback);
    assert.ok(playbacks.at(-1)!.written > 0);
    await tell();
    assert.equal(playbacks.at(-1)!.place, `plid-${at - 1}`);
  }
  // A track that takes long to load: the product is asked back before, and what it asks for by itself is no choice.
  const { queues } = network;
  const chosen: string[] = [];
  network.queues = { ...queues!, play: (_zone, id) => chosen.push(id) > 0 };
  playbacks.at(-1)!.leave();
  assert.equal(await network.choose(5, 'item 20'), true);
  assert.equal(events.at(-1), 'invite');
  playbacks.at(-1)!.leave();
  assert.equal(await network.choose(5, 'item 20'), true);
  await wait(3050);
  playbacks.at(-1)!.leave();
  assert.equal(await network.choose(5, 'item 21'), true);
  assert.deepEqual(chosen, ['item 20']);
  network.queues = queues;
  await wait(700);
  assert.deepEqual(commands, [], 'the room was not stopped');
  assert.equal(product.put.length, 4, 'a queue that is the same is not written again');

  // Far on, it moves up.
  current = 60;
  await tell();
  await wait(1000);
  assert.match(product.put[4]![0]!, /item%2060\.mp3$/);
  assert.equal(product.items().length, 70);

  // It asks for nothing: it went elsewhere.
  playbacks.at(-1)!.leave();
  const elsewhere = network.isChoosing(JID)!;
  assert.deepEqual(commands, []);
  assert.equal(await elsewhere, false);
  assert.deepEqual(commands, ['stop']);
  // What is no longer there is not played, and leaves nothing to go through.
  assert.equal(await network.choose(5, 'gone'), false);
  assert.deepEqual(product.items(), []);
  await zone.dispose();
  assert.equal(await network.choose(5, 'item 3'), false);
  await network.stop();
  product.close();
  close();
});

test('beolink: the address of an item is held open until the product is back', async () => {
  const asked: string[] = [];
  let back = (_isBack: boolean): void => undefined;
  const route = new BeolinkQueueRoute({
    choosing: (zoneId) => void asked.push(`soon ${zoneId}`),
    choose: (zoneId, id) => {
      asked.push(`${zoneId} ${id}`);
      return new Promise((resolve) => (back = resolve));
    },
  });
  const web = createServer((request, response) => void route.handle(request, response, new URL(request.url!, 'http://x').pathname)).listen(0, '127.0.0.1');
  await new Promise((resolve) => web.once('listening', resolve));
  const at = `http://127.0.0.1:${(web.address() as { port: number }).port}/beolink/queue/`;
  assert.equal((await fetch(`${at}5/a%20b.mp3`, { method: 'HEAD' })).headers.get('content-type'), 'audio/mpeg');
  let isDone = false;
  const held = fetch(`${at}5/a%20b.mp3`).then(({ status }) => status, () => 'no answer').finally(() => (isDone = true));
  await wait(60);
  assert.equal(isDone, false);
  back(true);
  assert.equal(await held, 'no answer');
  const gone = fetch(`${at}5/a.mp3`);
  await wait(30);
  back(false);
  assert.equal((await gone).status, 404);
  assert.equal((await fetch(`${at}5/%ff.mp3`)).status, 404);
  assert.equal((await fetch(`${at}x`)).status, 404);
  assert.deepEqual(asked, ['soon 5', '5 a b', '5 a']);
  web.closeAllConnections();
  web.close();
});

test('beolink: a room whose product went does not hold back the music of the others', async () => {
  const { playbacks, network } = house();
  const { zone, own, streams, close } = output(network, 5, JID, 10_000);
  // Paused it waits, but only for the music it had.
  await zone.play(session('a'));
  own.session = { state: 'paused' };
  await zone.pause(null);
  playbacks[0]!.leave();
  await wait(50);
  assert.equal(streams.length, 1);
  assert.equal(streams[0]!.destroyed, false);
  own.session = { state: 'playing' };
  streams[0]!.destroy();
  await wait(300);
  assert.equal(streams.length, 1, 'it does not read what comes next');
  // It plays again as before.
  await zone.play(session('b'));
  await wait(60);
  assert.equal(streams.length, 2);
  assert.ok(playbacks[1]!.heard > 0);
  // Not paused, it lets go at once.
  await zone.pause(null);
  playbacks[1]!.leave();
  await wait(50);
  assert.equal(streams[1]!.destroyed, true);
  await zone.dispose();
  await network.stop();
  close();
});
