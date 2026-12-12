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
  // No real send loop in a test, and a short wait before the receiver is told.
  internals.startSendLoop = () => calls.push('send');
  internals.pauseFlushDelayMs = 10;
  return { sender, requests, calls };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('a pause that lasts is passed on to the receiver as a flush at the next packet', async () => {
  const { sender, requests } = prepare();

  sender.pause();
  assert.deepEqual(requests, []);
  assert.equal(sender.receiverKnowsPaused(), false);
  await sleep(30);

  assert.deepEqual(requests, [['FLUSH', { 'RTP-Info': 'seq=41168;rtptime=550880' }]]);
  assert.equal(sender.receiverKnowsPaused(), true);
});

test('a quick pause and play never reaches the receiver, and resumes as it was', async () => {
  const { sender, requests, calls } = prepare();

  sender.pause();
  sender.resume(new PassThrough());
  await sleep(30);

  assert.deepEqual(requests, []);
  assert.deepEqual(calls, ['send']);
});

test('a second pause sends no second flush', async () => {
  const { sender, requests } = prepare();

  sender.pause();
  sender.pause();
  await sleep(30);

  assert.equal(requests.length, 1);
});

test('the audio after a flushed pause starts afresh', async () => {
  const { sender, calls } = prepare();

  sender.pause();
  await sleep(30);
  sender.resume(new PassThrough());

  assert.deepEqual(calls, ['markDiscontinuity', 'send']);
  assert.equal(sender.receiverKnowsPaused(), false);
});

test('a resume without a pause before it is no fresh start', () => {
  const { sender, calls } = prepare();

  sender.resume(new PassThrough());

  assert.deepEqual(calls, ['send']);
});
