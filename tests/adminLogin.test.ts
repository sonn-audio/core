import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { buildAuthRoutes } from '../src/adapters/http/adminApi/auth/authHandlers';
import { MiniserverAuthError } from '../src/adapters/http/adminApi/auth/types';
import type { AdminSessionStore } from '../src/adapters/http/adminApi/auth/adminSessionStore';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { AudioServerConfig } from '../src/domain/config/types';

// A Miniserver admin is recorded here at the first login. The record must not outlive the
// account, and must still let the admin in while the Miniserver is down.

async function login(options: {
  account: { admin: boolean; source?: 'loxone' };
  /** What the Miniserver answers; a yes when left out. */
  answer?: Error;
  /** The rights on the token it hands out; an admin's when left out. */
  rights?: number;
  loxoneEnabled?: boolean;
}) {
  const cfg = {
    system: {
      audioserver: { loxoneEnabled: options.loxoneEnabled ?? true, paired: true },
      miniserver: { ip: '192.168.1.200', port: 80, protocol: 'http' },
      users: [{ username: 'anna', password: 'huis123', ...options.account }],
    },
  } as unknown as AudioServerConfig;
  const result = { status: 0, body: null as any, asked: 0, sessions: 0, cfg };
  const routes = buildAuthRoutes({
    configPort: {
      getConfig: () => cfg,
      updateConfig: async (mutator: (c: AudioServerConfig) => void) => mutator(cfg),
    } as unknown as ConfigPort,
    sessionStore: {
      create: (username: string) => {
        result.sessions += 1;
        return { id: 's', username, createdAt: 0, expiresAt: 1 };
      },
      buildCookie: () => 'cookie',
    } as unknown as AdminSessionStore,
    miniserverAuthClient: {
      verifyCredentials: async () => {
        result.asked += 1;
        if (options.answer) throw options.answer;
        return { tokenRights: options.rights ?? 1 };
      },
    } as never,
    log: { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never,
    readJsonBody: async () => ({ username: 'anna', password: 'huis123' }),
    sendJson: (_res, status, body) => {
      result.status = status;
      result.body = body;
    },
  });
  const route = routes.find((r) => r.method === 'POST' && r.pattern.test('/auth/login'));
  assert.ok(route);
  await route.handler(
    {} as IncomingMessage,
    { setHeader() {}, writableEnded: false } as unknown as ServerResponse,
    route.pattern.exec('/auth/login') as RegExpExecArray,
    '/auth/login',
  );
  return result;
}

const RECORDED = { admin: true, source: 'loxone' as const };

test('admin login: a recorded Miniserver admin is checked with the Miniserver', async () => {
  const result = await login({ account: RECORDED });
  assert.equal(result.status, 200);
  assert.equal(result.asked, 1);
});

test('admin login: a Miniserver admin who was removed or demoted there is refused', async () => {
  const cases = [
    ['invalid-credentials', 401],
    ['miniserver-protocol', 502],
  ] as const;
  for (const [code, status] of cases) {
    const result = await login({ account: RECORDED, answer: new MiniserverAuthError(code, 'no') });
    assert.equal(result.status, status, code);
    assert.equal(result.sessions, 0, code);
  }
  // Still a user there, but no longer an admin: a listener now, and recorded as one.
  const demoted = await login({ account: RECORDED, rights: 0 });
  assert.equal(demoted.status, 403);
  assert.equal(demoted.body.error, 'insufficient-permissions');
  assert.equal(demoted.sessions, 0);
  assert.notEqual(demoted.cfg.system.users?.[0]?.admin, true);
});

test('admin login: a recorded admin gets in while the Miniserver is down', async () => {
  const down = new MiniserverAuthError('miniserver-unreachable', 'down');
  assert.equal((await login({ account: RECORDED, answer: down })).status, 200);
  const user = await login({ account: { ...RECORDED, admin: false }, answer: down });
  assert.equal(user.sessions, 0, 'an account without admin rights does not');
});

test('admin login: a user made admin at the Miniserver after being recorded gets in', async () => {
  // Recorded by a Subsonic login, which knows nothing of rights.
  const result = await login({ account: { ...RECORDED, admin: false } });
  assert.equal(result.status, 200);
  assert.equal(result.cfg.system.users?.[0]?.admin, true);
});

test('admin login: without Loxone, or with an account made by hand, nobody is asked', async () => {
  const answer = new MiniserverAuthError('invalid-credentials', 'no');
  for (const options of [
    { account: RECORDED, loxoneEnabled: false },
    { account: { admin: true } },
  ]) {
    const result = await login({ ...options, answer });
    assert.equal(result.status, 200);
    assert.equal(result.asked, 0);
  }
});
