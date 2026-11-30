import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { test } from './testHarness';
import { buildConfigRoutes } from '../src/adapters/http/adminApi/config/configHandlers';
import { STATE_CONTROLLER_DEFINITIONS } from '../src/adapters/http/adminApi/zones/zonesHandlers';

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

