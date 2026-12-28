import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dataDir } from '@/shared/paths';
import {
  ADMIN_RIGHTS_MS,
  AUTH_COOKIE_NAME,
  LISTEN_COOKIE_NAME,
  LISTEN_TTL_MS,
  SESSION_TTL_MS,
  type AdminServerSession,
} from '@/adapters/http/adminApi/auth/types';

/** A listening session in use is renewed at most this often, so a busy player does not write the file all day. */
const RENEW_STEP_MS = 1000 * 60 * 60 * 24;

// Sessions live next to the config so they survive a server restart — otherwise
// every restart would force a re-login. Random 32-byte ids, same trust level as
// the config file (a LAN admin tool); expired entries are pruned on load.
const SESSIONS_PATH = dataDir('sessions.json');

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const cookies: Record<string, string> = {};
  for (const entry of raw.split(';')) {
    const [key, ...rest] = entry.split('=');
    const name = key?.trim();
    if (!name) continue;
    const value = rest.join('=').trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/**
 * The session id, from either the `Authorization: Bearer <id>` header or the auth cookie.
 *
 * The cookie is HttpOnly + SameSite=Lax — secure for same-origin use, but a Lax cookie is not sent
 * on cross-site fetch/XHR, so the admin UI of one audioserver cannot call a peer's /admin/api with
 * it. The bearer token (the same session id, returned in the login response body) carries the
 * session cross-origin instead. Same-origin requests keep using the cookie; only cross-server
 * switching needs the token. Header takes precedence so an explicit token always wins.
 */
export function extractSessionId(req: IncomingMessage): string | undefined {
  return extractSessionIds(req)[0];
}

/**
 * Every session id the request brings, the explicit ones first.
 *
 * A browser can hold both cookies at once, the admin UI's and the player's, and one of them may
 * have run out while the other has not; so each is tried, not only the first.
 */
export function extractSessionIds(req: IncomingMessage): string[] {
  const ids: string[] = [];
  const auth = req.headers.authorization;
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      ids.push(match[1].trim());
    }
  }
  // EventSource/WebSocket can't set headers, so cross-origin streams pass the token as a query
  // param. (It can end up in access logs — acceptable for the LAN admin tool, stream-only use.)
  if (req.url) {
    const q = req.url.indexOf('?');
    if (q >= 0) {
      const token = new URLSearchParams(req.url.slice(q + 1)).get('token');
      if (token?.trim()) {
        ids.push(token.trim());
      }
    }
  }
  const cookies = parseCookies(req);
  for (const name of [AUTH_COOKIE_NAME, LISTEN_COOKIE_NAME]) {
    const value = cookies[name];
    if (value) {
      ids.push(value);
    }
  }
  return ids;
}

export class AdminSessionStore {
  private readonly sessions = new Map<string, AdminServerSession>();

  constructor() {
    this.load();
  }

  /** Best-effort load of persisted sessions, pruning any that already expired. */
  private load(): void {
    try {
      const raw = readFileSync(SESSIONS_PATH, 'utf8');
      const parsed = JSON.parse(raw) as AdminServerSession[];
      const now = Date.now();
      if (Array.isArray(parsed)) {
        for (const s of parsed) {
          if (s && typeof s.id === 'string' && typeof s.expiresAt === 'number' && s.expiresAt > now) {
            this.sessions.set(s.id, s);
          }
        }
      }
    } catch {
      // No file yet / unreadable / malformed → start with no sessions.
    }
  }

  /** Best-effort persist so a restart doesn't invalidate active sessions. */
  private persist(): void {
    try {
      writeFileSync(SESSIONS_PATH, JSON.stringify([...this.sessions.values()]));
    } catch {
      // Non-fatal: a login still works this run, it just won't survive a restart.
    }
  }

  /**
   * Ends every session, the admin UI's and the players' alike: for a server whose accounts are gone,
   * so that nobody is still somebody on it. Their cookies stay in the browsers, and open nothing.
   */
  public clearAll(): void {
    this.sessions.clear();
    this.persist();
  }

