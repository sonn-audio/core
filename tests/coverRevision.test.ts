import assert from 'node:assert/strict';
import { test } from './testHarness';
import { withCoverRevision } from '../src/shared/coverArt';

test('a cover on a fixed address gets a number of its own', () => {
  assert.equal(withCoverRevision('http://speaker/cover.jpg?cb=1', { cb: '2' }), 'http://speaker/cover.jpg?cb=2');
  assert.equal(withCoverRevision('/cover.jpg', { cb: '2' }), '/cover.jpg?cb=2');
});

test('a signed cover address is not touched, a parameter more has it refused', () => {
  const signed = 'https://store.example/image?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=a%2Fb&X-Amz-Signature=f2da';
  assert.equal(withCoverRevision(signed, { cb: '30', album: 'unknown' }), signed);
});
