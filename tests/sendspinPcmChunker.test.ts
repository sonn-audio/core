import assert from 'node:assert/strict';
import { test } from './testHarness';
import { PcmChunker } from '../src/adapters/outputs/sendspin/pcmChunker';

/** `count` stereo 24-bit frames whose six bytes are 0..5, so a slip of any size shows. */
function frames(count: number): Buffer {
  return Buffer.from(Array.from({ length: count * 6 }, (_, index) => index % 6));
}

const startsOnAFrame = (chunk: Buffer): boolean => chunk[0] === 0 && chunk.length % 6 === 0;

test('pcm chunks hold whole frames however the engine cut its own', () => {
  const chunker = new PcmChunker(4 * 6);
  const stream = frames(40);
  const sent: Buffer[] = [];
  // Sizes a pipe hands over: none of them a multiple of a six-byte frame.
  for (let offset = 0, size = 7; offset < stream.length; offset += size, size = size === 7 ? 64 : 7) {
    sent.push(...chunker.push(stream.subarray(offset, offset + size)));
  }
  assert.ok(sent.length > 0);
  assert.ok(sent.every(startsOnAFrame));
  assert.deepEqual(Buffer.concat(sent), stream.subarray(0, sent.length * 24));
});

test('a new stream does not start with what the stream before left over', () => {
  // The stream before ended four bytes into a frame. Carried over, those four bytes put every
  // sample of the next stream out of step: noise for as long as that stream lasted.
  const before = new PcmChunker(4 * 6);
  before.push(frames(5).subarray(0, 28));

  const next = new PcmChunker(4 * 6);
  const sent = next.push(frames(8));
  assert.equal(sent.length, 2);
  assert.ok(sent.every(startsOnAFrame));
});
