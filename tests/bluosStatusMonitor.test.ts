import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { URL } from 'node:url';
import { test } from './testHarness';
import {
  BluOsStatusMonitor,
  bluOsRetryDelayMs,
  type BluOsMonitorUpdate,
  type BluOsStatusSource,
} from '../src/shared/bluos/bluosStatusMonitor';
import { BluOsReadClient, type BluOsLongPoll, type BluOsReply } from '../src/shared/bluos/bluosReadClient';
import { BluOsAbortedError } from '../src/shared/bluos/bluosHttp';
import { parseStatus, parseSyncStatus, type BluOsStatus, type BluOsSyncStatus } from '../src/shared/bluos/bluosStatus';
import { createLogger } from '../src/shared/logging/logger';
import { CAPTURED_STATUS_RADIO_STREAM, CAPTURED_SYNCSTATUS_STANDALONE, withElement, withEtag } from './bluosFixtures';

const quietLog = createLogger('Test', 'BluOS');
const FAST = { minRequestIntervalMs: 0, backoff: { initialMs: 5, maxMs: 20, factor: 2, jitterMs: 0 }, log: quietLog };

type Call = { kind: 'status' | 'sync'; longPoll?: BluOsLongPoll; at: number };
type Step = { xml: string } | { error: Error } | { hang: true };

/**
 * A scripted player: each /Status call takes the next step. When the script runs out, calls hang
 * until cancelled — the shape of a long poll on a player where nothing changes.
 */
