/**
 * Who someone is, from a name and a password: the one check behind both doors.
 *
 * The admin UI and the player sign in with the same accounts, so they are checked in one place.
 * What differs is what each does with the answer: the admin UI turns away an account that may not
 * manage the server, the player lets it listen. So this says who it is and whether they are an
 * admin, and refuses nobody for not being one.
 */
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ComponentLogger } from '@/shared/logging/logger';
import {
  MiniserverAuthClient,
  miniserverBaseUrlForLogin,
} from '@/adapters/http/adminApi/auth/miniserverAuthClient';
import { MINISERVER_ADMIN_PERMISSION, MiniserverAuthError } from '@/adapters/http/adminApi/auth/types';
import { rememberLoxoneUser, verifyUser } from '@/application/auth/localUsers';

export type SignInDeps = {
  configPort: ConfigPort;
  miniserverAuthClient: MiniserverAuthClient;
  log: ComponentLogger;
};

export type SignedIn = {
  ok: true;
  username: string;
  admin: boolean;
  /** `local` when the user store vouched for it, `miniserver` when the Miniserver did. */
  source: 'local' | 'miniserver';
  /** The rights on the Miniserver's token; null when it did not say or was not asked. */
  tokenRights: number | null;
};

export type SignInRefused = {
  ok: false;
  status: number;
  error: string;
  miniserverHost?: string;
  message?: string;
};

export async function checkCredentials(
  deps: SignInDeps,
  username: string,
  password: string,
): Promise<SignedIn | SignInRefused> {
  const cfg = deps.configPort.getConfig();

  // Server-local accounts first. They are the only way in for a standalone deployment, and in
  // integrated mode they work alongside Miniserver users.
  //
  // An account recorded from a Miniserver login is not one of them while there is a Miniserver
  // to ask: that one decides, or a removed admin would keep getting in on our own copy of the
  // password. The copy only counts when the Miniserver does not answer; see the catch below.
  const localUser = verifyUser(deps.configPort, username, password);
  const miniserverBaseUrl = cfg.system.audioserver.loxoneEnabled ? miniserverBaseUrlForLogin(cfg) : '';
  const recorded = localUser?.source === 'loxone' && miniserverBaseUrl !== '';
  if (localUser && !recorded) {
    return { ok: true, username, admin: localUser.admin === true, source: 'local', tokenRights: null };
  }

  // No local match. Miniserver credentials are only an alternate login when Loxone is connected;
  // otherwise this is simply a bad local login.
  if (!cfg.system.audioserver.loxoneEnabled) {
    return { ok: false, status: 401, error: 'invalid-credentials' };
  }
  if (!miniserverBaseUrl) {
    return { ok: false, status: 409, error: 'miniserver-not-configured' };
  }

  try {
    const { tokenRights } = await deps.miniserverAuthClient.verifyCredentials(miniserverBaseUrl, username, password);
    // A token that does not say its rights is taken as an admin's, as the admin UI always has.
    const admin = tokenRights === null || (tokenRights & MINISERVER_ADMIN_PERMISSION) !== 0;

    // This is the only moment the server holds a Miniserver password in the clear — the
    // Miniserver itself keeps a salted hash and can never hand it back. Recording it (encrypted)
    // is what lets this Loxone account be used from a Subsonic client afterwards, including the
    // salted-token form that most apps default to and that cannot be delegated to the Miniserver.
    try {
      const outcome = await rememberLoxoneUser(deps.configPort, username, password, {
        admin,
        verifiedAt: new Date().toISOString(),
      });
      if (outcome !== 'unchanged') {
        deps.log.info('recorded miniserver account in the user store', { username, outcome });
      }
    } catch (storeError) {
      // Never fail a valid login over bookkeeping.
      deps.log.warn('could not record miniserver account', {
        username,
        message: storeError instanceof Error ? storeError.message : String(storeError),
      });
    }
    return { ok: true, username, admin, source: 'miniserver', tokenRights };
  } catch (err) {
    const unreachable = !(err instanceof MiniserverAuthError) || err.code === 'miniserver-unreachable';
    if (recorded && localUser && unreachable) {
      // Without this nobody could sign in while the Miniserver is down.
      deps.log.warn('miniserver does not answer; let in on the recorded account', { username });
      return { ok: true, username, admin: localUser.admin === true, source: 'local', tokenRights: null };
    }
    if (err instanceof MiniserverAuthError) {
      deps.log.warn('miniserver auth failed', { code: err.code, message: err.message, username, miniserverBaseUrl });
      if (err.code === 'invalid-credentials') {
        return { ok: false, status: 401, error: err.code };
      }
      if (err.code === 'insufficient-permissions') {
        return { ok: false, status: 403, error: err.code };
      }
      if (err.code === 'miniserver-not-configured') {
        return { ok: false, status: 409, error: err.code };
      }
      return { ok: false, status: 502, error: err.code, miniserverHost: miniserverBaseUrl, message: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    deps.log.warn('miniserver auth failed', { message, username });
    return { ok: false, status: 502, error: 'miniserver-unreachable', miniserverHost: miniserverBaseUrl };
  }
}
