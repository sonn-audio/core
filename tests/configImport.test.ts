import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from './testHarness';
import { buildConfigRoutes } from '../src/adapters/http/adminApi/config/configHandlers';
import { encryptSecret } from '../src/application/auth/secretStore';

/**
 * Importing an exported configuration.
 *
 * Account passwords are encrypted with a key of the installation that stored them, and an export
 * does not carry that key. Imported into another installation, such an account could never sign
 * in again, and when it was the only admin the server stood locked: set up, asking for a login
 * nobody could give. The import takes those accounts out, and with no admin left the setup is open
 * again, so whoever imported makes a new one.
 */

/** A password stored by another installation: well formed, and sealed with a key this one lacks. */
function foreignSecret(): string {
  const part = (bytes: number) => randomBytes(bytes).toString('base64');
  return `enc:v1:${part(12)}:${part(16)}:${part(10)}`;
}

function server(stored: Record<string, unknown>) {
  const toggled: boolean[] = [];
  let answer: { status: number; body: unknown } | null = null;
  const routes = buildConfigRoutes({
    log: { info: () => {}, warn: () => {} },
    configPort: {
      getConfig: () => stored,
      updateConfig: async (mutate: (cfg: Record<string, unknown>) => void) => {
        mutate(stored);
        return stored;
      },
    },
    zoneManager: { replaceAll: async () => {} },
    onLoxoneToggle: async (enabled: boolean) => {
      toggled.push(enabled);
    },
    readJsonBody: async (req: { body: unknown }) => req.body,
    sendJson: (_res: unknown, status: number, body: unknown) => {
      answer = { status, body };
    },
  } as never);
  const route = routes.find((item) => item.method === 'POST' && item.pattern.source.includes('import'));
  assert.ok(route, 'the import route is registered');
  const send = async (body: unknown) => {
    await route!.handler({ body } as never, { writableEnded: false } as never, [] as never, '/config/import');
    return answer!;
  };
  return { send, toggled };
}

const fresh = () => ({ system: { audioserver: { macId: 'AA:BB:CC:DD:EE:FF', loxoneEnabled: false } }, zones: [] });

test('importing: accounts this installation can open come along, and the server is set up', async () => {
  const stored: Record<string, unknown> = fresh();
  const { send, toggled } = server(stored);
  const answer = await send({
    system: {
      audioserver: { macId: 'AA:BB:CC:DD:EE:FF', loxoneEnabled: false, setupComplete: true },
      users: [{ username: 'anna', password: encryptSecret('huis123'), admin: true, source: 'local' }],
    },
    zones: [{ id: 1, name: 'Kitchen' }],
  });
  assert.deepEqual(answer, { status: 200, body: { dropped: [] } });
  const system = stored.system as { users: unknown[]; audioserver: { setupComplete: boolean } };
  assert.equal(system.users.length, 1);
  assert.equal(system.audioserver.setupComplete, true);
  assert.deepEqual(toggled, [], 'Loxone stays as it was when the import says the same');
});

test('importing from another installation: its accounts go, and without an admin the setup is open', async () => {
  const stored: Record<string, unknown> = fresh();
  const { send, toggled } = server(stored);
  const answer = await send({
    system: {
      audioserver: { macId: '50:4F:94:A1:C3:E7', loxoneEnabled: true, setupComplete: true },
      users: [
        { username: 'anna', password: foreignSecret(), admin: true, source: 'local' },
        { username: 'kids', password: foreignSecret(), admin: false, source: 'local' },
        { username: 'radio', password: 'typed-in-the-file', admin: false, source: 'local' },
      ],
    },
  });
  assert.deepEqual(answer, { status: 200, body: { dropped: ['anna', 'kids'] } });
  const system = stored.system as { users: Array<{ username: string }>; audioserver: { setupComplete: boolean; macId: string } };
  assert.deepEqual(system.users.map((user) => user.username), ['radio'], 'a password in the clear still opens');
  assert.equal(system.audioserver.setupComplete, false, 'nobody could sign in as admin, so the setup is open');
  assert.equal(system.audioserver.macId, '50:4F:94:A1:C3:E7', 'the server takes the identity the Miniserver knows');
  assert.deepEqual(toggled, [true], 'the Loxone side starts, as the configuration says');
});

test('importing from another installation: an admin left over keeps the server set up', async () => {
  const stored: Record<string, unknown> = fresh();
  const { send } = server(stored);
  await send({
    system: {
      audioserver: { macId: 'AA:BB:CC:DD:EE:FF', setupComplete: true },
      users: [
        { username: 'old', password: foreignSecret(), admin: true, source: 'local' },
        { username: 'anna', password: encryptSecret('huis123'), admin: true, source: 'local' },
      ],
    },
  });
  const system = stored.system as { users: Array<{ username: string }>; audioserver: { setupComplete: boolean } };
  assert.deepEqual(system.users.map((user) => user.username), ['anna']);
  assert.equal(system.audioserver.setupComplete, true);
});
