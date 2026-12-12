import assert from 'node:assert/strict';
import { test } from './testHarness';
import { parseCapabilities } from '@sonn-audio/node-slimproto';
import { reportedMaxSampleRate } from '../src/adapters/outputs/squeezelite/squeezeliteOutput';

// Squeezelite states its highest rate in the HELO, and the library keeps it as text. Only a number
// was accepted, so a player that takes 24-bit/192 kHz was sent 16 bits at the base rates (#509).

/** A HELO as squeezelite sends it: 36 bytes of fixed fields, then the capability list. */
function playerWith(capabilities: string) {
  const helo = Buffer.concat([Buffer.alloc(36), Buffer.from(capabilities)]);
  return { capabilities: parseCapabilities(helo) } as never;
}

test('squeezelite: the rate a player reports in its HELO is read as a number', () => {
  const caps = 'Model=squeezelite,ModelName=SqueezeLite,MaxSampleRate=192000,aac,ogg,flc,aif,pcm,mp3';
  assert.equal(reportedMaxSampleRate(playerWith(caps)), 192000);
});

test('squeezelite: a player that reports no rate, or nothing usable, stays on the base rates', () => {
  assert.equal(reportedMaxSampleRate(playerWith('Model=baby,flc,pcm,mp3')), null);
  assert.equal(reportedMaxSampleRate(playerWith('Model=squeezelite,MaxSampleRate=abc,flc')), null);
  assert.equal(reportedMaxSampleRate(playerWith('Model=squeezelite,MaxSampleRate=22050,flc')), null);
  assert.equal(reportedMaxSampleRate(null), null);
});
