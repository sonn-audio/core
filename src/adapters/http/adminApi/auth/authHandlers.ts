import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import type { AdminSessionStore } from '@/adapters/http/adminApi/auth/adminSessionStore';
import type { MiniserverAuthClient } from '@/adapters/http/adminApi/auth/miniserverAuthClient';
import { checkCredentials } from '@/adapters/http/adminApi/auth/signIn';
import { hasAdminUser, isAdminLoginRequired, saveUser } from '@/application/auth/localUsers';

/** Same constraint the users API applies — the name travels in URLs/Subsonic queries. */
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_CREDENTIAL_LENGTH = 256;

export type AuthHandlerDeps = {
  configPort: ConfigPort;
  sessionStore: AdminSessionStore;
  miniserverAuthClient: MiniserverAuthClient;
  log: ComponentLogger;
  readJsonBody: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
};

export function buildAuthRoutes(deps: AuthHandlerDeps): Route[] {
  return [
    {
      method: 'POST',
      pattern: /^\/auth\/setup$/,
      handler: async (req, res) => handleAuthSetup(req, res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/auth\/login$/,
      handler: async (req, res) => handleAuthLogin(req, res, deps),
    },
    {
      method: 'GET',
      pattern: /^\/auth\/me$/,
      handler: async (req, res) => handleAuthMe(req, res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/auth\/logout$/,
      handler: async (req, res) => handleAuthLogout(req, res, deps),
    },
  ];
}

// First-run: create the local admin account and finish setup, in one step. Public
// (see isPublicAdminApiRoute) but self-guarding — it refuses once an admin exists,
// so it can only ever bootstrap the very first account. Logs the new admin straight
// in so the welcome screen lands in the shell without a separate login round-trip.
//
// A server that asks for a login without having an admin account, because its Loxone users
// sign in, is not a fresh box either: there the first account is made by someone signed in.
// Without that check anyone on the network could make themselves admin of a paired server.
async function handleAuthSetup(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthHandlerDeps,
): Promise<void> {
  if (hasAdminUser(deps.configPort)) {
    deps.sendJson(res, 409, { error: 'already-set-up' });
    return;
  }
  if (isAdminLoginRequired(deps.configPort) && !deps.sessionStore.getFromRequest(req)) {
    deps.sendJson(res, 401, { error: 'auth-required' });
    return;
  }
  const body = (await deps.readJsonBody(req, res)) as { username?: string; password?: string } | null;
  if (res.writableEnded) return;

  const username = body?.username?.trim() ?? '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!USERNAME_PATTERN.test(username)) {
    deps.sendJson(res, 400, { error: 'invalid-username' });
    return;
  }
  if (!password || password.length > MAX_CREDENTIAL_LENGTH) {
    deps.sendJson(res, 400, { error: 'invalid-password' });
    return;
  }

  await saveUser(deps.configPort, { username, password, admin: true, source: 'local' });
  await deps.configPort.updateConfig((cfg) => {
    cfg.system.audioserver.setupComplete = true;
  });

  const session = deps.sessionStore.create(username);
  res.setHeader('Set-Cookie', deps.sessionStore.buildCookie(req, session));
  deps.sendJson(res, 200, {
    ok: true,
    username,
    source: 'local',
    tokenRights: null,
    loginAt: session.createdAt,
    expiresAt: session.expiresAt,
    token: session.id,
  });
}

async function handleAuthLogin(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as { username?: string; password?: string } | null;
  if (res.writableEnded) return;

  const username = body?.username?.trim() ?? '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!username || !password) {
    deps.sendJson(res, 400, { error: 'invalid-auth-payload' });
    return;
  }

  // Only admin accounts may reach the admin UI: a stream-only account exists for the Subsonic
  // API and a Loxone user without admin rights for listening, and neither may become a
  // configuration login. Who someone is is decided in `checkCredentials`, shared with the player.
  const result = await checkCredentials(deps, username, password);
  if (!result.ok) {
    deps.sendJson(res, result.status, {
      error: result.error,
      ...(result.miniserverHost !== undefined ? { miniserverHost: result.miniserverHost } : {}),
      ...(result.message !== undefined ? { message: result.message } : {}),
    });
    return;
  }
  if (!result.admin) {
    deps.log.warn('login refused: not an admin account', { username, source: result.source });
    deps.sendJson(res, 403, { error: 'insufficient-permissions' });
    return;
  }
  if (result.source === 'local') {
    signInFromStore(req, res, deps, username);
    return;
  }
  const session = deps.sessionStore.create(username);
  res.setHeader('Set-Cookie', deps.sessionStore.buildCookie(req, session));
  deps.sendJson(res, 200, {
    ok: true,
    username,
    tokenRights: result.tokenRights,
    loginAt: session.createdAt,
    expiresAt: session.expiresAt,
    // Same session id as the cookie, exposed so the admin UI can authenticate cross-origin
    // (Authorization: Bearer) when switching to a peer audioserver. Same-origin keeps the cookie.
    token: session.id,
  });
}

/** Open a session for an account the user store vouches for. */
function signInFromStore(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthHandlerDeps,
  username: string,
): void {
  const session = deps.sessionStore.create(username);
  res.setHeader('Set-Cookie', deps.sessionStore.buildCookie(req, session));
  deps.sendJson(res, 200, {
    ok: true,
    username,
    source: 'local',
    tokenRights: null,
    loginAt: session.createdAt,
    expiresAt: session.expiresAt,
    token: session.id,
  });
}

async function handleAuthMe(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthHandlerDeps,
): Promise<void> {
  const session = deps.sessionStore.getFromRequest(req);
  if (!session) {
    deps.sendJson(res, 401, { error: 'auth-required' });
    return;
  }
  deps.sendJson(res, 200, { ok: true, username: session.username, loginAt: session.createdAt, expiresAt: session.expiresAt });
}

async function handleAuthLogout(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthHandlerDeps,
): Promise<void> {
  deps.sessionStore.clearFromRequest(req);
  res.setHeader('Set-Cookie', deps.sessionStore.buildExpiredCookie(req));
  deps.sendJson(res, 204, {});
}
