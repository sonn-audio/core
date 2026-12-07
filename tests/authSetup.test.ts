import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { buildAuthRoutes } from '../src/adapters/http/adminApi/auth/authHandlers';
import type { AdminSessionStore } from '../src/adapters/http/adminApi/auth/adminSessionStore';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { AudioServerConfig } from '../src/domain/config/types';

// Creating the first admin is the one thing a fresh box lets anyone do. A server whose Loxone
// users sign in has no admin account either, and must not be mistaken for a fresh box.

function setup(audioserver: Record<string, unknown>, signedIn = false) {
  const cfg = { system: { audioserver, users: [] } } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (mutator: (c: AudioServerConfig) => void) => mutator(cfg),
  } as unknown as ConfigPort;
  const session = { id: 's', username: 'loxone-admin', createdAt: 0, expiresAt: 1 };
  const sessionStore = {
    getFromRequest: () => (signedIn ? session : null),
    create: () => session,
    buildCookie: () => 'cookie',
  } as unknown as AdminSessionStore;
  const answer = { status: 0, body: null as any };
  const routes = buildAuthRoutes({
    configPort,
    sessionStore,
    miniserverAuthClient: {} as never,
    log: { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never,
    readJsonBody: async () => ({ username: 'intruder', password: 'secret' }),
    sendJson: (_res, status, body) => {
      answer.status = status;
      answer.body = body;
    },
  });
  const route = routes.find((r) => r.method === 'POST' && r.pattern.test('/auth/setup'));
  assert.ok(route);
  const call = async () => {
    await route.handler(
      {} as IncomingMessage,
      { setHeader() {}, writableEnded: false } as unknown as ServerResponse,
      route.pattern.exec('/auth/setup') as RegExpExecArray,
      '/auth/setup',
    );
    return answer;
  };
  return { call, cfg };
}

test('auth setup: a fresh box lets the first admin be made', async () => {
  const { call, cfg } = setup({ paired: false, loxoneEnabled: false });
  const answer = await call();
  assert.equal(answer.status, 200);
  assert.equal(cfg.system.users?.length, 1);
});

test('auth setup: a server whose Loxone users sign in refuses it to someone not signed in', async () => {
  const { call, cfg } = setup({ paired: true, loxoneEnabled: true });
  const answer = await call();
  assert.equal(answer.status, 401);
  assert.deepEqual(answer.body, { error: 'auth-required' });
  assert.equal(cfg.system.users?.length, 0);
});

test('auth setup: someone signed in there can still make the first local admin', async () => {
  const { call, cfg } = setup({ paired: true, loxoneEnabled: true }, true);
  const answer = await call();
  assert.equal(answer.status, 200);
  assert.equal(cfg.system.users?.length, 1);
});