function scriptedSource(steps: Step[], syncXml = CAPTURED_SYNCSTATUS_STANDALONE) {
  const calls: Call[] = [];
  const queue = [...steps];
  const source: BluOsStatusSource = {
    status: (options = {}) => {
      calls.push({ kind: 'status', longPoll: options.longPoll, at: Date.now() });
      const step = queue.shift() ?? { hang: true };
      if ('xml' in step) {
        return Promise.resolve<BluOsReply<BluOsStatus>>({ value: parseStatus(step.xml), xml: step.xml, receivedAt: Date.now() });
      }
      if ('error' in step) return Promise.reject(step.error);
      return new Promise<BluOsReply<BluOsStatus>>((_resolve, reject) => {
        const signal = options.signal;
        if (!signal) return;
        signal.addEventListener('abort', () => reject(new BluOsAbortedError()), { once: true });
      });
    },
    syncStatus: () => {
      calls.push({ kind: 'sync', at: Date.now() });
      return Promise.resolve<BluOsReply<BluOsSyncStatus>>({ value: parseSyncStatus(syncXml), xml: syncXml, receivedAt: Date.now() });
    },
  };
  return { source, calls };
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const VOLUME_35 = withEtag(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', '35'), 'e2');
const TRACK_CHANGED = withEtag(withElement(VOLUME_35, 'title1', 'Next show'), 'e3');

test('bluos monitor: reads the state first, then long-polls with the etag it was given', async () => {
  const { source, calls } = scriptedSource([{ xml: CAPTURED_STATUS_RADIO_STREAM }, { xml: VOLUME_35 }, { xml: TRACK_CHANGED }]);
  const updates: BluOsMonitorUpdate[] = [];
  const monitor = new BluOsStatusMonitor({ ...FAST, source, longPollTimeoutSec: 100, onStatus: (u) => updates.push(u) });
  monitor.start();
  await until(() => updates.length === 3 && calls.filter((c) => c.kind === 'status').length === 4);
  await monitor.stop();

  const statusCalls = calls.filter((c) => c.kind === 'status');
  assert.equal(statusCalls[0]?.longPoll, undefined, 'the first read does not long-poll');
  assert.deepEqual(statusCalls[1]?.longPoll, { etag: '4cf2827ce9e633936dd3cafa71d48b5b', timeoutSec: 100 });
  assert.deepEqual(statusCalls[2]?.longPoll, { etag: 'e2', timeoutSec: 100 });
  assert.deepEqual(statusCalls[3]?.longPoll, { etag: 'e3', timeoutSec: 100 });

  assert.equal(updates[0]?.resync, true);
  assert.equal(updates[0]?.previous, null);
  assert.deepEqual(updates[1]?.changes, ['volume']);
  assert.equal(updates[1]?.resync, false);
  assert.deepEqual(updates[2]?.changes, ['track']);
  assert.equal(monitor.lastStatus?.status.title1, 'Next show');
});

test('bluos monitor: reads /SyncStatus at start and only again when syncStat changes', async () => {
  const sync12 = withEtag(withElement(VOLUME_35, 'syncStat', '12'), 'e4');
  const { source, calls } = scriptedSource([{ xml: CAPTURED_STATUS_RADIO_STREAM }, { xml: VOLUME_35 }, { xml: sync12 }]);
  const syncs: BluOsSyncStatus[] = [];
  const monitor = new BluOsStatusMonitor({ ...FAST, source, onStatus: () => undefined, onSyncStatus: (s) => syncs.push(s) });
  monitor.start();
  await until(() => calls.filter((c) => c.kind === 'status').length === 4);
  await monitor.stop();
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['status', 'sync', 'status', 'status', 'sync', 'status'],
  );
  assert.equal(syncs.length, 2);
});

test('bluos monitor: never sends two requests for the same resource less than the minimum interval apart', async () => {
  const replies: Step[] = Array.from({ length: 4 }, (_, i) => ({ xml: withEtag(CAPTURED_STATUS_RADIO_STREAM, `same-${i}`) }));
  const { source, calls } = scriptedSource(replies);
  const monitor = new BluOsStatusMonitor({ ...FAST, minRequestIntervalMs: 60, watchSyncStatus: false, source, onStatus: () => undefined });
  monitor.start();
  await until(() => calls.length >= 4, 3_000);
  await monitor.stop();
  for (let i = 1; i < calls.length; i += 1) {
    const gap = (calls[i]?.at ?? 0) - (calls[i - 1]?.at ?? 0);
    assert.ok(gap >= 55, `gap ${gap} ms between request ${i - 1} and ${i}`);
  }
});

test('bluos monitor: a player without an etag is polled at the plain rate, not hammered', async () => {
  const noEtag = CAPTURED_STATUS_RADIO_STREAM.replace(/ etag="[^"]*"/, '');
  const { source, calls } = scriptedSource([{ xml: noEtag }, { xml: noEtag }, { xml: noEtag }]);
  const monitor = new BluOsStatusMonitor({ ...FAST, plainPollIntervalMs: 80, watchSyncStatus: false, source, onStatus: () => undefined });
  monitor.start();
  await until(() => calls.length >= 3, 3_000);
  await monitor.stop();
  assert.equal(calls[1]?.longPoll, undefined, 'nothing to long-poll on');
  assert.ok((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0) >= 75);
  assert.ok((calls[2]?.at ?? 0) - (calls[1]?.at ?? 0) >= 75);
});

test('bluos monitor: failures back off, mark the player unavailable, and recovery resyncs without an etag', async () => {
  const { source, calls } = scriptedSource([
    { xml: CAPTURED_STATUS_RADIO_STREAM },
    { error: new Error('ECONNRESET') },
    { error: new Error('ETIMEDOUT') },
    { error: new Error('EHOSTUNREACH') },
    { xml: VOLUME_35 },
  ]);
  const updates: BluOsMonitorUpdate[] = [];
  const availability: boolean[] = [];
  const retries: number[] = [];
  const monitor = new BluOsStatusMonitor({
    ...FAST,
    watchSyncStatus: false,
    offlineAfterFailures: 2,
    source,
    onStatus: (u) => updates.push(u),
    onAvailability: (available) => availability.push(available),
    onError: (_err, detail) => retries.push(detail.retryInMs),
  });
  monitor.start();
  await until(() => updates.length === 2);
  await monitor.stop();

  assert.deepEqual(retries, [5, 10, 20], 'exponential, bounded');
  assert.deepEqual(availability, [true, false, true]);
  const statusCalls = calls.filter((c) => c.kind === 'status');
  assert.ok(statusCalls[1]?.longPoll, 'long-polled while healthy');
  assert.equal(statusCalls[2]?.longPoll, undefined, 'after a failure the state is read afresh');
  assert.equal(statusCalls[4]?.longPoll, undefined);
  assert.equal(updates[1]?.resync, true, 'the reading after recovery is a resync');
  assert.deepEqual(updates[1]?.changes, ['volume'], 'and still says what changed while away');
});

test('bluos monitor: a player that comes back is read again within 15 s, however long it was away', () => {
  // At 60 s between reads, the M10 was seen 57 s after its cable was plugged back in.
  const noJitter = () => 0;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 10, 50].map((failures) => bluOsRetryDelayMs(failures, undefined, noJitter)),
    [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000],
  );
  assert.equal(
    bluOsRetryDelayMs(50, undefined, () => 0.999),
    15_249,
    'jitter stays under 250 ms',
  );
  assert.equal(bluOsRetryDelayMs(3, FAST.backoff, noJitter), 20, 'options still apply');
});

