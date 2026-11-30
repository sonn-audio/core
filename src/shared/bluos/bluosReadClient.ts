import {
  parsePresets,
  parseStatus,
  parseSyncStatus,
  type BluOsPresets,
  type BluOsStatus,
  type BluOsSyncStatus,
} from '@/shared/bluos/bluosStatus';

import {
  BluOsRequestRefusedError,
  BluOsTransport,
  bluOsRequestTarget,
  type BluOsRequestOptions,
  type BluOsTransportOptions,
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
const MIN_LONG_POLL_TIMEOUT_SEC = 10;
const MAX_LONG_POLL_TIMEOUT_SEC = 300;
/** What a long poll asks for when its own timeout is not a number. */
const FALLBACK_LONG_POLL_TIMEOUT_SEC = 100;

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

export type BluOsReadClientOptions = BluOsTransportOptions & {
  now?: () => number;
};

/** A request that may wait on the player for a change (`/Status`, `/SyncStatus`). */
export type BluOsLongPollRequest = BluOsRequestOptions & { longPoll?: BluOsLongPoll };

export class BluOsReadClient {
  public readonly origin: string;
  private readonly transport: BluOsTransport;
  private readonly now: () => number;

  constructor(options: BluOsReadClientOptions) {
    this.transport = new BluOsTransport(options);
    this.origin = this.transport.origin;
    this.now = options.now ?? Date.now;
  }

  public status(options: BluOsLongPollRequest = {}): Promise<BluOsReply<BluOsStatus>> {
    const { params, requestOptions } = longPollRequest(options);
    return this.query('/Status', params, parseStatus, requestOptions);
  }

  public syncStatus(options: BluOsLongPollRequest = {}): Promise<BluOsReply<BluOsSyncStatus>> {
    const { params, requestOptions } = longPollRequest(options);
    return this.query('/SyncStatus', params, parseSyncStatus, requestOptions);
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
    const xml = await this.transport.get(bluOsRequestTarget(path, params), options);
    return { value: parse(xml), xml, receivedAt: this.now() };
  }
}

/**
 * The query and the time allowed for a request: a long poll asks the player for its clamped timeout,
 * and waits that long plus a grace, unless the caller set a time of its own.
 */
function longPollRequest(options: BluOsLongPollRequest): { params: Record<string, string>; requestOptions: BluOsRequestOptions } {
  const { signal, timeoutMs, longPoll } = options;
  if (!longPoll) {
    return { params: {}, requestOptions: { signal, timeoutMs } };
  }
  const timeoutSec = Number.isFinite(longPoll.timeoutSec)
    ? Math.min(MAX_LONG_POLL_TIMEOUT_SEC, Math.max(MIN_LONG_POLL_TIMEOUT_SEC, Math.round(longPoll.timeoutSec)))
    : FALLBACK_LONG_POLL_TIMEOUT_SEC;
  return {
    params: { timeout: String(timeoutSec), etag: longPoll.etag },
    requestOptions: { signal, timeoutMs: timeoutMs ?? timeoutSec * 1000 + BLUOS_LONG_POLL_GRACE_MS },
  };
}
