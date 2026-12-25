import { createHash, randomBytes } from 'node:crypto';
import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';
import type { ConfigPort } from '@/ports/ConfigPort';
import { findUser, storedPassword } from '@/application/auth/localUsers';
import { SubsonicAuthenticator } from '@/adapters/subsonic/subsonicAuthenticator';

/** An app that was not used for this long signs in again. */
const TOKEN_UNUSED_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_TOKENS = 200;
/** How many played items are remembered per account; the longest ago go first. */
const MAX_PLAYED = 500;
const RECORDING_MS = 60_000;
/** Only to take changes that come together in one write; a server can be stopped any moment. */
const SAVE_DELAY_MS = 50;
/** Using a token is only written down once in this time, not with every request. */
const USED_STEP_MS = 24 * 60 * 60 * 1000;

type Token = {
  /** The hash of the token: what is on disk lets nobody in. */
  hash: string;
  user: string;
  /** Changes with the account's password, so a token ends with the password it was given for. */
  seal: string | null;
  usedAt: number;
};
type Listener = { favorites: Record<string, number>; played: Record<string, { count: number; at: number }> };
type Stored = { tokens: Token[]; listeners: Record<string, Listener> };

export type Account = { userId: string; name: string };
export type ItemUse = { favorite: boolean; playCount: number; playedAt: number | null };

/** Who is signed in with a Jellyfin app, and what they marked and played there. Kept over a restart. */
export class JellyfinAccounts {
  private readonly log = createLogger('Jellyfin', 'Accounts');
  private readonly auth: SubsonicAuthenticator;
  private tokens = new Map<string, Token>();
  private listeners = new Map<string, Listener>();
  private readonly loaded: Promise<void>;
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: ConfigPort,
    private readonly file: string,
    auth?: SubsonicAuthenticator,
  ) {
    this.auth = auth ?? new SubsonicAuthenticator(config);
    this.loaded = this.load();
  }

  /** A token for this account, or null when the password is wrong. */
  public async signIn(name: string, password: string, client: string): Promise<{ token: string; account: Account } | null> {
    await this.loaded;
    try {
      const encoded = `enc:${Buffer.from(password, 'utf8').toString('hex')}`;
      await this.auth.authenticate(new URLSearchParams({ u: name, p: encoded, c: client }));
    } catch {
      return null;
    }
    const token = randomBytes(16).toString('hex');
    this.tokens.set(hashOf(token), { hash: hashOf(token), user: name, seal: this.sealOf(name), usedAt: Date.now() });
    this.log.info('signed in', { username: name, client });
    // At once: an app that finds itself signed out after a restart bothers its user.
    this.save();
    await this.flush();
    return { token, account: accountOf(name) };
  }

  public async accountFor(token: string | undefined): Promise<Account | null> {
    await this.loaded;
    const known = token ? this.tokens.get(hashOf(token)) : undefined;
    if (!known) {
      return null;
    }
    const expired = Date.now() - known.usedAt > TOKEN_UNUSED_MS;
    if (expired || !this.sealHolds(known) || !(await this.auth.stillHolds(known.user))) {
      this.tokens.delete(known.hash);
      this.save();
      return null;
    }
    if (Date.now() - known.usedAt > USED_STEP_MS) {
      known.usedAt = Date.now();
      this.save();
    }
    return accountOf(known.user);
  }

  public signOut(token: string | undefined): void {
    if (token && this.tokens.delete(hashOf(token))) {
      this.save();
    }
  }

  // ── What an account marked and played ─────────────────────────────────────

  public useOf(account: Account, id: string): ItemUse {
    const listener = this.listeners.get(account.name);
    const played = listener?.played[id];
    return {
      favorite: listener?.favorites[id] !== undefined,
      playCount: played?.count ?? 0,
      playedAt: played?.at ?? null,
    };
  }

  public setFavorite(account: Account, id: string, favorite: boolean): void {
    const { favorites } = this.listenerOf(account);
    if (favorite) {
      favorites[id] ??= Date.now();
    } else {
      delete favorites[id];
    }
    this.save();
  }

  public notePlayed(account: Account, id: string): void {
    const { played } = this.listenerOf(account);
    played[id] = { count: (played[id]?.count ?? 0) + 1, at: Date.now() };
    const ids = Object.keys(played);
    if (ids.length > MAX_PLAYED) {
      delete played[ids.reduce((oldest, other) => (played[other]!.at < played[oldest]!.at ? other : oldest))];
    }
    this.save();
  }

  /** Ids of favourites, the newest first. */
  public favorites(account: Account): string[] {
    const favorites = this.listeners.get(account.name)?.favorites ?? {};
    return Object.keys(favorites).sort((a, b) => favorites[b]! - favorites[a]!);
  }

  /** Ids of what was played, the last or the most played first. */
  public played(account: Account, by: 'at' | 'count'): string[] {
    const played = this.listeners.get(account.name)?.played ?? {};
    return Object.keys(played).sort((a, b) => played[b]![by] - played[a]![by] || played[b]!.at - played[a]!.at);
  }

  // ── Keeping it ────────────────────────────────────────────────────────────

  private listenerOf(account: Account): Listener {
    let listener = this.listeners.get(account.name);
    if (!listener) {
      listener = { favorites: Object.create(null) as Listener['favorites'], played: Object.create(null) as Listener['played'] };
      this.listeners.set(account.name, listener);
    }
    return listener;
  }

  private sealOf(name: string): string | null {
    // An account of the Miniserver is asked after there; see `stillHolds`.
    if (findUser(this.config, name)?.source === 'loxone') {
      return null;
    }
    const password = storedPassword(this.config, name);
    return password ? hashOf(`${name}\n${password}`) : null;
  }

  private sealHolds(token: Token): boolean {
    if (token.seal !== null) {
      return this.sealOf(token.user) === token.seal;
    }
    // Given for a Miniserver account. It is recorded here just after its first sign-in, and that
    // record is what lets it be checked from then on.
    const justNow = Date.now() - token.usedAt < RECORDING_MS;
    return justNow || findUser(this.config, token.user)?.source === 'loxone';
  }

  private async load(): Promise<void> {
    const stored = await readJson<Partial<Stored>>(this.file);
    for (const token of Array.isArray(stored?.tokens) ? stored.tokens : []) {
      this.tokens.set(token.hash, token);
    }
    for (const [name, listener] of Object.entries(stored?.listeners ?? {})) {
      const kept = this.listenerOf(accountOf(name));
      Object.assign(kept.favorites, listener.favorites);
      Object.assign(kept.played, listener.played);
    }
  }

  private save(): void {
    const newest = [...this.tokens.values()].sort((a, b) => b.usedAt - a.usedAt).slice(0, MAX_TOKENS);
    this.tokens = new Map(newest.map((token) => [token.hash, token]));
    this.saveTimer ??= setTimeout(() => void this.flush(), SAVE_DELAY_MS).unref();
  }

  /** Write what has changed. */
  public flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      const stored: Stored = { tokens: [...this.tokens.values()], listeners: Object.fromEntries(this.listeners) };
      this.saving = this.saving
        .then(() => writeJson(this.file, stored))
        .catch((error: unknown) => {
          this.log.warn('could not save who is signed in', { message: error instanceof Error ? error.message : String(error) });
        });
    }
    return this.saving;
  }
}

function accountOf(name: string): Account {
  return { userId: createHash('md5').update(`user:${name}`).digest('hex'), name };
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
