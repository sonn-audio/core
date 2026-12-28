import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { makeSoloistAdminFake } from './fakes/soloistAdmin';
import {
  buildAppleMusicRoutes,
  type AppleMusicHandlerDeps,
} from '../src/adapters/http/adminApi/applemusic/appleMusicHandlers';
import {
  handleSoloistBuildActivate,
  handleSoloistStatus,
  type SoloistHandlerDeps,
} from '../src/adapters/http/adminApi/spotify/soloistHandlers';
import type { AppleMusicAdminPort } from '../src/ports/AppleMusicAdminPort';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { Route } from '../src/adapters/http/adminApi/routeTypes';

type Sent = { status: number; body: any };

const noLog = { warn() {}, info() {}, debug() {}, error() {} };
const req = (url: string) => ({ url, method: 'GET', headers: {} }) as IncomingMessage;

async function call(routes: Route[], method: string, path: string): Promise<void> {
  const found = routes.find((r) => r.method === method && r.pattern.test(path));
  assert.ok(found, `no ${method} route for ${path}`);
  await found!.handler(req(path), {} as ServerResponse, path.match(found!.pattern)!, path);
}

function appleHarness(admin: AppleMusicAdminPort) {
  const sent: Sent[] = [];
  const deps = {
    log: noLog,
    appleMusicAdmin: admin,
    readBinaryBody: async () => null,
    sendJson: (_res: ServerResponse, status: number, body: unknown) => sent.push({ status, body }),
    sendHtml: (_res: ServerResponse, status: number, body: string) => sent.push({ status, body }),
  } as unknown as AppleMusicHandlerDeps;
  return { routes: buildAppleMusicRoutes(deps), sent };
}

// Without a configured token the sign-in page used to run a scrape of its own, which went stale
// when Apple reordered the JWT header and the provider's copy was fixed (#401). It now asks the
// same scrape the provider uses.
test('sign-in falls back to the scraped token when none is configured', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => null,
    scrapedDeveloperToken: async () => 'eyJ0.scraped.token',
    verifyWidevineArtifacts: async () => ({ ok: true, source: 'uploaded' as const }),
  });
  await call(h.routes, 'GET', '/applemusic/auth');
  assert.equal(h.sent[0]!.status, 200);
  assert.match(h.sent[0]!.body, /eyJ0\.scraped\.token/);
});

// Sonn UI keeps this page in a hidden frame and calls the sign-in from its own button.
test('the sign-in page offers its sign-in to the page that frames it', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => 'eyJ0.configured.token',
    scrapedDeveloperToken: async () => null,
    verifyWidevineArtifacts: async () => ({ ok: true, source: 'uploaded' as const }),
  });
  await call(h.routes, 'GET', '/applemusic/auth');
  assert.match(h.sent[0]!.body, /window\.sonnAppleMusic = \{ ready, signIn \}/);
});

test('sign-in prefers the configured token and does not scrape', async () => {
  let scraped = false;
  const h = appleHarness({
    configuredDeveloperToken: () => 'eyJ0.configured.token',
    scrapedDeveloperToken: async () => {
      scraped = true;
      return null;
    },
    verifyWidevineArtifacts: async () => ({ ok: true, source: 'uploaded' as const }),
  });
  await call(h.routes, 'GET', '/applemusic/auth');
  assert.equal(h.sent[0]!.status, 200);
  assert.match(h.sent[0]!.body, /eyJ0\.configured\.token/);
  assert.equal(scraped, false);
});

test('sign-in without any token says so', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => null,
    scrapedDeveloperToken: async () => null,
    verifyWidevineArtifacts: async () => ({ ok: true, source: 'uploaded' as const }),
  });
  await call(h.routes, 'GET', '/applemusic/auth');
  assert.equal(h.sent[0]!.status, 500);
  assert.match(h.sent[0]!.body, /token unavailable/);
});

// The CDM check used to be untestable twice over: it reads files off disk, and a bad set was
// signalled by a provider error class the route caught with `instanceof`.
test('a usable CDM set reports valid', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => null,
    scrapedDeveloperToken: async () => null,
    verifyWidevineArtifacts: async () => ({ ok: true, source: 'uploaded' as const }),
  });
  await call(h.routes, 'GET', '/applemusic/widevine/status');
  assert.equal(h.sent[0]!.status, 200);
  assert.equal(h.sent[0]!.body.ok, true);
  assert.equal(h.sent[0]!.body.status, 'valid');
});

// A verdict about the files is still a 200 — the request succeeded, the answer is "not usable".
// The code and the per-file details are what the screen shows, so they have to survive.
test('an unusable CDM set answers 200 with the code and the details', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => null,
    scrapedDeveloperToken: async () => null,
    verifyWidevineArtifacts: async () => ({
      ok: false,
      code: 'invalid',
      details: ['private_key.pem is not a PEM'],
    }),
  });
  await call(h.routes, 'GET', '/applemusic/widevine/status');
  assert.equal(h.sent[0]!.status, 200);
  assert.equal(h.sent[0]!.body.ok, false);
  assert.equal(h.sent[0]!.body.status, 'invalid');
  assert.deepEqual(h.sent[0]!.body.details, ['private_key.pem is not a PEM']);
});

