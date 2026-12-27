import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SendspinOutput } from '../src/adapters/outputs/sendspin/sendspinOutput';
import { zoneSessionKey } from '../src/ports/types/SessionKey';
import { AudioCodec } from '@sonn-audio/node-sendspin';

// A room whose group's music it now drives, the room that did having left, started its stream in
// the format it would pick for a fresh play. When that differed from what the engine made, the
// engine started over, and a Spotify stream cannot: silence until pause and play. The clients also
// still held the stream from the room before (#538).

const running = { profile: 'pcm', startedAt: 1, sampleRate: 44100, channels: 2, pcmBitDepth: 16 };

function bareOutput(state: string | null, declared: unknown[]) {
  const calls: string[] = [];
  const out = Object.create(SendspinOutput.prototype) as any;
  Object.assign(out, {
    zoneId: 2,
    ports: {
      audioManager: {
        keyOfRoom: zoneSessionKey,
        getSession: () => (state ? { state, playbackSource: { kind: 'pipe' } } : null),
      },
      engine: { getSessionStats: () => [running] },
    },
  });
  out.claimOwnership = () => calls.push('claim');
  out.endClientStreams = () => calls.push('end');
  out.getDeclaredFormats = () => declared;
  out.groupMembersAccept = () => true;
  out.startPlaying = async (_session: unknown, options: unknown) => {
    calls.push(`start ${JSON.stringify(options)}`);
  };
  return { out, calls };
}

test('a sendspin room carrying its group ends the old stream and starts in the running format', async () => {
  const { out, calls } = bareOutput('playing', [
    { codec: 'pcm', sample_rate: 44100, channels: 2, bit_depth: 16 },
    { codec: 'pcm', sample_rate: 44100, channels: 2, bit_depth: 24 },
  ]);
  assert.equal(await out.carryGroup(1), true);
  assert.deepEqual(calls, [
    'claim',
    'end',
    `start ${JSON.stringify({ formatOverride: { codec: AudioCodec.PCM, sampleRate: 44100, channels: 2, bitDepth: 16 } })}`,
  ]);
});

test('a sendspin room carrying its group picks its own format when its client does not take the running one', async () => {
  const { out, calls } = bareOutput('playing', [
    { codec: 'pcm', sample_rate: 48000, channels: 2, bit_depth: 24 },
  ]);
  assert.equal(await out.carryGroup(1), true);
  assert.deepEqual(calls, ['claim', 'end', 'start {}']);
});

test('a sendspin room carries nothing when the music is not playing', async () => {
  for (const state of [null, 'paused']) {
    const { out, calls } = bareOutput(state, []);
    assert.equal(await out.carryGroup(1), false);
    assert.deepEqual(calls, []);
  }
});
