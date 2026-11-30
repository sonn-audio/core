import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import {
  BLUOS_LONG_POLL_GRACE_MS,
  BluOsAbortedError,
  BluOsHttpError,
  BluOsReadClient,
  BluOsRequestRefusedError,
  BluOsTimeoutError,
  assertReadOnlyRequest,
} from '../src/shared/bluos/bluosReadClient';
import { BLUOS_MAX_REPLY_BYTES, BluOsNetworkError } from '../src/shared/bluos/bluosHttp';
import { BluOsParseError } from '../src/shared/bluos/bluosStatus';
import { CAPTURED_PRESETS, CAPTURED_STATUS_RADIO_STREAM, CAPTURED_SYNCSTATUS_STANDALONE } from './bluosFixtures';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A stand-in player on localhost that records every request it receives. */
async function withPlayer(handler: Handler, run: (client: BluOsReadClient, requests: string[]) => Promise<void>): Promise<void> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(new BluOsReadClient({ host: '127.0.0.1', port, requestTimeoutMs: 2_000 }), requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function xml(res: http.ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'text/xml' });
  res.end(body);
}

test('bluos read client: only documented queries and their own parameters are allowed', () => {
  assert.doesNotThrow(() => assertReadOnlyRequest('/Status', {}));
  assert.doesNotThrow(() => assertReadOnlyRequest('/Status', { timeout: '100', etag: 'x' }));
  assert.doesNotThrow(() => assertReadOnlyRequest('/Presets', {}));
  const refused: Array<[string, Record<string, string>]> = [
    // Its bare form is a read, but nothing here reads it: with a parameter it sets the level.
    ['/Volume', {}],
    ['/Volume', { level: '40' }],
    ['/Volume', { mute: '1' }],
    ['/Volume', { db: '2' }],
    ['/Volume', { abs_db: '-30' }],
    ['/Play', {}],
    ['/Play', { url: 'http://example' }],
    ['/Pause', {}],
    ['/Stop', {}],
    ['/Skip', {}],
    ['/Back', {}],
    ['/Preset', { id: '1' }],
    ['/Shuffle', { state: '1' }],
    ['/Repeat', { state: '0' }],
    ['/Clear', {}],
    ['/Delete', { id: '1' }],
    ['/Doorbell', { play: '1' }],
    ['/Action', { service: 'Slacker', skip: '1' }],
    ['/AddSlave', { slave: '192.0.2.2' }],
    ['/reboot', {}],
    ['/audiomodes', { bluetoothAutoplay: '3' }],
    ['/Status', { level: '40' }],
    ['/Browse', {}],
    ['/Browse', { key: '/Add?service=Deezer&albumid=1&playnow=1' }],
    ['/Settings', { id: 'capture' }],
    // Names an object's own properties, not an endpoint.
    ['constructor', {}],
    ['toString', {}],
  ];
  for (const [path, params] of refused) {
    assert.throws(() => assertReadOnlyRequest(path, params), BluOsRequestRefusedError, `${path} ${JSON.stringify(params)}`);
  }
});

test('bluos read client: reads and parses status, sync status and presets', async () => {
  await withPlayer(
    (req, res) => {
      if (req.url === '/Status') xml(res, CAPTURED_STATUS_RADIO_STREAM);
      else if (req.url === '/SyncStatus') xml(res, CAPTURED_SYNCSTATUS_STANDALONE);
      else if (req.url === '/Presets') xml(res, CAPTURED_PRESETS);
      else xml(res, '<error/>', 404);
    },
    async (client, requests) => {
      const status = await client.status();
      assert.equal(status.value.title1, 'RFM - Le Meilleur De La Musique');
      assert.equal(status.xml, CAPTURED_STATUS_RADIO_STREAM);
      assert.ok(status.receivedAt > 0);
      assert.equal((await client.syncStatus()).value.model, 'M10v3');
      assert.equal((await client.presets()).value.presets.length, 3);
      assert.deepEqual(requests, ['GET /Status', 'GET /SyncStatus', 'GET /Presets']);
    },
  );
});

test('bluos read client: a long poll sends the etag and a timeout within the API bounds', async () => {
  await withPlayer(
    (_req, res) => xml(res, CAPTURED_STATUS_RADIO_STREAM),
    async (client, requests) => {
      await client.status({ longPoll: { etag: 'abc', timeoutSec: 100 } });
      await client.status({ longPoll: { etag: 'a b&c', timeoutSec: 2 } });
      await client.status({ longPoll: { etag: 'abc', timeoutSec: 9_999 } });
      assert.deepEqual(requests, [
        'GET /Status?timeout=100&etag=abc',
        'GET /Status?timeout=10&etag=a+b%26c',
        'GET /Status?timeout=300&etag=abc',
      ]);
    },
  );
});

test('bluos read client: an HTTP error, a malformed reply and a wrong root are errors', async () => {
  await withPlayer(
    (req, res) => {
      if (req.url === '/Status') xml(res, 'busy', 503);
      else if (req.url === '/SyncStatus') xml(res, '<SyncStatus name="x"');
      else xml(res, '<status/>');
    },
    async (client) => {
      await assert.rejects(client.status(), (err: unknown) => err instanceof BluOsHttpError && err.status === 503);
      await assert.rejects(client.syncStatus(), BluOsParseError);
      await assert.rejects(client.presets(), BluOsParseError);
    },
  );
});

