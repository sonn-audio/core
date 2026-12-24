import { createHash } from 'node:crypto';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { AudioServerConfig } from '@/domain/config/types';
import {
  MiniserverAuthClient,
  readMiniserverBaseUrlFromConfig,
} from '@/adapters/http/adminApi/auth/miniserverAuthClient';
import { MiniserverAuthError } from '@/adapters/http/adminApi/auth/types';
import { findUser, storedPassword } from '@/application/auth/localUsers';

/**
 * How long a verified Miniserver credential stays good.
 *
 * Subsonic and WebDAV are sessionless: every single request carries credentials,
 * and a library scan or a folder listing is many requests. Each Miniserver verification
 * costs three round-trips, so without this cache one scan would turn into a
 * sustained hammering of the Miniserver.
 */
const POSITIVE_TTL_MS = 5 * 60 * 1000;

/**
 * Failures are cached too, briefly. A client configured with a stale password
 * retries on every request; without this each retry would cost three more
 * Miniserver calls.
 */
const NEGATIVE_TTL_MS = 30 * 1000;

/**
 * How long a recorded Miniserver account is let in on our own copy of its password after the
 * Miniserver could not be reached, before it is asked again. Without this every request during
 * an outage would wait for its own timeout.
 */
const UNREACHABLE_GRACE_MS = 30 * 1000;

/** Bound on the cache, so a hostile caller cannot grow it without limit. */
const MAX_CACHE_ENTRIES = 256;

/** What the Miniserver says of a credential; `unreachable` is no answer at all. */
export type MiniserverVerdict = 'accepted' | 'rejected' | 'unreachable';

/** Why the Miniserver cannot vouch for anyone right now, or null when it can. */
export type LoxoneUnavailableReason = 'standalone' | 'not-paired' | 'no-miniserver' | null;

export function loxoneUnavailableReason(cfg: AudioServerConfig): LoxoneUnavailableReason {
  const audioserver = cfg.system?.audioserver;
  if (audioserver?.mode === 'standalone') {
    return 'standalone';
  }
  if (!audioserver?.paired) {
    // Not paired yet: the Miniserver cannot vouch for anyone.
    return 'not-paired';
  }
  if (!readMiniserverBaseUrlFromConfig(cfg)) {
    return 'no-miniserver';
  }
  return null;
}

/**
 * Asks the Miniserver whether a login holds, for the surfaces that send one with every request.
 * What it answers is kept for a while, so a burst of requests costs one question.
 */
export class MiniserverCredentialCheck {
  private readonly cache = new Map<string, { ok: boolean; expiresAt: number }>();
  /** Checks under way, so a burst of requests asks the Miniserver once. */
  private readonly inflight = new Map<string, Promise<MiniserverVerdict>>();
  /** Recorded accounts let in during an outage, until when. Only ever holds stored accounts. */
  private readonly graceUntil = new Map<string, number>();

  constructor(
    private readonly config: ConfigPort,
    private readonly log: ComponentLogger,
    private readonly client = new MiniserverAuthClient(),
  ) {}

  /**
   * Whether a matching stored account may still be used. One made by hand always may. One
   * recorded from a Miniserver login may as long as the Miniserver accepts its password; while
   * the Miniserver cannot be reached it may too, so a reboot does not stop the music.
   */
  public async recordStillHolds(username: string): Promise<boolean> {
    if (findUser(this.config, username)?.source !== 'loxone') {
      return true;
    }
    if (loxoneUnavailableReason(this.config.getConfig()) !== null) {
      // No Miniserver to ask: the record is all there is.
      return true;
    }
    const password = storedPassword(this.config, username);
    if (!password) {
      return false;
    }
    const key = cacheKey(username, password);
    if ((this.graceUntil.get(key) ?? 0) > Date.now()) {
      return true;
    }
    this.graceUntil.delete(key);
    const verdict = await this.verify(username, password);
    if (verdict === 'unreachable') {
      this.graceUntil.set(key, Date.now() + UNREACHABLE_GRACE_MS);
    }
    return verdict !== 'rejected';
  }

  public async verify(
    username: string,
    password: string,
  ): Promise<MiniserverVerdict> {
    const key = cacheKey(username, password);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.ok ? 'accepted' : 'rejected';
    }
    const running = this.inflight.get(key);
    if (running) {
      return running;
    }
    const check = this.askMiniserver(key, username, password).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, check);
    return check;
  }

  private async askMiniserver(
    key: string,
    username: string,
    password: string,
  ): Promise<MiniserverVerdict> {
    const now = Date.now();
    const baseUrl = readMiniserverBaseUrlFromConfig(this.config.getConfig());
    if (!baseUrl) {
      return 'unreachable';
    }

    let ok = false;
    try {
      // Any valid Miniserver user may stream; admin rights are not required.
      await this.client.verifyCredentials(baseUrl, username, password);
      ok = true;
    } catch (error) {
      const code = error instanceof MiniserverAuthError ? error.code : 'miniserver-unreachable';
      if (code !== 'invalid-credentials') {
        this.log.warn('miniserver verification failed', {
          username,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (code === 'miniserver-unreachable') {
        // Not a rejection of the user, but it does not let a new login in either. Do not
        // cache it: the Miniserver coming back should take effect immediately.
        return 'unreachable';
      }
      // Anything else is an answer, and an answer that is not a yes counts as a no: how a
      // Miniserver words it for a user it does not know is not ours to rely on.
    }

    this.cacheVerdict(key, ok, now);
    return ok ? 'accepted' : 'rejected';
  }

  /** Cache one verification verdict, evicting when the bound is reached. */
  private cacheVerdict(key: string, ok: boolean, now: number): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      // Cheapest sound eviction: drop everything already expired, and if that
      // frees nothing, drop the oldest-inserted entry (Map preserves order).
      for (const [existing, entry] of this.cache) {
        if (entry.expiresAt <= now) {
          this.cache.delete(existing);
        }
      }
      if (this.cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) {
          this.cache.delete(oldest.value);
        }
      }
    }
    this.cache.set(key, { ok, expiresAt: now + (ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) });
  }

  /** Drop what is remembered, e.g. after the Miniserver config changed. */
  public invalidate(): void {
    this.cache.clear();
    this.graceUntil.clear();
  }
}

/** Never key the cache on the plaintext password. NUL cannot occur in a username. */
function cacheKey(username: string, password: string): string {
  return createHash('sha256').update(`${username}\u0000${password}`).digest('hex');
}
