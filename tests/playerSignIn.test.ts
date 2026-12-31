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

function house(
  users: Array<{ username: string; password: string; admin: boolean }>,
  loxoneEnabled = false,
  audioserver: Record<string, unknown> = {},
) {
  const cfg = {
    system: {
      audioserver: { loxoneEnabled, paired: false, macId: '50:4f:94:a1:c3:e7', ...audioserver },
      users: users.map((user) => ({ ...user, source: 'local' })),
    },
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
  return { service, sessionStore, config: cfg };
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
    roomsFrom: 'sonn',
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
    { required: true, signedIn: true, username: 'anna', admin: true, adminUntil: null, roomsFrom: 'sonn' },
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

test('player sign-in: a fresh box without accounts does not ask, and says it is new', () => {
  const { service } = house([]);
  assert.deepEqual(service.session(request()).body, {
    required: false,
    signedIn: false,
    setup: { loxone: false, serial: '504F94A1C3E7' },
    roomsFrom: 'sonn',
  });
  assert.equal((house([], true).service.session(request()).body as { setup?: { loxone: boolean } }).setup?.loxone, true);
});

test('player sign-in: a server set up, with or without accounts, is not new', () => {
  const done = house([], false, { setupComplete: true }).service.session(request()).body;
  assert.deepEqual(done, { required: false, signedIn: false, roomsFrom: 'sonn' });
  // Paired, its Miniserver's users sign in: set up, and asking.
  const paired = house([], true, { paired: true }).service.session(request()).body as { required: boolean; setup?: unknown };
  assert.equal(paired.required, true);
  assert.equal(paired.setup, undefined);
});

test('player sign-in: before a sign-in, the session says whether the door asks for a Loxone user account', () => {
  const integrated = house([{ username: 'anna', password: 'x', admin: true }], true, { paired: true }).service.session(request()).body;
  assert.equal((integrated as { loxone?: boolean }).loxone, true);
  const own = house([{ username: 'anna', password: 'x', admin: true }]).service.session(request()).body;
  assert.equal((own as { loxone?: boolean }).loxone, undefined);
});

test('player sign-in: just paired, the session says where the rooms came in, until an admin signs in', () => {
  const extensions = [
    { mac: '50:4F:94:A1:C3:E9', name: '' },
    { mac: '50:4F:94:A1:C3:E8', name: 'Stereo Extension' },
  ];
  const fresh = house([], true, { paired: true, extensions });
  const cfg = fresh.service['deps'].configPort.getConfig() as unknown as { zones: unknown[] };
  cfg.zones = [
    { id: 6, sourceSerial: '504F94A1C3E8' },
    { id: 2, sourceSerial: '504f94a1c3e7' },
    { id: 1, sourceSerial: '504F94A1C3E7' },
    { id: 9 },
  ];
  assert.deepEqual((fresh.service.session(request()).body as { paired?: unknown }).paired, {
    devices: [
      { serial: '504F94A1C3E7', name: 'AudioServer', extension: false, rooms: [1, 2] },
      { serial: '504F94A1C3E8', name: 'Stereo Extension', extension: true, rooms: [6] },
      { serial: '504F94A1C3E9', name: 'Extension 2', extension: true, rooms: [] },
    ],
  });
  // A user who may only listen signed in: nobody manages the server yet, so it is still showing.
  const listener = house([{ username: 'kids', password: 'x', admin: false }], true, { paired: true, extensions });
  assert.ok((listener.service.session(request()).body as { paired?: unknown }).paired);
  // An admin of the Miniserver signed in once, and is recorded: the server is simply set up.
  const known = house([{ username: 'rudy', password: 'x', admin: true }], true, { paired: true, extensions });
  assert.equal((known.service.session(request()).body as { paired?: unknown }).paired, undefined);
  // Not paired yet: the first run is still asking, not showing.
  assert.equal((house([], true).service.session(request()).body as { paired?: unknown }).paired, undefined);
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

test('player sign-in: the session says where the rooms come from, to a listener as well', async () => {
  const kids = [{ username: 'kids', password: 'muziek', admin: false }];
  const from = async ({ service }: ReturnType<typeof house>): Promise<unknown[]> => {
    const signed = await service.signIn(request(), { username: 'kids', password: 'muziek' });
    return [service.session(request()).body, signed.body].map((body) => (body as { roomsFrom?: string }).roomsFrom);
  };
  assert.deepEqual(await from(house(kids)), ['sonn', 'sonn']);

  const home = house(kids);
  home.config.system.homeAssistant = { enabled: true } as never;
  assert.deepEqual(await from(home), ['homeassistant', 'homeassistant']);
  home.config.system.homeAssistant = { enabled: true, playersOnly: true } as never;
  assert.deepEqual(await from(home), ['sonn', 'sonn'], 'only players there: the rooms are ours');
  home.config.system.audioserver.loxoneEnabled = true;
  assert.equal((home.service.session(request()).body as { roomsFrom?: string }).roomsFrom, 'loxone');
});
