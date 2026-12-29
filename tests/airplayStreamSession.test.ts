import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AirplayStreamSession } from '../src/adapters/outputs/airplay/airplayStreamSession';
import { audioOutputSettings } from '../src/ports/types/audioFormat';
import type { EnginePort } from '../src/ports/EnginePort';

test('airplay stream session uses zone engine stream before local fallback', () => {
  let createLocalSessionCalls = 0;
  let createStreamCalls = 0;
  const sharedSource = new PassThrough();
  const engine: EnginePort = {
    start: () => {
      /* noop */
    },
    startWithHandoff: () => {
      /* noop */
    },
    stop: () => {
      /* noop */
    },
    createStream: () => {
      createStreamCalls += 1;
      return sharedSource;
    },
    createLocalSession: () => {
      createLocalSessionCalls += 1;
      return {
        start: () => {
          /* noop */
        },
        stop: () => {
          /* noop */
        },
        createSubscriber: () => new PassThrough(),
      };
    },
    waitForFirstChunk: async () => false,
    hasSession: () => true,
    getSessionStats: () => [],
    setSessionTerminationHandler: () => {
      /* noop */
    },
    restartZoneForEqualizer: () => false,
    inlineCrossfade: async () => false,
  };

  const session = new AirplayStreamSession(6, engine);
  session.setPlaybackSource(
    {
      kind: 'url',
      url: 'http://stream.example/radio.mp3',
      realTime: true,
    },
    audioOutputSettings,
  );
  const stream = session.getStream();

  assert.ok(stream);
  assert.ok(createStreamCalls >= 1);
  assert.equal(createLocalSessionCalls, 0);
  session.dispose();
});

test('airplay stream session converts the music of a group that has another format', async () => {
  const source = new PassThrough();
  const engine = {
    createStream: () => source,
    getSessionStats: () => [{ profile: 'pcm', startedAt: 1, sampleRate: 48_000, channels: 2, pcmBitDepth: 24 }],
  } as unknown as EnginePort;
  const session = new AirplayStreamSession(6, engine);
  const stream = session.getStream()!;
  let bytes = 0;
  stream.on('data', (chunk: Buffer) => (bytes += chunk.length));
  source.write(Buffer.alloc(4800 * 6));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // A tenth of a second, less the little the filter still waits for.
  assert.ok(bytes > 4340 * 4 && bytes <= 4410 * 4, String(bytes));
  session.dispose();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(source.destroyed, true);
});
