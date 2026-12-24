import assert from 'node:assert/strict';
import type { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { SendspinClient, type StreamFormat } from '../src/adapters/inputs/musicassistant/sendspinClient';
import { MusicAssistantStreamService } from '../src/adapters/inputs/musicassistant/musicAssistantStreamService';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { createLogger } from '../src/shared/logging/logger';

type Wire = { handleJsonMessage(raw: string): void; handleBinaryMessage(buf: Buffer): void };
type Started = { stream: PassThrough; fmt: StreamFormat };

const log = createLogger('Test', 'MusicAssistant');

function makeClient(onStart: (started: Started) => void = () => undefined) {
  const client = new SendspinClient('127.0.0.1', 1, 'token', 'player', 1, 'spotify@musicassistant', log, {
    start: (_zoneId, _playerId, stream, fmt) => onStart({ stream, fmt }),
  });
  const wire = client as unknown as Wire;
  return {
    client,
    start: (sampleRate = 48000) =>
      wire.handleJsonMessage(
        JSON.stringify({
          type: 'stream/start',
          payload: { player: { codec: 'pcm', sample_rate: sampleRate, channels: 2, bit_depth: 16 } },
        }),
      ),
    send: (type: string) => wire.handleJsonMessage(JSON.stringify({ type })),
    audio: (text: string) =>
      wire.handleBinaryMessage(Buffer.concat([Buffer.from([4]), Buffer.alloc(8), Buffer.from(text)])),
  };
}

const read = (stream: PassThrough): string => String(stream.read() ?? '');

for (const type of ['stream/end', 'stream/clear']) {
  test(`audio queued before a ${type} is not played in front of the next track (#533)`, () => {
    const started: Started[] = [];
    const ma = makeClient((s) => started.push(s));
    ma.start();
    ma.audio('old!');
    ma.send(type);
    ma.start();
    ma.audio('new!');
    assert.equal(started.length, 2);
    assert.equal(read(started[1]!.stream), 'new!');
    // The running session still reads the old one until it is replaced.
    assert.equal(started[0]!.stream.destroyed, false);
  });
}

test('audio after a stream/clear starts the zone again in the same format (#533)', () => {
  const started: Started[] = [];
  const ma = makeClient((s) => started.push(s));
  ma.start(48000);
  ma.audio('old!');
  ma.send('stream/clear');
  ma.audio('new!');
  assert.equal(started.length, 2);
  assert.equal(started[1]!.fmt.sampleRate, 48000);
  assert.equal(read(started[1]!.stream), 'new!');
});

test('a track picked while MA plays gets the new stream, not the running one (#533)', async () => {
  const configPort = {
    getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }),
    getConfig: () => ({ zones: [], content: {} }),
    getZones: () => [],
  } as unknown as ConfigPort;
  const service = new MusicAssistantStreamService({ onOutputError: () => undefined } as never, configPort);
  const ma = makeClient();
  ma.start();
  ma.audio('old!');
  const internals = service as unknown as Record<string, unknown>;
  internals.getApi = () => ({
    connect: async () => undefined,
    // MA swaps the stream while the call is still open.
    playMedia: async () => {
      ma.send('stream/end');
      ma.start();
      ma.audio('new!');
      return true;
    },
  });
  internals.decodeMediaId = () => 'library://track/2';
  internals.enrichMetadataFromApi = async () => undefined;
  internals.resolveMaPlayerId = async () => 'player';
  (ma.client as unknown as { ready: boolean }).ready = true;
  (internals.streams as Map<number, unknown>).set(1, { playerId: 'player' });
  (internals.sendspinClients as Map<number, unknown>).set(1, ma.client);

  const result = await service.startStreamForAudiopath(1, 'Hall', 'track', { zoneConfig: {} as never });
  const source = result.playbackSource;
  assert.ok(source?.kind === 'pipe' && source.stream);
  assert.equal(read(source.stream as PassThrough), 'new!');
});
