import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SendspinOutput } from '../src/adapters/outputs/sendspin/sendspinOutput';
import { zoneSessionKey } from '../src/ports/types/SessionKey';

// A resume burst asked for a stream while one was still starting. The second start was dropped at
// debug level and nothing retried: the zone said it played while nothing more was sent (#457).

function bareOutput() {
  const sessionReads: number[] = [];
  const out = Object.create(SendspinOutput.prototype) as any;
  Object.assign(out, {
    zoneId: 9,
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    primary: { connected: true, session: {} },
    streamStarting: false,
    pendingStart: null,
    streamToken: 0,
    ports: { audioManager: { keyOfRoom: zoneSessionKey, getSession: () => (sessionReads.push(Date.now()), null) } },
  });
  out.isOwner = () => true;
  return { out, sessionReads };
}

test('a sendspin start asked for while another starts runs after it (#457)', async () => {
  const { out, sessionReads } = bareOutput();
  out.streamStarting = true;
  await out.startStream({ preserveAnchor: true });
  assert.equal(sessionReads.length, 0, 'it waits');
  out.streamStarting = false;
  await out.startStream();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sessionReads.length, 2, 'the first one, then the one that waited');
  assert.equal(out.pendingStart, null);
});
