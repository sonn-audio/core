/**
 * Signing in to listen: the player's door.
 *
 * The same accounts as the admin UI, checked by the same `checkCredentials`, but every one of them
 * may listen: a Loxone user without admin rights and a stream-only account included. What an
 * account may do besides is in the session (`admin`, and until when), so the player can open its
 * back room to an admin and keep it shut for everyone else.
 *
 * The session is long and renewed by use, because a player has to be there when someone wants
 * music, not after a password. Managing the server is not: an admin's rights in a listening
 * session last `ADMIN_RIGHTS_MS` from the moment the password was given, as an admin UI session does.
 *
 * The music itself is not behind this. `/api/v1` answers without a session, as it always has;
 * this is the player's door, not the house's lock.
 */
import type { IncomingMessage } from 'node:http';
import type { AdminSessionStore } from '@/adapters/http/adminApi/auth/adminSessionStore';
import { checkCredentials, type SignInDeps } from '@/adapters/http/adminApi/auth/signIn';
import { ADMIN_RIGHTS_MS, type AdminServerSession } from '@/adapters/http/adminApi/auth/types';
import { isAdminLoginRequired } from '@/application/auth/localUsers';
import type { ApiSession } from '@/domain/zones/apiTypes';

/** What a route sends: a status, a body, and the cookie to set with it, if any. */
export type SignInAnswer = {
  status: number;
  body: unknown;
  cookie?: string;
};

export class SignInService {
  public constructor(private readonly deps: SignInDeps & { sessionStore: AdminSessionStore }) {}

  /** Who this is, and whether the player has to ask. A listening session in use is renewed. */
  public session(req: IncomingMessage): SignInAnswer {
    const required = isAdminLoginRequired(this.deps.configPort);
    const session = this.deps.sessionStore.getListenerFromRequest(req);
    if (!session) {
      return { status: 200, body: { required, signedIn: false } satisfies ApiSession };
    }
    return {
      status: 200,
      body: this.describe(session, required),
      // The cookie again, with its age counted from now: renewing the session on the server alone
      // would leave the browser to throw the cookie away on the date it was first given.
      ...(session.kind === 'listen' ? { cookie: this.deps.sessionStore.buildListenCookie(req, session) } : {}),
    };
  }

  public async signIn(req: IncomingMessage, body: Record<string, unknown>): Promise<SignInAnswer> {
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password) {
      return { status: 400, body: { error: 'invalid-auth-payload' } };
    }
    const result = await checkCredentials(this.deps, username, password);
    if (!result.ok) {
      return {
        status: result.status,
        body: { error: result.error, ...(result.miniserverHost !== undefined ? { miniserverHost: result.miniserverHost } : {}) },
      };
    }
    const session = this.deps.sessionStore.createListening(result.username, result.admin);
    return {
      status: 200,
      body: {
        ...this.describe(session, isAdminLoginRequired(this.deps.configPort)),
        // The session id, for a client that cannot keep a cookie: sent as `Authorization: Bearer`.
        token: session.id,
      },
      cookie: this.deps.sessionStore.buildListenCookie(req, session),
    };
  }

  public signOut(req: IncomingMessage): SignInAnswer {
    this.deps.sessionStore.clearListenerFromRequest(req);
    return { status: 204, body: null, cookie: this.deps.sessionStore.buildExpiredListenCookie(req) };
  }

  private describe(session: AdminServerSession, required: boolean): ApiSession {
    // An admin UI session is an admin's for as long as it lasts; a listening one is an admin's
    // account always, with the rights to manage for a while after its password was given.
    const listening = session.kind === 'listen';
    const admin = listening ? session.admin === true : true;
    const until = listening ? (session.confirmedAt ?? 0) + ADMIN_RIGHTS_MS : session.expiresAt;
    return {
      required,
      signedIn: true,
      username: session.username,
      admin,
      adminUntil: admin && until > Date.now() ? new Date(until).toISOString() : null,
    };
  }
}
