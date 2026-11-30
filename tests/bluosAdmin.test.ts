import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { makeOutputDiscoveryFake } from './fakes/outputDiscovery';
import { buildTransportsRoutes, type TransportsHandlerDeps } from '../src/adapters/http/adminApi/transports/transportsHandlers';
import { buildConfigRoutes } from '../src/adapters/http/adminApi/config/configHandlers';
import { STATE_CONTROLLER_DEFINITIONS } from '../src/adapters/http/adminApi/zones/zonesHandlers';
import { readBluOsPlayerAt } from '../src/adapters/outputs/bluos/bluosDiscovery';
import type { BluOsDiscoveryOptions, OutputDiscoveryPort } from '../src/ports/OutputDiscoveryPort';
import { CAPTURED_SYNCSTATUS_STANDALONE, SYNTHETIC_SYNCSTATUS_SECONDARY } from './bluosFixtures';

// --- GET /transports/bluos/devices ----------------------------------------------------------------

type Sent = { status: number; body: any };

function transportsHarness(discovery: OutputDiscoveryPort) {
  const sent: Sent[] = [];
  const warnings: string[] = [];
  const deps = {
    log: { warn: (msg: string) => warnings.push(msg), info: () => {}, debug: () => {}, error: () => {} },
    discovery,
    configPort: {} as never,
    mdns: {} as never,
    snapcastCore: {} as never,
    squeezeliteCore: {} as never,
    musicAssistantStreamService: {} as never,
    stateControllerDefinitions: [],
    readJsonBody: async () => ({}),
    sendJson: (_res: ServerResponse, status: number, body: unknown) => sent.push({ status, body }),
  } as unknown as TransportsHandlerDeps;
  return { routes: buildTransportsRoutes(deps), sent, warnings };
}

async function get(routes: ReturnType<typeof transportsHarness>['routes'], url: string): Promise<void> {
  const path = url.split('?')[0]!;
  const found = routes.find((route) => route.method === 'GET' && route.pattern.test(path));
  assert.ok(found, `no GET route for ${path}`);
  await found!.handler({ url, method: 'GET', headers: {} } as IncomingMessage, {} as ServerResponse, path.match(found!.pattern)!, path);
}

test('admin: BluOS players on the network are listed for the output picker', async () => {
  const asked: Array<BluOsDiscoveryOptions | undefined> = [];
  const h = transportsHarness(
    makeOutputDiscoveryFake({
      bluos: async (options) => {
        asked.push(options);
        return [{ id: 'bluos-005e00005301-11000', name: 'Living Room', host: '192.0.2.10', port: 11000, model: 'M10v3', firmware: '4.18.26' }];
      },
    }),
  );
  await get(h.routes, '/transports/bluos/devices');
  assert.equal(h.sent[0]!.status, 200);
  assert.deepEqual(h.sent[0]!.body.devices.map((device: { host: string }) => device.host), ['192.0.2.10']);
  assert.deepEqual(asked, [{ host: undefined, port: undefined }]);

  await get(h.routes, '/transports/bluos/devices?host=192.0.2.20&port=11010');
  assert.deepEqual(asked[1], { host: '192.0.2.20', port: 11010 });
});

test('admin: a bad port or address is refused before anything is read; a failing scan is reported as BluOS failing', async () => {
  let calls = 0;
  const h = transportsHarness(
    makeOutputDiscoveryFake({
      bluos: async () => {
        calls += 1;
        throw new Error('mdns socket refused');
      },
    }),
  );
  await get(h.routes, '/transports/bluos/devices?host=192.0.2.20&port=99999');
  assert.equal(h.sent[0]!.status, 400);
  assert.equal(h.sent[0]!.body.error, 'invalid-port');
  assert.equal(calls, 0);

  // A port with no address to read it on, and an address typed with its port.
  await get(h.routes, '/transports/bluos/devices?port=11010');
  assert.equal(h.sent[1]!.status, 400);
  assert.equal(h.sent[1]!.body.error, 'invalid-port');
  await get(h.routes, '/transports/bluos/devices?host=192.0.2.20%3A11010');
  assert.equal(h.sent[2]!.status, 400);
  assert.equal(h.sent[2]!.body.error, 'invalid-host');
  assert.equal(calls, 0);

  await get(h.routes, '/transports/bluos/devices');
  assert.equal(h.sent[3]!.status, 500);
  assert.equal(h.sent[3]!.body.error, 'bluos-discovery-failed');
  assert.deepEqual(h.warnings, ['bluos discovery failed']);
});

