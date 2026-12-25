import { createHash } from 'node:crypto';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { MiniserverAuthClient } from '@/adapters/http/adminApi/auth/miniserverAuthClient';
import {
  MiniserverCredentialCheck,
  loxoneUnavailableReason,
  type LoxoneUnavailableReason,
} from '@/adapters/http/adminApi/auth/miniserverCredentialCheck';
import { SubsonicError, SubsonicErrorCode } from '@/adapters/subsonic/subsonicResponse';
import {
  constantTimeEquals,
  hasUsers,
  rememberLoxoneUser,
  storedPassword,
  verifyUser,
} from '@/application/auth/localUsers';

export type SubsonicCredentials =
  | { kind: 'password'; username: string; password: string }
  | { kind: 'token'; username: string; token: string; salt: string };

/** Which mechanisms can currently verify a Subsonic login. */
export type AuthAvailability = {
  /** Local username+password are configured. */
  local: boolean;
  /** Miniserver verification is possible (integrated mode, paired, reachable config). */
  loxone: boolean;
  /** Why Loxone auth is unavailable, for the admin UI to explain. */
  loxoneUnavailableReason: LoxoneUnavailableReason;
};

/**
 * Resolves who is allowed to use the Subsonic API.
 *
 * Two credential sources, and which apply depends on the deployment mode:
 *
 *   - **Loxone-integrated** — Miniserver accounts are the primary identity, so
 *     household members log in with the account they already have. Local
 *     credentials are an *optional* extra, not a requirement.
 *   - **Standalone** — there is no Miniserver, so local credentials are the only
 *     option and are mandatory.
 *
 * Any Miniserver user is accepted, not just admins: this gates content, and
 * requiring admin rights would mean one account for the whole household.
 *
 * The catch is Subsonic's salted-token form (`t`+`s`), which hands us only
 * `md5(password + salt)`. The Miniserver's own scheme also needs the plaintext
 * to build its auth hash, so a token login can never be delegated — it is
 * answerable only from local credentials. That is exactly the situation Subsonic
 * error 41 exists for, so token logins that can only be served by the Miniserver
 * get that code with an actionable message.
 *
 * A Miniserver account whose password was recorded at an earlier login can use
 * the token form, but the record does not vouch for the account: the Miniserver
 * is asked again whether that password still holds. Otherwise a removed user or
 * an old password would keep working here for good.
 */
export class SubsonicAuthenticator {
  private readonly log = createLogger('Subsonic', 'Auth');
  private readonly miniserver: MiniserverCredentialCheck;

  constructor(
    private readonly config: ConfigPort,
    client?: MiniserverAuthClient,
  ) {
    this.miniserver = new MiniserverCredentialCheck(config, this.log, client);
  }

  /** Which mechanisms are usable right now, for validation and the admin UI. */
  public availability(): AuthAvailability {
    const reason = loxoneUnavailableReason(this.config.getConfig());
    return {
      local: hasUsers(this.config),
      loxone: reason === null,
      loxoneUnavailableReason: reason,
    };
  }

  /**
   * Verify a request's credentials, throwing a {@link SubsonicError} that maps
   * onto the protocol's own fault codes when they do not check out.
   */
  public async authenticate(params: URLSearchParams): Promise<void> {
    const availability = this.availability();
    if (!availability.local && !availability.loxone) {
      throw new SubsonicError(
        SubsonicErrorCode.NotAuthorized,
        'Subsonic API has no usable credentials configured',
      );
    }

    const credentials = readCredentials(params);
    const client = params.get('c') ?? 'unknown';

    // Local first: it is free, and it is the only path that can answer a token
    // login. A local mismatch still falls through to the Miniserver, because a
    // Loxone account may legitimately share the username.
    if (availability.local && this.matchesLocal(credentials)) {
      if (!(await this.miniserver.recordStillHolds(credentials.username))) {
        this.reject(credentials, client, 'miniserver-revoked');
        throw new SubsonicError(SubsonicErrorCode.WrongCredentials, 'Wrong username or password');
      }
      this.log.debug('login accepted', { username: credentials.username, via: 'local', client });
      return;
    }

    if (!availability.loxone) {
      this.reject(credentials, client, 'local-mismatch');
      throw new SubsonicError(SubsonicErrorCode.WrongCredentials, 'Wrong username or password');
    }

    if (credentials.kind === 'token') {
      // Nothing to delegate: we hold a digest, and the Miniserver needs the
      // plaintext. Code 41 is the protocol's own way of saying this.
      this.reject(credentials, client, 'token-not-delegatable');
      throw new SubsonicError(
        SubsonicErrorCode.TokenAuthNotSupported,
        'Token authentication cannot be verified against the Miniserver. ' +
          'Enable plaintext (legacy) authentication in your client, or configure a local Subsonic password.',
      );
    }

    const verdict = await this.miniserver.verify(credentials.username, credentials.password);
    if (verdict !== 'accepted') {
      this.reject(credentials, client, 'miniserver-rejected');
      throw new SubsonicError(SubsonicErrorCode.WrongCredentials, 'Wrong username or password');
    }
    this.log.debug('login accepted', { username: credentials.username, via: 'miniserver', client });

    // A verified plaintext login is the only chance to capture this password.
    // Recording it lets the same account work from a salted-token client next
    // time, without another plaintext round.
    void this.rememberVerifiedAccount(credentials.username, credentials.password);
  }

