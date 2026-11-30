import {
  parsePresets,
  parseStatus,
  parseSyncStatus,
  type BluOsPresets,
  type BluOsStatus,
  type BluOsSyncStatus,
} from '@/shared/bluos/bluosStatus';

import {
  BLUOS_DEFAULT_PORT,
  BLUOS_DEFAULT_REQUEST_TIMEOUT_MS,
  BluOsRequestRefusedError,
  bluOsOrigin,
  fetchBluOsText,
  type BluOsRequestOptions,
} from '@/shared/bluos/bluosHttp';

export {
  BLUOS_DEFAULT_PORT,
  BLUOS_DEFAULT_REQUEST_TIMEOUT_MS,
  BluOsAbortedError,
  BluOsHttpError,
  BluOsRequestRefusedError,
  BluOsTimeoutError,
  type BluOsRequestOptions,
} from '@/shared/bluos/bluosHttp';

/**
 * HTTP access to a BluOS player that can only ever *read* it.
 *
 * Every BluOS request is a GET, including the ones that change what the player does: `/Volume`
 * reads the volume, `/Volume?level=40` sets it. So "it is only GETs" is no protection at all, and
 * this client does not rely on it. Each request is checked against an allow-list of documented
 * query endpoints *and their parameters* before it leaves, and anything else is refused locally.
 * Commands belong to a separate, explicit command path; nothing here can reach one by accident.
 */

/**
 * Extra time a long poll is given beyond the `timeout` it asked the player for, before it counts
 * as lost. Without it a half-open connection (player unplugged mid-poll) hangs until TCP gives up.
 */
export const BLUOS_LONG_POLL_GRACE_MS = 15_000;

/** API 2.1: "never faster than 10 seconds". */
export const BLUOS_MIN_LONG_POLL_TIMEOUT_SEC = 10;
export const BLUOS_MAX_LONG_POLL_TIMEOUT_SEC = 300;

/**
 * The documented queries this integration reads, and the parameters each may carry. A parameter
 * not listed makes the request a different, possibly state-changing one, and it is refused.
 *
 * `/Volume` is absent although its bare form is a read: with a parameter it sets the level.
 * `/Browse` is absent: its `key` is a path the player resolves (`/Albums?…`), and browse results
 * hand out `/Add?…` and `/Play?…` URLs that a careless caller could pass back as a key.
 * `/Settings` is absent too: its pages are reads, but the same resource family writes settings.
 */
const READ_ONLY_ENDPOINTS: Readonly<Record<string, readonly string[]>> = {
  '/Status': ['timeout', 'etag'],
  '/SyncStatus': ['timeout', 'etag'],
  '/Presets': [],
};

export type BluOsLongPoll = {
  /** The etag of the previous reply. */
  etag: string;
  /** Seconds the player may hold the request; clamped to the API's bounds. */
  timeoutSec: number;
};

export type BluOsReply<T> = {
  value: T;
  /** The reply exactly as received, for diagnostics and fixtures. */
  xml: string;
  /** `Date.now()` when the reply arrived; the anchor for position estimates. */
  receivedAt: number;
};

/** Throws `BluOsRequestRefusedError` unless the request is a documented read. */
export function assertReadOnlyRequest(path: string, params: Readonly<Record<string, string>>): void {
  const allowed = Object.hasOwn(READ_ONLY_ENDPOINTS, path) ? READ_ONLY_ENDPOINTS[path] : undefined;
  if (!allowed) {
    throw new BluOsRequestRefusedError(`${path} is not a read-only BluOS endpoint`);
  }
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      throw new BluOsRequestRefusedError(`parameter '${key}' is not allowed on read-only ${path}`);
    }
  }
}

export type BluOsReadClientOptions = {
  host: string;
  port?: number;
  requestTimeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export class BluOsReadClient {
  public readonly origin: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: BluOsReadClientOptions) {
    this.origin = bluOsOrigin(options.host, options.port ?? BLUOS_DEFAULT_PORT);
    this.requestTimeoutMs = options.requestTimeoutMs ?? BLUOS_DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  public status(options: BluOsRequestOptions & { longPoll?: BluOsLongPoll } = {}): Promise<BluOsReply<BluOsStatus>> {
    return this.query('/Status', longPollParams(options.longPoll), parseStatus, withLongPollTimeout(options));
  }

  public syncStatus(options: BluOsRequestOptions & { longPoll?: BluOsLongPoll } = {}): Promise<BluOsReply<BluOsSyncStatus>> {
    return this.query('/SyncStatus', longPollParams(options.longPoll), parseSyncStatus, withLongPollTimeout(options));
  }

  public presets(options: BluOsRequestOptions = {}): Promise<BluOsReply<BluOsPresets>> {
    return this.query('/Presets', {}, parsePresets, options);
  }

  private async query<T>(
    path: string,
    params: Record<string, string>,
    parse: (xml: string) => T,
    options: BluOsRequestOptions,
  ): Promise<BluOsReply<T>> {
    assertReadOnlyRequest(path, params);
    const url = new URL(path, this.origin);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const xml = await fetchBluOsText(url, {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
      fetchImpl: this.fetchImpl,
    });
    return { value: parse(xml), xml, receivedAt: this.now() };
  }
}

function clampLongPollTimeout(seconds: number): number {
  if (!Number.isFinite(seconds)) return 100;
  return Math.min(BLUOS_MAX_LONG_POLL_TIMEOUT_SEC, Math.max(BLUOS_MIN_LONG_POLL_TIMEOUT_SEC, Math.round(seconds)));
}

function longPollParams(longPoll: BluOsLongPoll | undefined): Record<string, string> {
  if (!longPoll) return {};
  return { timeout: String(clampLongPollTimeout(longPoll.timeoutSec)), etag: longPoll.etag };
}

function withLongPollTimeout(options: BluOsRequestOptions & { longPoll?: BluOsLongPoll }): BluOsRequestOptions {
  if (!options.longPoll || options.timeoutMs !== undefined) {
    return { signal: options.signal, timeoutMs: options.timeoutMs };
  }
  return {
    signal: options.signal,
    timeoutMs: clampLongPollTimeout(options.longPoll.timeoutSec) * 1000 + BLUOS_LONG_POLL_GRACE_MS,
  };
}
