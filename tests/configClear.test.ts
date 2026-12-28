import assert from 'node:assert/strict';
import { test } from './testHarness';
import { buildConfigRoutes } from '../src/adapters/http/adminApi/config/configHandlers';

/**
 * Clearing the configuration has to clear all of it.
 *
 * It used to assign the defaults on top of what was there, which only replaced the sections the
 * defaults name. Everything added since — Sonn client devices, and whatever comes next — survived a
 * reset: a speaker that had been wiped and reinstalled kept coming back as an offline ghost, with no
 * way to tell from the screen why.
 */
test('clearing the configuration drops sections the defaults do not name', async () => {
  let stored: Record<string, unknown> = {
    system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF', name: 'Living room' } },
    zones: [{ id: 1, name: 'Kitchen' }],
    sonnClients: { devices: [{ deviceId: 'sonn-woonkamer-308e42d1' }] },
    somethingAddedLater: { keep: false },
  };

  const routes = buildConfigRoutes({
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {} },
    sendJson: () => {},
  } as never);

  const clear = routes.find(
    (route) => route.method === 'POST' && route.pattern.source.includes('clear'),
  );
  assert.ok(clear, 'the clear route is registered');

  await clear!.handler({} as never, {} as never, [] as never, '/config/clear');

  assert.equal(stored.sonnClients, undefined, 'a wiped speaker does not come back');
  assert.equal(stored.somethingAddedLater, undefined, 'nor does any other section');
  assert.deepEqual(stored.zones, [], 'zones are emptied rather than left behind');
  // The one thing kept on purpose: this server's identity on the network.
  assert.equal(
    (stored.system as { audioserver: { macId: string } }).audioserver.macId,
    'AA:BB:CC:DD:EE:FF',
  );
});

/**
 * A cleared server is a fresh one, and a fresh one is not connected to Loxone.
 *
 * The Loxone side kept running after a clear. The Miniserver still knew the server by its address,
 * paired again and sent its zones before the restart that follows, so the server came back with
 * the Miniserver's zones and never showed its first run.
 */
test('clearing the configuration disconnects Loxone before it empties anything', async () => {
  const order: string[] = [];
  let stored: Record<string, unknown> = {
    system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF', paired: true, loxoneEnabled: true, setupComplete: true } },
    zones: [{ id: 1, name: 'Kitchen' }],
  };

  const routes = buildConfigRoutes({
    log: { warn: () => {} },
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        order.push('emptied');
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {} },
    onLoxoneToggle: async (enabled: boolean) => {
      order.push(enabled ? 'connected' : 'disconnected');
    },
    sendJson: () => {},
  } as never);

  const clear = routes.find(
    (route) => route.method === 'POST' && route.pattern.source.includes('clear'),
  );
  await clear!.handler({} as never, {} as never, [] as never, '/config/clear');

  assert.deepEqual(order, ['disconnected', 'emptied'], 'nothing can arrive while it is empty');
  const audioserver = (stored.system as { audioserver: Record<string, unknown> }).audioserver;
  assert.equal(audioserver.paired, false, 'it is not paired');
  assert.notEqual(audioserver.loxoneEnabled, true, 'the Loxone side stays off at the next start');
  assert.notEqual(audioserver.setupComplete, true, 'and the first run is shown again');
});

test('clearing the configuration goes through when Loxone cannot be disconnected', async () => {
  let stored: Record<string, unknown> = {
    system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF' } },
    zones: [{ id: 1, name: 'Kitchen' }],
  };
  const routes = buildConfigRoutes({
    log: { warn: () => {} },
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {} },
    onLoxoneToggle: async () => {
      throw new Error('port still in use');
    },
    sendJson: () => {},
  } as never);
  const clear = routes.find(
    (route) => route.method === 'POST' && route.pattern.source.includes('clear'),
  );
  await clear!.handler({} as never, {} as never, [] as never, '/config/clear');
  assert.deepEqual(stored.zones, [], 'the configuration is emptied all the same');
});

/**
 * A cleared server has no accounts, so nobody is signed in to it any more.
 *
 * The sessions outlived a clear: a player signed in before it went on being that account, admin
 * rights and all, so after the restart it opened on an empty house under a name that no longer
 * existed, where it should have shown a new server's first run.
 */
test('clearing the configuration ends every sign-in', async () => {
  const stored: Record<string, unknown> = { system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF' }, users: [{ username: 'anna' }] } };
  let ended = 0;
  const routes = buildConfigRoutes({
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {} },
    endSessions: () => {
      ended += 1;
    },
    sendJson: () => {},
  } as never);
  const clear = routes.find((route) => route.method === 'POST' && route.pattern.source.includes('clear'));
  await clear!.handler({} as never, {} as never, [] as never, '/config/clear');
  assert.equal(ended, 1);
});

/**
 * A cleared server forgets what its rooms kept beside the configuration.
 *
 * History, favourites and queues are kept by the room's number in their own files, so a clear that
 * only emptied the configuration left them behind: the new house's first room got the old room's
 * number back and its history with it, and the browser's player showed the old "lately" on a
 * server just set up.
 */
test('clearing the configuration forgets the rooms, after they are gone', async () => {
  const order: string[] = [];
  const stored: Record<string, unknown> = { system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF' } }, zones: [{ id: 1 }] };
  const routes = buildConfigRoutes({
    log: { warn: () => {} },
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => void order.push('rooms reloaded') },
    forgetRooms: async () => void order.push('rooms forgotten'),
    sendJson: () => void order.push('answered'),
  } as never);
  const clear = routes.find((route) => route.method === 'POST' && route.pattern.source.includes('clear'));
  await clear!.handler({} as never, {} as never, [] as never, '/config/clear');
  assert.deepEqual(order, ['rooms reloaded', 'rooms forgotten', 'answered']);
});
