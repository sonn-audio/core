import { createLogger, type ComponentLogger } from '@/shared/logging/logger';
import { BluOsAbortedError } from '@/shared/bluos/bluosHttp';
import type { BluOsReadClient } from '@/shared/bluos/bluosReadClient';
import { diffStatus, type BluOsStatus, type BluOsStatusChange, type BluOsSyncStatus } from '@/shared/bluos/bluosStatus';

/**
 * Follows a BluOS player's state with long polling, as the API asks (section 2):
 *
 * - One long poll, on `/Status`. Its `<syncStat>` says when `/SyncStatus` changed, and only then
 *   is `/SyncStatus` read — once, not polled.
 * - The etag is opaque. It is handed back to the player and compared for equality; nothing here
 *   assumes it grows, is numeric, or orders replies.
 * - Never two requests for the same resource less than a second apart, even when the player
 *   answers at once; and a player that hands out no etag is polled at most every 30 seconds.
 * - After a failure, waits with a bounded exponential backoff (15 s at most, plus a quarter of a
 *   second of jitter) and starts again *without* an etag: the player may have rebooted, and a
 *   fresh reply is the only reading worth trusting then.
 * - A long poll that the player stopped answering (unplugged mid-poll) only fails at its timeout;
 *   `recheck()` reads at once instead, for a caller that has seen the player not answer.
 *
 * It only observes. It has no way to send a command, and it never replays anything.
 */

export type BluOsStatusSource = Pick<BluOsReadClient, 'status' | 'syncStatus'>;

export type BluOsMonitorUpdate = {
  status: BluOsStatus;
  /** The previous reading, or null on the very first one. */
  previous: BluOsStatus | null;
  /** What differs from `previous`. Empty for a long poll that ended on its timeout. */
  changes: BluOsStatusChange[];
  receivedAt: number;
  /**
   * The first reply after `start()` or after recovering from a failure: a full reading of what the
   * player is doing, to be taken as it is rather than as a delta.
   */
  resync: boolean;
};

export type BluOsBackoffOptions = {
  initialMs?: number;
  maxMs?: number;
  factor?: number;
  jitterMs?: number;
};

export type BluOsStatusMonitorOptions = {
  source: BluOsStatusSource;
  /** Seconds a long poll may be held by the player. The API recommends 100 for /Status. */
  longPollTimeoutSec?: number;
  /** Minimum time between two requests for the same resource (API: one second). */
  minRequestIntervalMs?: number;
  /** Interval for a player that hands out no etag (API: at most one request every 30 s). */
  plainPollIntervalMs?: number;
  backoff?: BluOsBackoffOptions;
  /** Consecutive failures before the player is reported unavailable. */
  offlineAfterFailures?: number;
  /** Read /SyncStatus on start and whenever `syncStat` changes. */
  watchSyncStatus?: boolean;
  onStatus: (update: BluOsMonitorUpdate) => void;
  onSyncStatus?: (sync: BluOsSyncStatus, receivedAt: number) => void;
  onAvailability?: (available: boolean, detail: { failures: number; reason: string }) => void;
  onError?: (error: unknown, detail: { failures: number; retryInMs: number }) => void;
  log?: ComponentLogger;
  /** Added to every log line, e.g. the zone the player is. */
  logContext?: Record<string, unknown>;
  /** A monotonic clock for the pacing, in ms. */
  now?: () => number;
  random?: () => number;
};

const DEFAULTS = {
  longPollTimeoutSec: 100,
  minRequestIntervalMs: 1_000,
  plainPollIntervalMs: 30_000,
  offlineAfterFailures: 2,
  // About 15 s between two reads of a player that does not answer, so one that comes back (a cable
  // plugged back in, a reboot) is seen within about 15 s; a read every 15 s while it is away costs
  // nothing. At 60 s, the M10 was seen 57 s after it answered again.
  backoff: { initialMs: 1_000, maxMs: 15_000, factor: 2, jitterMs: 250 },
};

/** How long to wait before reading again after `failures` failures in a row. */
export function bluOsRetryDelayMs(failures: number, options: BluOsBackoffOptions = {}, random: () => number = Math.random): number {
  const backoff = { ...DEFAULTS.backoff, ...options };
  const exponential = backoff.initialMs * backoff.factor ** Math.max(0, failures - 1);
  const jitter = Math.floor(random() * Math.max(0, backoff.jitterMs));
  return Math.min(backoff.maxMs, exponential) + jitter;
}

export class BluOsStatusMonitor {
  private readonly options: BluOsStatusMonitorOptions;
  private readonly log: ComponentLogger;
  private readonly logContext: Record<string, unknown>;
  private readonly now: () => number;
  private readonly random: () => number;
  private abort: AbortController | null = null;
  /** The `/Status` request in flight, which `recheck()` cancels. */
  private request: AbortController | null = null;
  private recheckDue = false;
  private loop: Promise<void> | null = null;
  private last: BluOsStatus | null = null;
  private lastReceivedAt = 0;
  private availability: boolean | null = null;
  private lastStatusRequestAt = Number.NEGATIVE_INFINITY;
  private lastSyncRequestAt = Number.NEGATIVE_INFINITY;

  constructor(options: BluOsStatusMonitorOptions) {
    this.options = options;
    this.log = options.log ?? createLogger('Transport', 'BluOS', 'Monitor');
    this.logContext = options.logContext ?? {};
    this.now = options.now ?? (() => performance.now());
    this.random = options.random ?? Math.random;
  }

