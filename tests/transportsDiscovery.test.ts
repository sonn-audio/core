import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { makeOutputDiscoveryFake } from './fakes/outputDiscovery';
import {
  buildTransportsRoutes,
  type TransportsHandlerDeps,
} from '../src/adapters/http/adminApi/transports/transportsHandlers';
import type { OutputDiscoveryPort } from '../src/ports/OutputDiscoveryPort';

type Sent = { status: number; body: any };

function harness(discovery: OutputDiscoveryPort) {
  const sent: Sent[] = [];
  const warnings: string[] = [];
  const deps = {
    log: {
      warn: (msg: string) => warnings.push(msg),
      info: () => {},
      debug: () => {},
      error: () => {},
    },
    discovery,
    configPort: {} as never,
    mdns: {} as never,
    snapcastCore: {} as never,
    squeezeliteCore: {} as never,
    musicAssistantStreamService: {} as never,
    stateControllerDefinitions: [],
    readJsonBody: async () => ({}),
    sendJson: (_res: ServerResponse, status: number, body: unknown) => {
      sent.push({ status, body });
    },
  } as unknown as TransportsHandlerDeps;
  return { routes: buildTransportsRoutes(deps), sent, warnings };
}

const req = (url: string) => ({ url, method: 'GET', headers: {} }) as IncomingMessage;
const res = {} as ServerResponse;

/** Dispatches like the admin router does: match the path, then hand the handler its four args. */
async function call(routes: ReturnType<typeof harness>['routes'], url: string): Promise<void> {
  const path = url.split('?')[0]!;
  const found = routes.find((r) => r.method === 'GET' && r.pattern.test(path));
  assert.ok(found, `no GET route for ${path}`);
  const match = path.match(found!.pattern);
  assert.ok(match, `pattern did not match ${path}`);
  await found!.handler(req(url), res, match!, path);
}

// These four routes could not be tested at all before discovery was a port: they imported the
// airplay, cast, dlna and sonos modules directly, so exercising one meant waiting on real mDNS
// and SSDP answers from real hardware.
test('a device scan answers with what discovery found', async () => {
  const h = harness(
    makeOutputDiscoveryFake({
      airplay: async () => [
        { id: 'a1', name: 'Kitchen', host: 'kitchen.local', port: 7000, protocol: 'airplay' },
      ],
    }),
  );
  await call(h.routes, '/transports/airplay/devices');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.status, 200);
  assert.deepEqual(
    h.sent[0]!.body.devices.map((d: { name: string }) => d.name),
    ['Kitchen'],
  );
});

// A speaker on another subnet is never found by searching: the picker asks for it by address.
test('an airplay scan with a host asks discovery for that one address', async () => {
  const asked: unknown[] = [];
  const h = harness(
    makeOutputDiscoveryFake({
      airplay: async (options) => {
        asked.push(options);
        return [{ id: 'a2', name: 'Tv Kamer', host: '192.168.20.10', port: 7000, protocol: 'airplay' }];
      },
    }),
  );
  await call(h.routes, '/transports/airplay/devices?host=192.168.20.10');
  assert.deepEqual(asked, [{ host: '192.168.20.10' }]);
  assert.equal(h.sent[0]!.status, 200);
  assert.equal(h.sent[0]!.body.devices[0].name, 'Tv Kamer');
});

test('an airplay host typed with its port is refused, not answered with nothing found', async () => {
  let asked = 0;
  const h = harness(
    makeOutputDiscoveryFake({
      airplay: async () => {
        asked += 1;
        return [];
      },
    }),
  );
  await call(h.routes, '/transports/airplay/devices?host=192.168.20.10%3A7000');
  assert.equal(asked, 0);
  assert.equal(h.sent[0]!.status, 400);
  assert.equal(h.sent[0]!.body.error, 'invalid-host');
});

// A protocol that throws must not take the admin screen down with it: the route reports its own
// failure and names which scan it was.
test('a scan that throws is reported as that protocol failing, not as a crash', async () => {
  const h = harness(
    makeOutputDiscoveryFake({
      sonos: async () => {
        throw new Error('ssdp socket refused');
      },
    }),
  );
  await call(h.routes, '/transports/sonos/devices');
  assert.equal(h.sent[0]!.status, 500);
  assert.equal(h.sent[0]!.body.error, 'sonos-discovery-failed');
  assert.deepEqual(h.warnings, ['sonos discovery failed']);
});

// The picker is fed from the port's own catalogue, and two entries are deliberately withheld:
// `spotify` and `sendspin-cast` are not outputs a user picks.
test('the transport list hides the entries that are not user-pickable', async () => {
  const h = harness(
    makeOutputDiscoveryFake({
      definitions: [
        { id: 'sendspin', label: 'Sendspin', fields: [] },
        { id: 'spotify', label: 'Spotify', fields: [] },
        { id: 'sendspin-cast', label: 'Cast', fields: [] },
      ],
    }),
  );
  await call(h.routes, '/transports');
  assert.deepEqual(
    h.sent[0]!.body.transports.map((t: { id: string }) => t.id),
    ['sendspin'],
  );
});

// The zones of an Amp Multi share one address: only the port says which of them the zone plays on.
test('of the Sonos players on one address, only the one on the zone\'s port is active', async () => {
  const h = harness(
    makeOutputDiscoveryFake({
      sonos: async () => [
        { host: '192.0.2.10', name: 'Zone 1', udn: 'RINCON_1' },
        { host: '192.0.2.10', port: 1500, name: 'Zone 2', udn: 'RINCON_2' },
      ],
    }),
  );
  const seen = async (query: string) => {
    h.sent.length = 0;
    await call(h.routes, `/transports/sonos/devices?${query}`);
    return h.sent[0]!.body.devices.map((d: { port: number; active?: boolean }) => [d.port, d.active]);
  };
  assert.deepEqual(await seen('host=192.0.2.10&port=1500'), [[1400, false], [1500, true]]);
  assert.deepEqual(await seen('host=192.0.2.10'), [[1400, true], [1500, false]]);
});
