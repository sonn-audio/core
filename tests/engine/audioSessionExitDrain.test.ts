import { zoneSessionKey } from '../../src/ports/types/SessionKey';
import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import type { PassThrough } from 'node:stream';
import { test } from '../testHarness';
import { AudioSession } from '../../src/engine/audioSession';
import type { AudioOutputSettings } from '../../src/engine/audioFormat';

const OUTPUT: AudioOutputSettings = {
  sampleRate: 44100,
  channels: 2,
  pcmBitDepth: 16,
  mp3Bitrate: '256k',
  prebufferBytes: 0,
  httpProfile: 'default',
  httpFallbackSeconds: 12 * 3600,
  fixedGainDb: 0,
  httpIcyEnabled: false,
  httpIcyInterval: 16384,
  httpIcyName: 'test',
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

/**
 * A station promo: an unpaced URL source, which the encoder finishes far ahead of the clock while
 * the pacer holds the reader back. The suite stubs ffmpeg, so the test plays the encoder's part.
 */
function promoSession(onTerminated: () => void): { session: AudioSession; encoder: EventEmitter; stdout: PassThrough } {
  const session = new AudioSession(
    zoneSessionKey(1),
    { kind: 'url', url: 'https://example.test/promos/770.flac', realTime: false },
    'mp3',
    onTerminated,
    OUTPUT,
    null,
    false,
  );
  session.start();
  const encoder = (session.process as unknown as { proc: EventEmitter }).proc;
  const stdout = session.process?.stdout as unknown as PassThrough;
  assert.ok(encoder && stdout, 'an mp3 session spawns an encoder');
  return { session, encoder, stdout };
}

test('an encoder that exits with output still unread gets it all to the speaker (#479)', async () => {
  let terminated = 0;
  const { session, encoder, stdout } = promoSession(() => {
    terminated += 1;
  });
  const speaker = session.createSubscriber({ label: 'speaker' });
  assert.ok(speaker);
  let received = 0;
  let ended = false;
  speaker.on('data', (chunk: Buffer) => {
    received += chunk.length;
  });
  speaker.on('end', () => {
    ended = true;
  });

  stdout.write(Buffer.alloc(32_000, 1));
  await settle();
  // The pacer holds the reader back while the encoder writes the rest of the promo and exits.
  (session as unknown as { pauseStdout(): void }).pauseStdout();
  stdout.write(Buffer.alloc(120_000, 2));
  encoder.emit('exit', 0, null);
  await settle();
  assert.equal(terminated, 0, 'the session stays until the encoder has been read to the end');

  stdout.end();
  await settle();
  assert.equal(received, 152_000, 'the speaker gets the whole promo, not the part read before the exit');
  assert.equal(ended, true);
  assert.equal(terminated, 1);
});

test('a stop while an exited encoder is still being read ends the session once', async () => {
  let terminated = 0;
  const { session, encoder, stdout } = promoSession(() => {
    terminated += 1;
  });
  assert.ok(session.createSubscriber({ label: 'speaker' }));
  (session as unknown as { pauseStdout(): void }).pauseStdout();
  stdout.write(Buffer.alloc(64_000, 2));
  encoder.emit('exit', 0, null);
  await settle();

  session.stop(true);
  assert.equal(terminated, 1, 'an exited encoder will not exit again, so the stop tears down itself');
  stdout.end();
  await settle();
  assert.equal(terminated, 1);
});