  public get running(): boolean {
    return this.abort !== null;
  }

  /** The latest reading and when it arrived, or null before the first reply. */
  public get lastStatus(): { status: BluOsStatus; receivedAt: number } | null {
    return this.last ? { status: this.last, receivedAt: this.lastReceivedAt } : null;
  }

  public start(): void {
    if (this.abort) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.run(abort.signal).catch((err) => {
      this.log.warn('bluos monitor loop ended unexpectedly', { ...this.logContext, message: errorMessage(err) });
    });
  }

  /**
   * Reads the player again at once, without the etag, dropping the long poll in flight: for a
   * caller that has just seen the player not answer. A failed read counts as any other failure.
   */
  public recheck(): void {
    if (!this.abort) return;
    this.recheckDue = true;
    this.request?.abort();
  }

  /** Cancels the request in flight and resolves once the loop has wound down. */
  public async stop(): Promise<void> {
    const abort = this.abort;
    const loop = this.loop;
    this.abort = null;
    this.loop = null;
    if (!abort) return;
    abort.abort();
    await loop;
  }

  private async run(signal: AbortSignal): Promise<void> {
    const timeoutSec = this.options.longPollTimeoutSec ?? DEFAULTS.longPollTimeoutSec;
    const watchSync = this.options.watchSyncStatus ?? true;
    let etag: string | null = null;
    let resync = true;
    let failures = 0;
    let syncStatSeen: string | null = null;
    let syncDue = watchSync;

    while (!signal.aborted) {
      await this.pace('status', signal);
      if (signal.aborted) break;
      const request = new AbortController();
      this.request = request;
      const longPoll = etag && !this.recheckDue ? { etag, timeoutSec } : undefined;
      this.recheckDue = false;
      try {
        this.lastStatusRequestAt = this.now();
        const reply = await this.options.source.status({ signal: AbortSignal.any([signal, request.signal]), longPoll });
        // A reply that lands as the monitor stops is not passed on.
        if (signal.aborted) break;
        failures = 0;
        this.setAvailability(true, 'reply', 0);
        const previous = this.last;
        const changes = diffStatus(previous, reply.value);
        this.last = reply.value;
        this.lastReceivedAt = reply.receivedAt;
        this.emit(() => this.options.onStatus({ status: reply.value, previous, changes, receivedAt: reply.receivedAt, resync }));
        resync = false;
        etag = reply.value.etag;

        if (watchSync && (syncDue || reply.value.syncStat !== syncStatSeen)) {
          syncStatSeen = reply.value.syncStat;
          syncDue = !(await this.readSyncStatus(signal));
          if (signal.aborted) break;
        }

        if (!etag) {
          // No etag to wait on: the API's plain polling rate applies.
          const interval = this.options.plainPollIntervalMs ?? DEFAULTS.plainPollIntervalMs;
          await delay(Math.max(0, this.lastStatusRequestAt + interval - this.now()), signal);
        }
      } catch (err) {
        if (signal.aborted) break;
        if (request.signal.aborted) {
          // `recheck()`: read again at once, without the etag.
          etag = null;
          continue;
        }
        if (err instanceof BluOsAbortedError) break;
        failures += 1;
        etag = null;
        resync = true;
        syncDue = watchSync;
        const retryInMs = this.backoffDelay(failures);
        if (failures >= (this.options.offlineAfterFailures ?? DEFAULTS.offlineAfterFailures)) {
          this.setAvailability(false, errorMessage(err), failures);
        }
        this.log.debug('bluos status request failed', { ...this.logContext, failures, retryInMs, message: errorMessage(err) });
        this.emit(() => this.options.onError?.(err, { failures, retryInMs }));
        await delay(retryInMs, signal);
      } finally {
        if (this.request === request) this.request = null;
      }
    }
  }

  /** Reads /SyncStatus once. True when it was read; a failure is retried on the next round. */
  private async readSyncStatus(signal: AbortSignal): Promise<boolean> {
    await this.pace('sync', signal);
    if (signal.aborted) return false;
    try {
      this.lastSyncRequestAt = this.now();
      const reply = await this.options.source.syncStatus({ signal });
      if (signal.aborted) return false;
      this.emit(() => this.options.onSyncStatus?.(reply.value, reply.receivedAt));
      return true;
    } catch (err) {
      if (signal.aborted || err instanceof BluOsAbortedError) return false;
      this.log.debug('bluos sync status request failed', { ...this.logContext, message: errorMessage(err) });
      return false;
    }
  }

  private async pace(resource: 'status' | 'sync', signal: AbortSignal): Promise<void> {
    const last = resource === 'status' ? this.lastStatusRequestAt : this.lastSyncRequestAt;
    const minInterval = this.options.minRequestIntervalMs ?? DEFAULTS.minRequestIntervalMs;
    const wait = last + minInterval - this.now();
    if (wait > 0) await delay(wait, signal);
  }

  private backoffDelay(failures: number): number {
    return bluOsRetryDelayMs(failures, this.options.backoff, this.random);
  }

  private setAvailability(available: boolean, reason: string, failures: number): void {
    if (this.availability === available) return;
    this.availability = available;
    this.emit(() => this.options.onAvailability?.(available, { failures, reason }));
  }

  /** A consumer that throws must not stop the monitor. */
  private emit(callback: () => void): void {
    try {
      callback();
    } catch (err) {
      this.log.warn('bluos monitor consumer failed', { ...this.logContext, message: errorMessage(err) });
    }
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
