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
    packetsSent: 0,
    rejoinTimeline: () => calls.push('rejoinTimeline'),
    markDiscontinuity: () => calls.push('markDiscontinuity'),
    stop: () => undefined,
  };
  internals.ring = { attach: () => undefined, clear: () => calls.push('clear'), detach: () => undefined };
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
  assert.deepEqual(calls, ['rejoinTimeline', 'send']);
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

  assert.deepEqual(calls, ['rejoinTimeline', 'markDiscontinuity', 'send']);
  assert.equal(sender.receiverKnowsPaused(), false);
});

test('a resume without a pause before it is no fresh start', () => {
  const { sender, calls } = prepare();

  sender.resume(new PassThrough());

  assert.deepEqual(calls, ['rejoinTimeline', 'send']);
});

test('a resumed packet is known to sound one lead from now', async () => {
  const FRAMES_PER_PACKET = 352;
  const FRAMES_PER_SECOND = 44_100;
  const LEAD_MS = 500;
  const PACKETS_SENT = 1250; // about ten seconds in
  const TOLERANCE_MS = 20;
  const { sender } = prepare();
  const internals = sender as unknown as Record<string, unknown>;
  (internals.sender as Record<string, unknown>).packetsSent = PACKETS_SENT;

  sender.pause();
  await sleep(30);
  const before = performance.now();
  sender.resume(new PassThrough());

  const nextSoundsAt = (internals.firstSoundsAt as number) + ((PACKETS_SENT * FRAMES_PER_PACKET) / FRAMES_PER_SECOND) * 1000;
  assert.ok(
    Math.abs(nextSoundsAt - (before + LEAD_MS)) < TOLERANCE_MS,
    `next packet sounds ${nextSoundsAt - before} ms from now`,
  );
});

test('a new track for a paused group sets its sender going again', async () => {
  const { sender, calls } = prepare();

  sender.pause();
  await sleep(30);
  calls.length = 0;
  await sender.startForGroup(new PassThrough(), 30, 0n, false);

  assert.deepEqual(calls, ['clear', 'rejoinTimeline', 'markDiscontinuity', 'send']);
});

test('a new track for a playing group only swaps the source', async () => {
  const { sender, calls } = prepare();

  await sender.startForGroup(new PassThrough(), 30, 0n, false);

  assert.deepEqual(calls, ['clear']);
});

test('a control channel that can no longer be read ends the session, and the room is told', async () => {
  const unavailable: string[] = [];
  const sender = new Ap2Sender(
    { host: '127.0.0.1', onUnavailable: (reason) => unavailable.push(reason) },
    { zoneId: 2, zoneName: 'Woonkeuken' },
  );
  let closed = 0;
  const internals = sender as unknown as Record<string, unknown>;
  internals.connection = { sessionUrl: 'rtsp://10.0.0.2/1', rtsp: { request: async () => undefined }, close: () => (closed += 1) };
  internals.sender = { stop: () => undefined };

  (internals.handleSessionEvent as (event: string) => void).call(
    sender,
    'control channel could not be read: control channel out of step: a frame of 21586 bytes',
  );

  assert.equal(closed, 1);
  assert.equal(sender.isRunning(), false);
  assert.equal(unavailable.length, 1);
});

test('in a group a pause ends the session, so play starts the rooms afresh and in step', () => {
  const { sender, requests } = prepare();
  const internals = sender as unknown as { config: { inGroup?: () => boolean } };
  internals.config.inGroup = () => true;
  assert.equal(sender.isRunning(), true);

  sender.pause();

  assert.equal(sender.isRunning(), false, 'a member keeps playing on its own while the session stays');
  assert.equal(requests.some(([method]) => method === 'FLUSH'), false);
});

test('alone a pause keeps the session', async () => {
  const { sender, requests } = prepare();
  const internals = sender as unknown as { config: { inGroup?: () => boolean } };
  internals.config.inGroup = () => false;

  sender.pause();
  await sleep(30);

  assert.equal(sender.isRunning(), true);
  assert.ok(requests.some(([method]) => method === 'FLUSH'));
});

test('a group start after a pause plays nothing this room held from before, as the other rooms do not', async () => {
  // A leader paused in a group: its session was closed, but its buffer still holds audio from before the pause.
  const sender = new Ap2Sender({ host: '127.0.0.1' }, { zoneId: 2, zoneName: 'Woonkeuken' });
  const internals = sender as unknown as {
    ring: { attach(source: NodeJS.ReadableStream): void; bufferedMs: number };
    start: (source: NodeJS.ReadableStream, volume: number) => Promise<boolean>;
  };
  const before = new PassThrough();
  internals.ring.attach(before);
  before.write(Buffer.alloc(44_100 * 4)); // a second of audio
  await sleep(10);
  assert.ok(internals.ring.bufferedMs > 900);

  let heldAtStart = -1;
  internals.start = async () => {
    heldAtStart = internals.ring.bufferedMs;
    return true;
  };
  await sender.startForGroup(new PassThrough(), 50, 0n, true);

  assert.equal(heldAtStart, 0, 'the leftover would play first, and put this room behind the others');
});
