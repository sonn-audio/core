import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { Ap2Sender } from '../src/adapters/outputs/airplay/ap2Sender';

/** An AirPlay 2 sender mid-session, with the receiver's control channel recorded. */
function prepare(): { sender: Ap2Sender; requests: Array<[string, Record<string, string> | undefined]>; calls: string[] } {
  const sender = new Ap2Sender({ host: '127.0.0.1' }, { zoneId: 2, zoneName: 'Woonkeuken' });
  const requests: Array<[string, Record<string, string> | undefined]> = [];
  const calls: string[] = [];
  const internals = sender as unknown as Record<string, unknown>;
  internals.connection = {
    sessionUrl: 'rtsp://10.0.0.2/1',
    rtsp: {
      request: async (method: string, options: { headers?: Record<string, string> }) => {
        requests.push([method, options.headers]);
        return { status: 200, reason: 'OK', headers: new Map(), body: Buffer.alloc(0) };
      },
    },
    close: () => undefined,
  };
  internals.sender = {
    flushPoint: { seq: 41168, rtptime: 550880 },
    markDiscontinuity: () => calls.push('markDiscontinuity'),
    stop: () => undefined,
  };
  // No real send loop in a test.
  internals.startSendLoop = () => calls.push('send');
  return { sender, requests, calls };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('a pause is passed on to the receiver as a flush at the next packet', async () => {
  const { sender, requests } = prepare();

  sender.pause();
  await settle();

  assert.deepEqual(requests, [['FLUSH', { 'RTP-Info': 'seq=41168;rtptime=550880' }]]);
});

test('a second pause sends no second flush', async () => {
  const { sender, requests } = prepare();

  sender.pause();
  sender.pause();
  await settle();

  assert.equal(requests.length, 1);
});

test('the audio after a flushed pause starts afresh', () => {
  const { sender, calls } = prepare();

  sender.pause();
  sender.resume(new PassThrough());

  assert.deepEqual(calls, ['markDiscontinuity', 'send']);
});

test('a resume without a pause before it is no fresh start', () => {
  const { sender, calls } = prepare();

  sender.resume(new PassThrough());

  assert.deepEqual(calls, ['send']);
});
