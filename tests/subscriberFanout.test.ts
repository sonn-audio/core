import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SubscriberFanout } from '../src/engine/subscriberFanout';

function fanout(): SubscriberFanout {
  return new SubscriberFanout(
    { pause: () => undefined, resume: () => undefined },
    { debug: () => undefined },
    1 << 20,
  );
}

test('the fanout notes when the last subscriber left, not when one of several did', async () => {
  const subject = fanout();
  assert.equal(subject.lastEmptiedAt, null);
  const first = subject.attach({ zoneId: 1, profile: 'mp3', sessionBufferedBytes: 0 });
  const second = subject.attach({ zoneId: 1, profile: 'mp3', sessionBufferedBytes: 0 });
  first.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(subject.lastEmptiedAt, null);
  const before = Date.now();
  second.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok((subject.lastEmptiedAt ?? 0) >= before);
});