// --- Reading one address directly -----------------------------------------------------------------

function fetchAnswering(body: string | Error, requests: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (body instanceof Error) throw body;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/xml' } });
  }) as typeof fetch;
}

test('admin: an address typed by hand is checked with one /SyncStatus read', async () => {
  const requests: string[] = [];
  const device = await readBluOsPlayerAt('192.0.2.10', undefined, { fetchImpl: fetchAnswering(CAPTURED_SYNCSTATUS_STANDALONE, requests) });
  assert.deepEqual(device, {
    id: 'bluos-00005e005301-11000',
    name: 'Living Room',
    host: '192.0.2.10',
    port: 11000,
    brand: 'NAD',
    model: 'M10v3',
    firmware: '4.18.26',
    groupSecondary: false,
  });
  assert.deepEqual(requests, ['/SyncStatus']);

  const secondary = await readBluOsPlayerAt('192.0.2.153', 11000, { fetchImpl: fetchAnswering(SYNTHETIC_SYNCSTATUS_SECONDARY, []) });
  assert.equal(secondary?.groupSecondary, true);
});

test('admin: an address where no BluOS player answers is not a player', async () => {
  assert.equal(await readBluOsPlayerAt('192.0.2.10', undefined, { fetchImpl: fetchAnswering(new TypeError('fetch failed'), []) }), null);
  assert.equal(await readBluOsPlayerAt('192.0.2.10', undefined, { fetchImpl: fetchAnswering('<html>router</html>', []) }), null);
  assert.equal(await readBluOsPlayerAt('not a host/', undefined, { fetchImpl: fetchAnswering(CAPTURED_SYNCSTATUS_STANDALONE, []) }), null);
});

// --- Saving a zone with a BluOS output --------------------------------------------------------------

test('admin: saving a zone with a BluOS output sets the BluOS controller, and leaving it resets it', async () => {
  let body: unknown = null;
  const stored: Record<string, unknown> = { zones: [{ id: 3, name: 'Living Room', volumes: {} }] };
  const routes = buildConfigRoutes({
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {}, replaceZones: async () => {} },
    readJsonBody: async () => body,
    sendJson: () => {},
  } as never);
  const save = routes.find((route) => route.method === 'POST' && route.pattern.test('/config/zones'))!;
  const zoneOf = () => (stored.zones as Array<{ state?: { controller?: string }; output?: { id?: string } }>)[0]!;

  // A client that sends another controller is overridden.
  body = { zones: [{ id: 3, output: { id: 'bluos', host: '192.0.2.10' }, state: { controller: 'internal' } }] };
  await save.handler({} as never, { writableEnded: false } as never, [] as never, '/config/zones');
  assert.equal(zoneOf().output?.id, 'bluos');
  assert.equal(zoneOf().state?.controller, 'bluos');

  // And the configuration it reads back says so.
  let snapshot: any = null;
  const reading = buildConfigRoutes({
    configPort: { getConfig: () => stored },
    sendJson: (_res: ServerResponse, _status: number, payload: unknown) => {
      snapshot = payload;
    },
  } as never).find((route) => route.method === 'GET' && route.pattern.test('/config'))!;
  await reading.handler({} as never, {} as never, [] as never, '/config');
  assert.equal(snapshot.config.zones[0].state.controller, 'bluos');

  // Moving to another output drops the BluOS controller, which would follow nothing.
  body = { zones: [{ id: 3, output: { id: 'dlna', host: '192.0.2.30' } }] };
  await save.handler({} as never, { writableEnded: false } as never, [] as never, '/config/zones');
  assert.equal(zoneOf().state?.controller, 'internal');
});

test('admin: the BluOS controller is listed', () => {
  assert.ok(STATE_CONTROLLER_DEFINITIONS.some((definition) => definition.id === 'bluos'));
});