  public cleanupExpired(now = Date.now()): void {
    let changed = false;
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** The session behind an id, or null when there is none or it has run out. */
  private live(id: string, now: number): AdminServerSession | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(id);
      this.persist();
      return null;
    }
    return session;
  }

  /**
   * A session that may manage the server: an admin UI session, or a listening session of an admin
   * whose password was given within `ADMIN_RIGHTS_MS`. The second is answered with `expiresAt` set to
   * where those rights end, because that is what a caller of the admin API has to go by.
   */
  public getFromRequest(req: IncomingMessage): AdminServerSession | null {
    this.cleanupExpired();
    const now = Date.now();
    for (const id of extractSessionIds(req)) {
      const session = this.live(id, now);
      if (!session) continue;
      if (session.kind !== 'listen') return session;
      const until = (session.confirmedAt ?? 0) + ADMIN_RIGHTS_MS;
      if (session.admin === true && until > now) {
        return { ...session, expiresAt: until };
      }
    }
    return null;
  }

  /**
   * Any session at all, for what only needs to know who is listening. A listening session in use
   * is renewed here, so a player opened now and then stays signed in.
   */
  public getListenerFromRequest(req: IncomingMessage): AdminServerSession | null {
    this.cleanupExpired();
    const now = Date.now();
    for (const id of extractSessionIds(req)) {
      const session = this.live(id, now);
      if (!session) continue;
      if (session.kind === 'listen' && session.expiresAt - now < LISTEN_TTL_MS - RENEW_STEP_MS) {
        session.expiresAt = now + LISTEN_TTL_MS;
        this.persist();
      }
      return session;
    }
    return null;
  }

  public create(username: string): AdminServerSession {
    this.cleanupExpired();
    const now = Date.now();
    const session: AdminServerSession = {
      id: randomBytes(32).toString('hex'),
      username,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(session.id, session);
    this.persist();
    return session;
  }

  /** A listening session; its password was given just now, so an admin's rights start now too. */
  public createListening(username: string, admin: boolean): AdminServerSession {
    this.cleanupExpired();
    const now = Date.now();
    const session: AdminServerSession = {
      id: randomBytes(32).toString('hex'),
      username,
      createdAt: now,
      expiresAt: now + LISTEN_TTL_MS,
      kind: 'listen',
      admin,
      confirmedAt: now,
    };
    this.sessions.set(session.id, session);
    this.persist();
    return session;
  }

  /** Ends the listening session the request brings, and leaves an admin UI session alone. */
  public clearListenerFromRequest(req: IncomingMessage): void {
    let changed = false;
    for (const id of extractSessionIds(req)) {
      if (this.sessions.get(id)?.kind === 'listen') {
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  public clearFromRequest(req: IncomingMessage): void {
    const sessionId = extractSessionId(req);
    if (!sessionId) return;
    if (this.sessions.delete(sessionId)) this.persist();
  }

  public buildCookie(req: IncomingMessage, session: AdminServerSession): string {
    const parts = [
      `${AUTH_COOKIE_NAME}=${encodeURIComponent(session.id)}`,
      'Path=/admin/api',
      'HttpOnly',
      'SameSite=Lax',
    ];
    if ((req.socket as { encrypted?: boolean }).encrypted) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  /**
   * The player's cookie. On the whole server rather than `/admin/api`, because the player speaks
   * `/api/v1`, and with an age, because a listening session has to outlive the browser closing.
   */
  public buildListenCookie(req: IncomingMessage, session: AdminServerSession): string {
    const parts = [
      `${LISTEN_COOKIE_NAME}=${encodeURIComponent(session.id)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000))}`,
    ];
    if ((req.socket as { encrypted?: boolean }).encrypted) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  public buildExpiredListenCookie(req: IncomingMessage): string {
    const parts = [`${LISTEN_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
    if ((req.socket as { encrypted?: boolean }).encrypted) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  public buildExpiredCookie(req: IncomingMessage): string {
    const parts = [
      `${AUTH_COOKIE_NAME}=`,
      'Path=/admin/api',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if ((req.socket as { encrypted?: boolean }).encrypted) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }
}

export function isPublicAdminApiRoute(pathname: string, method: string): boolean {
  if (method === 'OPTIONS') return true;
  if (pathname === '/info' && method === 'GET') return true;
  // Self-guarding: refuses once an admin exists, so it can only bootstrap the first.
  if (pathname === '/auth/setup' && method === 'POST') return true;
  if (pathname === '/auth/login' && method === 'POST') return true;
  if (pathname === '/auth/logout' && method === 'POST') return true;
  if (pathname === '/auth/me' && method === 'GET') return true;
  if (/^\/spotify\/auth\/callback/.test(pathname)) return true;
  // Read-only list of peer audioservers (LAN-local, low-sensitivity) — the
  // player reads this to discover/switch servers without an admin login.
  if (pathname === '/audioservers' && method === 'GET') return true;
  return false;
}