test('bluos read client: a redirect is not followed', async () => {
  await withPlayer(
    (req, res) => {
      if (req.url === '/Status') {
        res.writeHead(301, { Location: '/Play?url=somewhere' });
        res.end();
      } else {
        xml(res, CAPTURED_STATUS_RADIO_STREAM);
      }
    },
    async (client, requests) => {
      await assert.rejects(client.status());
      assert.deepEqual(requests, ['GET /Status'], 'the redirect target was never requested');
    },
  );
});

test('bluos read client: a request that hangs times out, a cancelled one is reported as cancelled', async () => {
  await withPlayer(
    () => undefined, // never answers
    async (client) => {
      await assert.rejects(client.status({ timeoutMs: 100 }), BluOsTimeoutError);
      const abort = new AbortController();
      const pending = client.status({ signal: abort.signal, timeoutMs: 5_000 });
      setTimeout(() => abort.abort(), 50);
      await assert.rejects(pending, BluOsAbortedError);
      const already = new AbortController();
      already.abort();
      await assert.rejects(client.status({ signal: already.signal }), BluOsAbortedError);
    },
  );
});

test('bluos read client: refuses an invalid host or port', () => {
  // A host typed with its port, a URL, a path, an address with an escape: none is a bare host.
  for (const host of ['', 'a/b', '192.0.2.10:11000', 'player.local:11010', 'http://192.0.2.10', 'a\\b', 'a%2fb', 'user@player', 'fe80::1%en0']) {
    assert.throws(() => new BluOsReadClient({ host }), RangeError, JSON.stringify(host));
  }
  assert.throws(() => new BluOsReadClient({ host: 'player', port: 0 }), RangeError);
  assert.throws(() => new BluOsReadClient({ host: 'player', port: 70_000 }), RangeError);
  assert.equal(new BluOsReadClient({ host: '192.0.2.10' }).origin, 'http://192.0.2.10:11000');
  assert.equal(new BluOsReadClient({ host: ' player.local ' }).origin, 'http://player.local:11000');
  assert.equal(new BluOsReadClient({ host: 'fe80::1', port: 11010 }).origin, 'http://[fe80::1]:11010');
  assert.equal(new BluOsReadClient({ host: '[fe80::1]' }).origin, 'http://[fe80::1]:11000');
});

test("bluos read client: an unreachable player's error names the request, not the player's address", async () => {
  // A port nothing listens on: the connection is refused.
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const client = new BluOsReadClient({ host: '127.0.0.1', port, requestTimeoutMs: 2_000 });
  await assert.rejects(client.status(), (err: unknown) => {
    assert.ok(err instanceof BluOsNetworkError, String(err));
    assert.match(err.message, /^\/Status failed \(ECONNREFUSED\)$/);
    assert.ok(!err.message.includes('127.0.0.1') && !err.message.includes(String(port)));
    return true;
  });
});

test('bluos read client: a reply past the size limit is refused, declared or not', async () => {
  const big = `<status>${'x'.repeat(BLUOS_MAX_REPLY_BYTES)}</status>`;
  await withPlayer(
    (req, res) => {
      if (req.url === '/Status') {
        // Chunked: no Content-Length to refuse it by.
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.write(big.slice(0, big.length / 2));
        res.end(big.slice(big.length / 2));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/xml', 'Content-Length': String(Buffer.byteLength(big)) });
        res.end(big);
      }
    },
    async (client) => {
      await assert.rejects(client.status(), (err: unknown) => err instanceof BluOsHttpError && /too large/.test(err.message));
      await assert.rejects(client.syncStatus(), (err: unknown) => err instanceof BluOsHttpError && /too large/.test(err.message));
    },
  );
});

test('bluos read client: a long poll is given its own timeout plus the grace, a plain read the default', async () => {
  const signals: AbortSignal[] = [];
  const timers: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const fetchImpl = (async (_url: URL, init: RequestInit) => {
    signals.push(init.signal as AbortSignal);
    return new Response(CAPTURED_STATUS_RADIO_STREAM, { status: 200 });
  }) as unknown as typeof fetch;
  const client = new BluOsReadClient({ host: '192.0.2.10', requestTimeoutMs: 4_000, fetchImpl });
  // The timeout is the delay of the timer the request arms.
  globalThis.setTimeout = ((handler: () => void, ms?: number) => {
    timers.push(ms ?? 0);
    return realSetTimeout(handler, ms);
  }) as typeof setTimeout;
  try {
    await client.status({ longPoll: { etag: 'abc', timeoutSec: 100 } });
    await client.status();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  // Only the two request timers: anything else armed meanwhile is not this client's.
  const longPoll = 100_000 + BLUOS_LONG_POLL_GRACE_MS;
  assert.deepEqual(timers.filter((ms) => ms === longPoll || ms === 4_000), [longPoll, 4_000]);
  assert.equal(signals.length, 2);
});