  /**
   * Record a rejected login. Logged at info because this is the one thing an
   * operator needs when "the app will not connect": which account, which
   * credential form the client chose, and why it was refused. Never logs the
   * credential itself.
   */
  private reject(
    credentials: SubsonicCredentials,
    client: string,
    reason: 'local-mismatch' | 'token-not-delegatable' | 'miniserver-rejected' | 'miniserver-revoked',
  ): void {
    this.log.info('login rejected', {
      username: credentials.username,
      form: credentials.kind === 'token' ? 'salted-token' : 'password',
      client,
      reason,
    });
  }

  private matchesLocal(credentials: SubsonicCredentials): boolean {
    if (credentials.kind === 'password') {
      return verifyUser(this.config, credentials.username, credentials.password) !== null;
    }
    // Salted token: recompute the digest over the stored password. This is the
    // only credential form that cannot be delegated to the Miniserver, so a
    // server-local account is what makes it work at all.
    const password = storedPassword(this.config, credentials.username);
    if (!password) {
      return false;
    }
    const expected = createHash('md5').update(`${password}${credentials.salt}`).digest('hex');
    return constantTimeEquals(credentials.token.toLowerCase(), expected);
  }

  private async rememberVerifiedAccount(username: string, password: string): Promise<void> {
    try {
      const outcome = await rememberLoxoneUser(this.config, username, password, {
        verifiedAt: new Date().toISOString(),
      });
      if (outcome === 'created' || outcome === 'refreshed') {
        this.log.info('recorded miniserver account in the user store', { username, outcome });
      }
    } catch (error) {
      // Bookkeeping must never turn a valid login into a failure.
      this.log.warn('could not record miniserver account', {
        username,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Whether an account that signed in before may still come in; one that is gone or revoked may not. */
  public async stillHolds(username: string): Promise<boolean> {
    return this.miniserver.recordStillHolds(username);
  }

  /** Drop cached verifications, e.g. after the Miniserver config changed. */
  public invalidate(): void {
    this.miniserver.invalidate();
  }
}

/**
 * Read the credentials out of a request. Subsonic allows plaintext `p`, the
 * hex-encoded `p=enc:<hex>` (obfuscation, not encryption) and the salted token
 * pair `t`+`s`; clients differ in which they send.
 */
export function readCredentials(params: URLSearchParams): SubsonicCredentials {
  const username = (params.get('u') ?? '').trim();
  if (!username) {
    throw new SubsonicError(SubsonicErrorCode.MissingParameter, 'Required parameter u is missing');
  }

  const token = params.get('t');
  const salt = params.get('s');
  if (token && salt) {
    return { kind: 'token', username, token, salt };
  }

  const supplied = params.get('p');
  if (supplied === null) {
    throw new SubsonicError(SubsonicErrorCode.MissingParameter, 'Required parameter p is missing');
  }
  const password = supplied.startsWith('enc:')
    ? Buffer.from(supplied.slice('enc:'.length), 'hex').toString('utf8')
    : supplied;
  return { kind: 'password', username, password };
}
