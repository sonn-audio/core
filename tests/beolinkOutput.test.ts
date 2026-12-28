import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { makeOutputDiscoveryFake } from './fakes/outputDiscovery';
import { BeolinkNetwork, type BeolinkLink, type BeolinkRoom } from '../src/adapters/outputs/beolink/beolinkNetwork';
import { BeolinkOutput } from '../src/adapters/outputs/beolink/beolinkOutput';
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
});

/** A BeoLink network with one product on it, and what happened to it. */
function house() {
  const events: string[] = [];
  const playbacks: Array<{ written: number; told: unknown[]; leave(): void }> = [];
  const control = { invite: async (): Promise<void> => undefined };
  const link: BeolinkLink = {
    start: async () => void events.push('start'),
    stop: async () => void events.push('stop'),
    addRoom: ({ name }): BeolinkRoom => ({
      jid: name,
      register: async () => void events.push(`register ${name}`),
      unregister: async () => void events.push(`unregister ${name}`),
      play: async () => {
        const state = { written: 0, told: [] as unknown[], leave: (): void => undefined };
        playbacks.push(state);
        return {
          on: (event: string, listener: () => void) => {
            if (event === 'leave') state.leave = listener;
          },
          invite: async () => {
            await control.invite();
            events.push('invite');
          },
          write: () => void state.written++,
          nowPlaying: (track: unknown, position: number) => void state.told.push([track, position]),
          stop: async () => void events.push('dismiss'),
        } as never;
      },
    }),
    removeRoom: async (room) => void events.push(`remove ${room.jid}`),
    addressOf: () => '127.0.0.1',
    clock: { state: {} },
  };
  const config = { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1', macId: 'aa' } }) } as unknown as ConfigPort;
  const network = new BeolinkNetwork(config, () => link, { findMs: 200, leaveMs: 20 });
  return { events, playbacks, control, network };
}

function output(network: BeolinkNetwork) {
  const commands: string[] = [];
  const errors: string[] = [];
  const timers: NodeJS.Timeout[] = [];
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
        stream.once('close', () => clearInterval(timer));
        return stream;
      },
    },
    zoneManager: { ...ports.zoneManager, handleCommand: (_zone: number, command: string, value?: string) => void commands.push(value ? `${command} ${value}` : command) },
    outputHandlers: { ...ports.outputHandlers, onOutputError: (_zone: number, reason: string) => void errors.push(reason) },
  });
  const zone = new BeolinkOutput(5, 'Keuken', { jid: JID }, ports, 200);
  return { zone, commands, errors, close: () => timers.forEach(clearInterval) };
}

const session = (id: string) => ({ zoneId: 5, stream: { id }, playbackSource: { kind: 'url', url: `http://localhost/${id}` } }) as never;

test('beolink: a room plays, is let go on a pause, and comes back', async () => {
  const { events, playbacks, network } = house();
  const { zone, errors, close } = output(network);
  await zone.play(session('a'));
  await wait(100);
  assert.deepEqual(events, ['start', 'register Keuken', 'invite']);
  assert.ok(playbacks[0]!.written > 0);
  await zone.play(session('b'));
  assert.equal(playbacks.length, 1, 'another track plays on in the same session');
  await zone.pause(null);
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
  assert.deepEqual(events.slice(-4), ['dismiss', 'unregister Keuken', 'remove Keuken', 'stop']);
  assert.deepEqual(errors, []);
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
  const { zone, commands, errors, close } = output(network);
  await zone.play(session('a'));
  playbacks[0]!.leave();
  assert.deepEqual(commands, ['stop']);
  await zone.stop(null);
  control.invite = () => Promise.reject(new Error('Device not found in config'));
  await zone.play(session('b'));
  assert.deepEqual(errors, ['beolink Device not found in config']);
  assert.equal(events.at(-1), 'dismiss');
  await zone.dispose();
  await network.stop();
  close();
});

test('beolink: a new output for the same room keeps it registered, a restart leaves it on the list', async () => {
  const { events, network } = house();
  const first = network.open(5, 'Keuken');
  await first.room();
  const second = network.open(5, 'Keuken');
  first.release();
  await wait(50);
  assert.deepEqual(events, ['start', 'register Keuken']);
  await network.stop();
  second.release();
  await wait(50);
  assert.deepEqual(events, ['start', 'register Keuken', 'stop']);
  await network.open(5, 'Keuken').room();
  assert.deepEqual(events.slice(3), ['start', 'register Keuken']);
  await network.stop();
});

test('beolink: the product gets the level of the room before any audio, and the room follows the knob of the product', async () => {
  const levels: number[] = [];
  let ears: ServerResponse | null = null;
  const say = (level: number): void => void ears?.write(`${JSON.stringify({ notification: { type: 'VOLUME', data: { speaker: { level } } } })}\n`);
  const web = createServer((request, response) => {
    if (request.url === '/BeoNotify/Notifications') {
      ears = response;
      say(levels.at(-1)!);
      return;
    }
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      const { level } = JSON.parse(body) as { level: number };
      levels.push(level);
      response.end('{}');
      say(level);
    });
  });
  const free = await new Promise<boolean>((resolve) => web.once('error', () => resolve(false)).listen(8080, '127.0.0.1', () => resolve(true)));
  if (!free) return; // the port of the products is taken on this machine
  const { playbacks, network } = house();
  const { zone, commands, close } = output(network);
  await zone.setVolume(30);
  assert.deepEqual(levels, []);
  await zone.play(session('a'));
  assert.deepEqual(levels, [30]);
  assert.equal(playbacks[0]!.written, 0);
  await zone.setVolume(100);
  assert.deepEqual(levels, [30, 90]);
  await wait(700);
  assert.deepEqual(commands, [], 'what we set ourselves is not a knob');
  say(40);
  say(41);
  await wait(250);
  assert.deepEqual(commands, ['volume_set 41']);
  await zone.setVolume(41);
  assert.deepEqual(levels, [30, 90], 'the level the product has is not sent back');
  // Let go and asked again at once, it still goes back to its own level.
  void zone.pause(null);
  await wait(20);
  await zone.resume(session('a'));
  await wait(100);
  say(25);
  await wait(700);
  assert.deepEqual(levels, [30, 90, 41, 41]);
  assert.deepEqual(commands, ['volume_set 41']);
  await zone.dispose();
  await wait(20);
  assert.equal(ears!.destroyed, true, 'at rest nobody listens');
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