test('bluos monitor: stop() cancels the long poll in flight and sends nothing afterwards', async () => {
  const { source, calls } = scriptedSource([{ xml: CAPTURED_STATUS_RADIO_STREAM }]);
  const monitor = new BluOsStatusMonitor({ ...FAST, watchSyncStatus: false, source, onStatus: () => undefined });
  monitor.start();
  await until(() => calls.length === 2); // the second call is the hanging long poll
  const stoppedAt = Date.now();
  await monitor.stop();
  assert.ok(Date.now() - stoppedAt < 200, 'stop does not wait for the long poll to time out');
  assert.equal(monitor.running, false);
  const count = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, count);
  await monitor.stop(); // idempotent
});

test('bluos monitor: a consumer that throws does not stop the monitor', async () => {
  const { source } = scriptedSource([{ xml: CAPTURED_STATUS_RADIO_STREAM }, { xml: VOLUME_35 }]);
  let seen = 0;
  const monitor = new BluOsStatusMonitor({
    ...FAST,
    watchSyncStatus: false,
    source,
    onStatus: () => {
      seen += 1;
      throw new Error('consumer bug');
    },
  });
  monitor.start();
  await until(() => seen === 2);
  await monitor.stop();
});

/**
 * Over real HTTP: a stand-in player that implements long polling — it answers at once without an
 * etag or with a stale one, and otherwise holds the request until its state changes.
 */
