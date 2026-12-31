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
 *
 * A new server has no door yet: while nobody has set it up, the session says so (`setup`), and the
 * player opens on its first run. Setting up is managing the server, so it goes through the admin
 * API like the rest of that, which is open while there is nobody to sign in.
 */
import type { IncomingMessage } from 'node:http';
import type { AdminSessionStore } from '@/adapters/http/adminApi/auth/adminSessionStore';
import { checkCredentials, type SignInDeps } from '@/adapters/http/adminApi/auth/signIn';
import { ADMIN_RIGHTS_MS, type AdminServerSession } from '@/adapters/http/adminApi/auth/types';
import { hasAdminUser, isAdminLoginRequired } from '@/application/auth/localUsers';
import { roomOwner } from '@/domain/config/roomOwner';
import type { ApiPaired, ApiSession, ApiSetup } from '@/domain/zones/apiTypes';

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
      const setup = this.firstRun();
      const paired = setup ? null : this.justPaired();
      const loxone = this.deps.configPort.getConfig().system?.audioserver?.loxoneEnabled === true;
      return {
        status: 200,
        body: {
          required,
          signedIn: false,
          ...(setup ? { setup } : {}),
          ...(paired ? { paired } : {}),
          ...(loxone ? { loxone: true } : {}),
          roomsFrom: roomOwner(this.deps.configPort.getConfig()),
        } satisfies ApiSession,
      };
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

  /**
   * What a new server still has to be told, or null once it is set up. Set up is an admin account,
   * the setup marked done, or a Miniserver paired whose users sign in: the admin UI's first run
   * ends at the same three.
   */
  private firstRun(): ApiSetup | null {
    const config = this.deps.configPort;
    const audioserver = config.getConfig().system?.audioserver;
    if (audioserver?.setupComplete === true || hasAdminUser(config)) {
      return null;
    }
    if (audioserver?.paired === true && isAdminLoginRequired(config)) {
      return null;
    }
    return {
      loxone: audioserver?.loxoneEnabled === true,
      serial: (audioserver?.macId ?? '').replace(/[^a-fA-F0-9]/g, '').toUpperCase(),
      ...(roomOwner(config.getConfig()) === 'homeassistant'
        ? { homeAssistant: { rooms: (config.getConfig().zones ?? []).filter((zone) => zone.homeAssistantArea).length } }
        : {}),
    };
  }

  /**
   * A Miniserver paired and none of its admins signed in yet: its rooms by device, for the first
   * run to show them as they came in. The first run ends with one of them signing in, who is
   * recorded, and from then on the server is simply set up. A user who may only listen does not
   * end it: the server would be left without anyone to manage it.
   */
  private justPaired(): ApiPaired | null {
    const cfg = this.deps.configPort.getConfig();
    const audioserver = cfg.system?.audioserver;
    if (audioserver?.loxoneEnabled !== true || audioserver.paired !== true || hasAdminUser(this.deps.configPort)) {
      return null;
    }
    const hex = (serial: string | undefined): string => (serial ?? '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
    const base = hex(audioserver.macId);
    if (!base) return null;
    const zones = cfg.zones ?? [];
    const on = (serial: string): number[] =>
      zones
        .filter((zone) => hex(zone.sourceSerial) === serial)
        .map((zone) => zone.id)
        .sort((a, b) => a - b);
    // An extension's place is its serial counted up from the server's, which is also its order.
    const place = (serial: string): number => parseInt(serial, 16) - parseInt(base, 16);
    const extensions = (audioserver.extensions ?? [])
      .map((extension) => ({ serial: hex(extension.mac), name: extension.name?.trim() ?? '' }))
      .filter((extension) => extension.serial && extension.serial !== base)
      .sort((a, b) => place(a.serial) - place(b.serial));
    return {
      devices: [
        { serial: base, name: 'AudioServer', extension: false, rooms: on(base) },
        ...extensions.map((extension) => ({
          serial: extension.serial,
          name: extension.name || `Extension ${place(extension.serial)}`,
          extension: true,
          rooms: on(extension.serial),
        })),
      ],
    };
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
      roomsFrom: roomOwner(this.deps.configPort.getConfig()),
    };
  }
}
