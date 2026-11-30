import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  discoverBluOsPlayers,
  findBluOsDevices,
  toBluOsDiscoveredDevice,
  type BluOsMdnsBrowserFactory,
  type BluOsMdnsService,
} from '../src/adapters/outputs/bluos/bluosDiscovery';
import { CAPTURED_SYNCSTATUS_STANDALONE } from './bluosFixtures';

/** Shaped like the M10 V3's advertisement: TXT model, version, mac, zs. Values sanitised. */
const M10: BluOsMdnsService = {
  name: 'Living Room',
  host: 'LivingRoom.local',
  port: 11000,
  addresses: ['fe80::1', '192.0.2.10'],
  txt: { model: 'M10v3', version: '4.18.26', mac: '00005E005301', zs: '0' },
};

test('bluos discovery: an advertised player becomes a configurable device, without the rest of its TXT record', () => {
  assert.deepEqual(toBluOsDiscoveredDevice(M10), {
    id: 'bluos-00005e005301-11000',
    name: 'Living Room',
    host: '192.0.2.10',
    port: 11000,
    model: 'M10v3',
    firmware: '4.18.26',
  });
});

test('bluos discovery: the advertised port is kept, and nodes of one chassis stay apart', () => {
  const node2 = toBluOsDiscoveredDevice({ ...M10, name: 'Node 2', port: 11010 });
  assert.equal(node2?.port, 11010);
  assert.notEqual(node2?.id, toBluOsDiscoveredDevice(M10)?.id);
  assert.equal(toBluOsDiscoveredDevice({ ...M10, port: 0 })?.port, 11000);
  assert.equal(toBluOsDiscoveredDevice({ ...M10, port: 70_000 })?.port, 11000);
});

test('bluos discovery: falls back to the sender address, then the host name; skips what cannot be reached', () => {
  const fromReferer = toBluOsDiscoveredDevice({ name: 'A', port: 11000, referer: { address: '192.0.2.11' }, txt: {} });
  assert.equal(fromReferer?.host, '192.0.2.11');
  assert.equal(fromReferer?.id, 'bluos-192.0.2.11-11000');
  assert.equal(fromReferer?.model, undefined);
  const fromName = toBluOsDiscoveredDevice({ name: '', host: 'Kitchen.local.', port: 11000 });
  assert.equal(fromName?.host, 'Kitchen.local');
  assert.equal(fromName?.name, 'Kitchen.local');
  assert.equal(toBluOsDiscoveredDevice({ name: 'Ghost', port: 11000 }), null);
});

test('bluos discovery: TXT values arriving as buffers or numbers are read as strings', () => {
  const player = toBluOsDiscoveredDevice({ ...M10, txt: { model: Buffer.from('NODE'), version: 4, other: { nested: true } } });
  assert.equal(player?.model, 'NODE');
  assert.equal(player?.firmware, '4');
});

test('bluos discovery: browses _musc._tcp only, de-duplicates, and closes everything when done', async () => {
  const calls: string[] = [];
  const factory: BluOsMdnsBrowserFactory = () => ({
    find: (options, onUp) => {
      calls.push(`find ${options.type}.${options.protocol}`);
      setTimeout(() => {
        onUp(M10);
        onUp({ ...M10, addresses: ['192.0.2.10'] }); // the same player answering again
        onUp({ ...M10, name: 'Kitchen', txt: { ...M10.txt, mac: '00005E005302' }, addresses: ['192.0.2.12'] });
        onUp({ name: 'Unreachable' });
      }, 5);
      return { start: () => calls.push('start'), stop: () => calls.push('stop') };
    },
    destroy: () => calls.push('destroy'),
  });
  const started = Date.now();
  const players = await discoverBluOsPlayers({ timeoutMs: 1_000, createBrowser: factory });
  assert.ok(Date.now() - started >= 990, 'waits for the whole window');
  assert.deepEqual(
    players.map((player) => [player.name, player.host]),
    [
      ['Kitchen', '192.0.2.12'],
      ['Living Room', '192.0.2.10'],
    ],
  );
  assert.deepEqual(calls, ['find musc.tcp', 'start', 'stop', 'destroy']);
});

test('bluos discovery: a browser that fails to start yields an empty list, not an error', async () => {
  let destroyed = false;
  const factory: BluOsMdnsBrowserFactory = () => ({
    find: () => {
      throw new Error('no multicast');
    },
    destroy: () => {
      destroyed = true;
    },
  });
  assert.deepEqual(await discoverBluOsPlayers({ timeoutMs: 5_000, createBrowser: factory }), []);
  assert.equal(destroyed, true);
});

/** A transport that answers every request with `body`, recording the paths asked for. */
function answering(body: string, asked: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    asked.push(new URL(String(input)).pathname);
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

test('bluos discovery (port): a typed address is read directly, on the port given; no browse', async () => {
  const asked: string[] = [];
  let browsed = false;
  const createBrowser: BluOsMdnsBrowserFactory = () => {
    browsed = true;
    throw new Error('not expected');
  };
  const found = await findBluOsDevices({ host: ' 192.0.2.10 ', port: 11010 }, { createBrowser, fetchImpl: answering(CAPTURED_SYNCSTATUS_STANDALONE, asked) });
  assert.deepEqual(asked, ['/SyncStatus']);
  assert.equal(browsed, false);
  assert.deepEqual(
    found.map((device) => [device.host, device.port, device.model]),
    [['192.0.2.10', 11010, 'M10v3']],
  );
  // An address typed with its port is no address: nothing is asked of anything.
  assert.deepEqual(await findBluOsDevices({ host: '192.0.2.10:11010' }, { fetchImpl: answering(CAPTURED_SYNCSTATUS_STANDALONE, asked) }), []);
  assert.equal(asked.length, 1);
});

test('bluos discovery (port): a browse hands the picker no TXT record and no host name', async () => {
  const createBrowser: BluOsMdnsBrowserFactory = () => ({
    find: (_options, onUp) => {
      setTimeout(() => onUp(M10), 5);
      return { start: () => undefined, stop: () => undefined };
    },
    destroy: () => undefined,
  });
  const found = await findBluOsDevices({ timeoutMs: 1_000 }, { createBrowser });
  assert.equal(found.length, 1);
  assert.deepEqual(Object.keys(found[0]!).sort(), ['firmware', 'host', 'id', 'model', 'name', 'port']);
  assert.ok(!JSON.stringify(found).includes('LivingRoom.local'));
});