test('bluos monitor: follows a long-polling player over HTTP and survives it going away', async () => {
  let current = CAPTURED_STATUS_RADIO_STREAM;
  let currentEtag = '4cf2827ce9e633936dd3cafa71d48b5b';
  let failNext = 0;
  const waiting = new Set<() => void>();
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    seen.push(`${url.pathname}${url.search}`);
    if (failNext > 0) {
      failNext -= 1;
      req.socket.destroy();
      return;
    }
    if (url.pathname === '/SyncStatus') {
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end(CAPTURED_SYNCSTATUS_STANDALONE);
      return;
    }
    const answer = (): void => {
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end(current);
    };
    const etag = url.searchParams.get('etag');
    if (!etag || etag !== currentEtag) {
      answer();
      return;
    }
    const release = (): void => {
      waiting.delete(release);
      answer();
    };
    waiting.add(release);
    req.on('close', () => waiting.delete(release));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const change = (xml: string, etag: string): void => {
    current = withEtag(xml, etag);
    currentEtag = etag;
    for (const release of Array.from(waiting)) release();
  };

  const updates: BluOsMonitorUpdate[] = [];
  const availability: boolean[] = [];
  const monitor = new BluOsStatusMonitor({
    ...FAST,
    source: new BluOsReadClient({ host: '127.0.0.1', port, requestTimeoutMs: 1_000 }),
    longPollTimeoutSec: 100,
    onStatus: (u) => updates.push(u),
    onAvailability: (available) => availability.push(available),
  });
  try {
    monitor.start();
    await until(() => updates.length === 1 && waiting.size === 1);
    change(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', '40'), 'v40');
    await until(() => updates.length === 2 && waiting.size === 1);
    assert.deepEqual(updates[1]?.changes, ['volume']);
    assert.equal(updates[1]?.status.volume.percent, 40);

    // The player drops off the network — the poll in flight is cut and the next two requests
    // fail — and comes back playing something else.
    failNext = 2;
    current = withEtag(withElement(CAPTURED_STATUS_RADIO_STREAM, 'title1', 'After the break'), 'brk');
    currentEtag = 'brk';
    waiting.clear();
    server.closeAllConnections();
    await until(() => updates.length === 3);
    assert.equal(updates[2]?.resync, true);
    assert.equal(updates[2]?.status.title1, 'After the break');
    assert.deepEqual(availability, [true, false, true]);
    assert.ok(
      seen.every((request) => /^\/(Status|SyncStatus)(\?timeout=100&etag=[^&]+)?$/.test(request)),
      `only status reads were sent: ${seen.join(' ')}`,
    );
  } finally {
    await monitor.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('bluos monitor: recheck drops the long poll in flight and reads at once, without the etag', async () => {
  const { source, calls } = scriptedSource([{ xml: CAPTURED_STATUS_RADIO_STREAM }, { hang: true }, { xml: VOLUME_35 }]);
  const updates: BluOsMonitorUpdate[] = [];
  const failures: number[] = [];
  const monitor = new BluOsStatusMonitor({
    ...FAST,
    source,
    watchSyncStatus: false,
    onStatus: (u) => updates.push(u),
    onError: (_err, detail) => failures.push(detail.failures),
  });
  monitor.start();
  try {
    await until(() => calls.length === 2);
    assert.ok(calls[1]?.longPoll, 'long-polling');
    monitor.recheck();
    await until(() => updates.length === 2);
    assert.equal(calls[2]?.longPoll, undefined, 'read again without the etag');
    assert.equal(updates[1]?.status.volume.percent, 35);
    assert.deepEqual(failures, [], 'a cancelled long poll is no failure');
  } finally {
    await monitor.stop();
  }
});

test('bluos monitor: a reply that lands as it stops is not passed on', async () => {
  let release: (() => void) | null = null;
  const source: BluOsStatusSource = {
    status: () =>
      new Promise<BluOsReply<BluOsStatus>>((resolve) => {
        // Answers whatever the signal says, as a reply already on its way would.
        release = () => resolve({ value: parseStatus(CAPTURED_STATUS_RADIO_STREAM), xml: '', receivedAt: Date.now() });
      }),
    syncStatus: () => Promise.reject(new Error('not read')),
  };
  const updates: BluOsMonitorUpdate[] = [];
  const monitor = new BluOsStatusMonitor({ ...FAST, source, onStatus: (u) => updates.push(u) });
  monitor.start();
  await until(() => release !== null);
  const stopped = monitor.stop();
  (release as unknown as () => void)();
  await stopped;
  assert.equal(updates.length, 0);
});

test('bluos monitor: a /SyncStatus that could not be read is read again with the next reading', async () => {
  const sync: string[] = [];
  let failSync = 1;
  const source: BluOsStatusSource = {
    status: (options = {}) =>
      options.longPoll
        ? new Promise<BluOsReply<BluOsStatus>>((resolve, reject) => {
            // The next reading, a moment later, with the same syncStat.
            const timer = setTimeout(
              () => resolve({ value: parseStatus(withEtag(VOLUME_35, `e${sync.length}`)), xml: '', receivedAt: Date.now() }),
              10,
            );
            options.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new BluOsAbortedError());
            });
          })
        : Promise.resolve({ value: parseStatus(CAPTURED_STATUS_RADIO_STREAM), xml: '', receivedAt: Date.now() }),
    syncStatus: () => {
      sync.push(failSync > 0 ? 'failed' : 'read');
      if (failSync-- > 0) return Promise.reject(new Error('busy'));
      return Promise.resolve({ value: parseSyncStatus(CAPTURED_SYNCSTATUS_STANDALONE), xml: '', receivedAt: Date.now() });
    },
  };
  const read: BluOsSyncStatus[] = [];
  const monitor = new BluOsStatusMonitor({ ...FAST, source, onStatus: () => undefined, onSyncStatus: (s) => read.push(s) });
  monitor.start();
  try {
    await until(() => read.length === 1);
    assert.deepEqual(sync, ['failed', 'read']);
  } finally {
    await monitor.stop();
  }
});
