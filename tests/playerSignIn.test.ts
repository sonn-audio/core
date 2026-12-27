import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { test } from './testHarness';
import { AdminSessionStore } from '../src/adapters/http/adminApi/auth/adminSessionStore';
import { ADMIN_RIGHTS_MS, LISTEN_TTL_MS } from '../src/adapters/http/adminApi/auth/types';
import { ApiHandler, type ApiHandlerDeps } from '../src/adapters/http/api/apiHandler';
import { SignInService } from '../src/adapters/http/api/signInService';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { AudioServerConfig } from '../src/domain/config/types';

// The player signs in with the same accounts as the admin UI, and every one of them may listen.
// Managing the server stays an admin's, for twelve hours after the password was given.

const HOUR = 60 * 60 * 1000;

function request(cookie?: string, body?: unknown, method = 'GET', url = '/'): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  Object.assign(stream, { method, url, headers: cookie ? { cookie } : {}, socket: {} });
  return stream;
}

function house(users: Array<{ username: string; password: string; admin: boolean }>, loxoneEnabled = false) {
  const cfg = {
    system: { audioserver: { loxoneEnabled, paired: false }, users: users.map((user) => ({ ...user, source: 'local' })) },
  } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (mutate: (c: AudioServerConfig) => void) => mutate(cfg),
  } as unknown as ConfigPort;
  const sessionStore = new AdminSessionStore();
  const service = new SignInService({
    configPort,
    sessionStore,
    miniserverAuthClient: {} as never,
    log: { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never,
  });
  return { service, sessionStore };
}

/** The cookie a sign-in sets, as the browser sends it back. */
function sent(cookie: string | undefined): string {
  assert.ok(cookie);
  return cookie.split(';')[0]!;
}

test('player sign-in: an account that may not manage the server may still listen', async () => {
  const { service, sessionStore } = house([
    { username: 'anna', password: 'huis123', admin: true },
    { username: 'kids', password: 'muziek', admin: false },
  ]);
  const signed = await service.signIn(request(), { username: 'kids', password: 'muziek' });
  assert.equal(signed.status, 200);
  assert.deepEqual({ ...(signed.body as object), token: undefined }, {
    required: true,
    signedIn: true,
    username: 'kids',
    admin: false,
    adminUntil: null,
    token: undefined,
  });
  // The player's own cookie, on the whole server and outliving the browser.
  assert.match(signed.cookie!, /^sonn_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);

  const back = request(sent(signed.cookie));
  assert.equal((service.session(back).body as { signedIn: boolean }).signedIn, true);
  // But it is no way into the admin API.
  assert.equal(sessionStore.getFromRequest(back), null);
});

test('player sign-in: an admin may manage the server for twelve hours, and listen on after', async () => {
  const { service, sessionStore } = house([{ username: 'anna', password: 'huis123', admin: true }]);
  const signed = await service.signIn(request(), { username: 'anna', password: 'huis123' });
  const body = signed.body as { admin: boolean; adminUntil: string | null };
  assert.equal(body.admin, true);
  assert.ok(body.adminUntil && Date.parse(body.adminUntil) > Date.now() + ADMIN_RIGHTS_MS - HOUR);

  const back = request(sent(signed.cookie));
  const managing = sessionStore.getFromRequest(back);
  assert.equal(managing?.username, 'anna');

  // Thirteen hours on: still signed in, still an admin's account, but the password is asked again.
  const session = sessionStore.getListenerFromRequest(back)!;
  session.confirmedAt = Date.now() - 13 * HOUR;
  assert.equal(sessionStore.getFromRequest(back), null);
  assert.deepEqual(
    { ...(service.session(back).body as object) },
    { required: true, signedIn: true, username: 'anna', admin: true, adminUntil: null },
  );
});

