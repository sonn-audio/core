export type AdminServerSession = {
  id: string;
  username: string;
  createdAt: number;
  expiresAt: number;
  /**
   * A listening session: the player's, long and renewed by use. Absent on an admin UI session,
   * which is short and admin by definition.
   */
  kind?: 'listen';
  /** On a listening session: whether the account may manage the server. */
  admin?: boolean;
  /** On a listening session: when its password was last given. Its admin rights run from here. */
  confirmedAt?: number;
};

export type HashAlgorithm = 'SHA1' | 'SHA256';

export const AUTH_COOKIE_NAME = 'lox_admin_session';
export const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
/** The player's cookie: its own, so signing in to one UI never signs the other out. */
export const LISTEN_COOKIE_NAME = 'sonn_session';
/** How long a listening session lasts unused; every day it is used starts this again. */
export const LISTEN_TTL_MS = 1000 * 60 * 60 * 24 * 180;
/** How long a listening session may manage the server after its password was given. */
export const ADMIN_RIGHTS_MS = SESSION_TTL_MS;
export const MINISERVER_ADMIN_PERMISSION = 1;

export type MiniserverAuthErrorCode =
  | 'invalid-credentials'
  | 'insufficient-permissions'
  | 'miniserver-unreachable'
  | 'miniserver-protocol'
  | 'miniserver-not-configured';

export class MiniserverAuthError extends Error {
  constructor(
    public readonly code: MiniserverAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MiniserverAuthError';
  }
}
