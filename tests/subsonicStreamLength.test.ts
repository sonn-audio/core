import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { SubsonicStreamHandler } from '../src/adapters/subsonic/subsonicStreamHandler';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';

// The transcode is made on the fly, so its size is a guess until it is done. HTTP takes a
// Content-Length as a promise, which is why these run against a real server and client.

const SENT = 1000;

/** Streams `SENT` bytes for a track whose metadata promises far more. */
async function fetchTranscode(estimateLength: boolean): Promise<{
  length: string | null;
  received: number | 'broken';
  ms: number;
}> {
  const engine = {
    createLocalSession: () => ({
      start: () => undefined,
      stop: () => undefined,
      createSubscriber: () => {
        const stream = new PassThrough();
        stream.end(Buffer.alloc(SENT));
        return stream;
      },
    }),
  } as unknown as EnginePort;
  const content = {
    resolvePlaybackSource: async () => ({ playbackSource: { kind: 'url', url: 'http://x' } }),
    resolveMetadata: async () => ({ duration: 200 }),
  } as unknown as ContentPort;
  const handler = new SubsonicStreamHandler(engine, content);

  const server = http.createServer((req, res) => {
    void handler.serve(req, res, 'applemusic:track:1', { estimateLength });
  });
  // As the gateway sets it: a wait for missing bytes would last this long.
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      signal: AbortSignal.timeout(5_000),
    });
    const received = await res.arrayBuffer().then(
      (body) => body.byteLength,
      () => 'broken' as const,
    );
    return { length: res.headers.get('content-length'), received, ms: Date.now() - started };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('subsonic stream: a transcode promises no length and ends when the audio ends', async () => {
  const result = await fetchTranscode(false);
  assert.equal(result.length, null);
  assert.equal(result.received, SENT);
});

test('subsonic stream: an estimated length is sent on request and never holds the client', async () => {
  const result = await fetchTranscode(true);
  assert.ok(Number(result.length) > SENT, 'the estimate is sent');
  assert.ok(result.ms < 3_000, `the connection closes at the end of the audio (${result.ms} ms)`);
});