test('player sign-in: a session in use is renewed, cookie and all', async () => {
  const { service, sessionStore } = house([{ username: 'kids', password: 'muziek', admin: false }]);
  const signed = await service.signIn(request(), { username: 'kids', password: 'muziek' });
  const back = request(sent(signed.cookie));
  const session = sessionStore.getListenerFromRequest(back)!;
  session.expiresAt = Date.now() + 10 * 24 * HOUR;
  const answer = service.session(back);
  assert.ok(session.expiresAt > Date.now() + LISTEN_TTL_MS - HOUR);
  const age = Number(/Max-Age=(\d+)/.exec(answer.cookie ?? '')?.[1]);
  assert.ok(age * 1000 > LISTEN_TTL_MS - HOUR);
});

test('player sign-in: a wrong password opens nothing, and signing out ends only the player', async () => {
  const { service, sessionStore } = house([{ username: 'anna', password: 'huis123', admin: true }]);
  const wrong = await service.signIn(request(), { username: 'anna', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.cookie, undefined);

  // The admin UI's session and the player's, side by side in one browser.
  const admin = sessionStore.create('anna');
  const signed = await service.signIn(request(), { username: 'anna', password: 'huis123' });
  const both = request(`lox_admin_session=${admin.id}; ${sent(signed.cookie)}`);
  const out = service.signOut(both);
  assert.match(out.cookie!, /^sonn_session=; .*Max-Age=0/);
  assert.equal(sessionStore.getFromRequest(request(`lox_admin_session=${admin.id}`))?.id, admin.id);
  assert.equal((service.session(request(sent(signed.cookie))).body as { signedIn: boolean }).signedIn, false);
});

test('player sign-in: one cookie run out does not hide the other', async () => {
  const { service, sessionStore } = house([{ username: 'anna', password: 'huis123', admin: true }]);
  const signed = await service.signIn(request(), { username: 'anna', password: 'huis123' });
  const stale = request(`lox_admin_session=${'0'.repeat(64)}; ${sent(signed.cookie)}`);
  assert.equal(sessionStore.getFromRequest(stale)?.username, 'anna');
  assert.equal(sessionStore.getListenerFromRequest(stale)?.username, 'anna');
});

test('player sign-in: a fresh box without accounts does not ask', () => {
  const { service } = house([]);
  assert.deepEqual(service.session(request()).body, { required: false, signedIn: false });
});

test('player sign-in: the routes answer under /api/v1/auth, with the cookie and without a cache', async () => {
  const { service } = house([{ username: 'anna', password: 'huis123', admin: true }]);
  const handler = new ApiHandler({
    signIn: {
      session: (req: IncomingMessage) => service.session(req),
      signIn: (req: IncomingMessage, body: Record<string, unknown>) => service.signIn(req, body),
      signOut: (req: IncomingMessage) => service.signOut(req),
    },
  } as unknown as ApiHandlerDeps);
  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = { status: 0, headers: {} as Record<string, string>, body: '' };
    await handler.handle(request(cookie, body, method, `/api/v1${path}`), {
      writeHead(status: number, headers: Record<string, string> = {}) {
        res.status = status;
        res.headers = headers;
        return this;
      },
      end(data?: string) {
        res.body = data ?? '';
      },
    } as unknown as ServerResponse);
    return res;
  };

  const login = await call('POST', '/auth/login', { username: 'anna', password: 'huis123' });
  assert.equal(login.status, 200);
  assert.equal(login.headers['cache-control'], 'no-store');
  const cookie = sent(login.headers['set-cookie']);
  assert.equal(JSON.parse(login.body).username, 'anna');

  const session = await call('GET', '/auth/session', undefined, cookie);
  assert.equal(JSON.parse(session.body).signedIn, true);
  assert.equal((await call('GET', '/auth/login')).status, 405);

  const logout = await call('POST', '/auth/logout', undefined, cookie);
  assert.equal(logout.status, 204);
  assert.equal(JSON.parse((await call('GET', '/auth/session', undefined, cookie)).body).signedIn, false);
});