// A failure that is not a verdict about the files must not be reported as one: an unreadable
// directory is 'error', never 'missing' or 'invalid'.
test('a failure that is not about the files is reported as an error, not a verdict', async () => {
  const h = appleHarness({
    configuredDeveloperToken: () => null,
    scrapedDeveloperToken: async () => null,
    verifyWidevineArtifacts: async () => {
      throw new Error('EACCES: permission denied');
    },
  });
  await call(h.routes, 'GET', '/applemusic/widevine/status');
  assert.equal(h.sent[0]!.body.status, 'error');
  assert.deepEqual(h.sent[0]!.body.details, ['EACCES: permission denied']);
});

// Soloist status: the screen's job is to name the step that is missing, and a build that has
// passed its ninety days is the one people hit. Previously this probed a real binary.
test('soloist status reports a missing binary and the accounts it has', async () => {
  const sent: Sent[] = [];
  const deps = {
    configPort: {
      getConfig: () => ({
        content: { spotify: { soloist: {}, accounts: [{ id: 'rudy', user: 'rudy' }] } },
      }),
    } as unknown as ConfigPort,
    soloistAdmin: makeSoloistAdminFake({
      binaryStatus: async () => ({ present: false, executable: false, error: 'not installed' }),
      autoUpdateUrl: () => 'https://example.invalid/soloist.tgz',
    }),
    spotifyInputService: {
      soloistAccounts: async () => [{ id: 'rudy', label: 'Rudy', paired: false }],
      soloistBuildHistory: async () => ({ autoUpdate: true, activeVersion: null, builds: [] }),
    } as never,
    sendJson: (_res: ServerResponse, status: number, body: unknown) => sent.push({ status, body }),
  } as unknown as SoloistHandlerDeps;

  await handleSoloistStatus({} as ServerResponse, deps);
  assert.equal(sent[0]!.status, 200);
  assert.equal(sent[0]!.body.binary.present, false);
  assert.equal(sent[0]!.body.autoUpdates, true, 'a published build for this host means updatable');
  // An account with no pairing reads as idle rather than as absent: the store exists, nobody has
  // picked it in a Spotify app yet.
  assert.deepEqual(
    sent[0]!.body.accounts.map((a: { id: string; pairing: { state: string } }) => [a.id, a.pairing.state]),
    [['rudy', 'idle']],
  );
});

// The screen lists the versions kept here, newest first, and says when a newer one is waiting
// because automatic updates are off.
function soloistBuildHarness(history: { autoUpdate: boolean; activeVersion: string | null; builds: any[] }) {
  const sent: Sent[] = [];
  const activated: string[] = [];
  const deps = {
    configPort: {
      getConfig: () => ({ content: { spotify: { soloist: {}, accounts: [] } } }),
    } as unknown as ConfigPort,
    soloistAdmin: makeSoloistAdminFake(),
    spotifyInputService: {
      soloistAccounts: async () => [],
      soloistBuildHistory: async () => history,
      activateSoloistBuild: async (version: string) => {
        activated.push(version);
      },
    } as never,
    sendJson: (_res: ServerResponse, status: number, body: unknown) => sent.push({ status, body }),
  } as unknown as SoloistHandlerDeps;
  return { deps, sent, activated };
}

test('soloist status lists the kept versions and names a newer one that waits', async () => {
  const now = Date.now();
  const day = 24 * 3600_000;
  const h = soloistBuildHarness({
    autoUpdate: false,
    activeVersion: '1.4.0.33',
    builds: [
      { version: '1.4.0.33', installedAt: now - 40 * day, expiresAt: now + 10 * day + 1000, playedAt: now - day },
      { version: '2.0.0.10', installedAt: now - day, expiresAt: now + 89 * day + 1000 },
      { version: '2.0.0.9', installedAt: now - 5 * day, expiresAt: now + 85 * day + 1000 },
    ],
  });
  await handleSoloistStatus({} as ServerResponse, h.deps);
  const body = h.sent[0]!.body;
  assert.equal(body.autoUpdate, false);
  assert.deepEqual(body.builds.map((b: { version: string }) => b.version), ['2.0.0.10', '2.0.0.9', '1.4.0.33']);
  assert.deepEqual(body.builds.map((b: { active: boolean }) => b.active), [false, false, true]);
  assert.equal(body.builds[2].expiresInDays, 10);
  assert.equal(body.newerAvailable, '2.0.0.10');
});

test('putting a kept version to use refuses one that is not kept or has expired', async () => {
  const now = Date.now();
  const h = soloistBuildHarness({
    autoUpdate: true,
    activeVersion: '2.0.0.5',
    builds: [
      { version: '2.0.0.5', installedAt: now },
      { version: '1.4.0.33', installedAt: now, expiresAt: now - 1000 },
      { version: '2.0.0.4', installedAt: now, expiresAt: now + 1e9 },
    ],
  });
  await handleSoloistBuildActivate({} as ServerResponse, h.deps, { version: '9.9' });
  await handleSoloistBuildActivate({} as ServerResponse, h.deps, { version: '1.4.0.33' });
  await handleSoloistBuildActivate({} as ServerResponse, h.deps, { version: '2.0.0.4' });
  assert.deepEqual(h.sent.map((s) => s.status), [404, 400, 200]);
  assert.deepEqual(h.activated, ['2.0.0.4']);
});
