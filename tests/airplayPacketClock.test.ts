import assert from 'node:assert/strict';
import { test } from './testHarness';
import { PacketClock } from '../src/adapters/outputs/airplay/packetClock';

const FRAMES_PER_PACKET = 352;
const BYTES_PER_PACKET = FRAMES_PER_PACKET * 4;
const PACKETS_PER_SECOND = 44_100 / FRAMES_PER_PACKET;
const LEAD_MS = 500;

/** A ring that holds whole packets, filled by the test. */
function packetSource() {
  let available = 0;
  return {
    add: (packets: number) => {
      available += packets;
    },
    take: (size: number) => {
      if (available <= 0) return null;
      available -= 1;
      return Buffer.alloc(size);
    },
    get available() {
      return available;
    },
  };
}

/** The same ring, handing out packets that are not silence. */
function audible(source: ReturnType<typeof packetSource>) {
  return { take: (size: number) => source.take(size)?.fill(1) ?? null };
}

/**
 * The track change of #502: a second of a track with the ring well filled, three seconds in which
 * the next one starts and nothing arrives, then two seconds of it at once, as the engine delivers.
 * Returns the packets sent in each 100 ms window after the new audio arrived.
 */
function trackChange(timelineIsStream: boolean): number[] {
  const clock = new PacketClock(FRAMES_PER_PACKET, BYTES_PER_PACKET);
  const source = packetSource();
  let sent = 0;
  const send = () => {
    sent += 1;
  };
  clock.restart(0);
  source.add(Math.ceil(PACKETS_PER_SECOND * 1.5));
  let now = 0;
  for (; now <= 1000; now += 4) clock.pump(source, send, LEAD_MS, timelineIsStream, now);
  while (source.available > 0) source.take(BYTES_PER_PACKET); // rebind clears the ring
  for (; now <= 4000; now += 4) clock.pump(source, send, LEAD_MS, timelineIsStream, now);

  source.add(Math.ceil(PACKETS_PER_SECOND * 2));
  const windows: number[] = [];
  for (let w = 0; w < 10; w++) {
    const before = sent;
    for (const end = now + 100; now < end; now += 4) clock.pump(source, send, LEAD_MS, timelineIsStream, now);
    windows.push(sent - before);
  }
  return windows;
}

test('after a track change the stream goes out at the pace it plays, when the stream is the timeline (#502)', () => {
  const windows = trackChange(true);
  const perWindow = PACKETS_PER_SECOND / 10;
  for (const count of windows) {
    assert.ok(Math.abs(count - perWindow) <= 1.5, `sent ${windows.join(', ')} per 100 ms, expected ~${perWindow.toFixed(1)}`);
  }
});

test('on PTP a source ahead of realtime pays back a short gap itself, without silence', () => {
  const clock = new PacketClock(FRAMES_PER_PACKET, BYTES_PER_PACKET);
  const source = packetSource();
  let silence = 0;
  const send = (pcm: Buffer) => {
    if (pcm.every((byte) => byte === 0)) silence += 1;
  };
  clock.restart(0);
  source.add(Math.ceil(PACKETS_PER_SECOND * 1.5));
  let now = 0;
  for (; now <= 1000; now += 4) clock.pump(audible(source), send, LEAD_MS, false, now);
  // 200 ms without audio, less than what silence is sent for, then a second of it at once.
  for (; now <= 1200; now += 4) clock.pump(audible(source), send, LEAD_MS, false, now);
  source.add(Math.ceil(PACKETS_PER_SECOND));
  for (; now <= 1400; now += 4) clock.pump(audible(source), send, LEAD_MS, false, now);
  assert.equal(silence, 0);
  assert.equal(clock.silencePackets, 0);
  assert.ok(source.available > 0, 'the ring holds audio again, so the stream is back on the clock');
});

/**
 * The stall of #522: a source that runs ahead, two seconds in which nothing arrives, and from
 * then on audio in realtime only. Returns how far behind the clock the stream is, in ms, at the
 * end of each second after the stall.
 */
function stallThenRealtime(timelineIsStream: boolean): { lagMs: number[]; silencePackets: number } {
  const clock = new PacketClock(FRAMES_PER_PACKET, BYTES_PER_PACKET);
  const source = packetSource();
  let sent = 0;
  const send = () => {
    sent += 1;
  };
  const lagMs = (now: number) => now + LEAD_MS - (sent / PACKETS_PER_SECOND) * 1000;
  clock.restart(0);
  source.add(Math.ceil(PACKETS_PER_SECOND * 1.5));
  let now = 0;
  for (; now <= 3000; now += 4) clock.pump(source, send, LEAD_MS, timelineIsStream, now);

  const lags: number[] = [];
  let fed = 0;
  const resumedAt = now;
  for (let second = 0; second < 5; second++) {
    for (const end = now + 1000; now < end; now += 4) {
      const due = Math.floor(((now - resumedAt) / 1000) * PACKETS_PER_SECOND);
      source.add(due - fed);
      fed = due;
      clock.pump(source, send, LEAD_MS, timelineIsStream, now);
    }
    lags.push(lagMs(now));
  }
  return { lagMs: lags, silencePackets: clock.silencePackets };
}

test('on PTP a stream that fell behind in a stall is put back on the clock with silence (#522)', () => {
  const { lagMs, silencePackets } = stallThenRealtime(false);
  // Behind by more than the lead, every packet would reach the receiver after its moment.
  for (const lag of lagMs) {
    assert.ok(lag <= LEAD_MS / 2 + 10, `${lagMs.map((ms) => ms.toFixed(0)).join(', ')} ms behind after the stall`);
  }
  assert.ok(silencePackets > 0);
});

test('where the stream is the timeline a stall is not filled with silence', () => {
  assert.equal(stallThenRealtime(true).silencePackets, 0);
});

test('a fresh stream is handed the lead at once and then the pace it plays', () => {
  const clock = new PacketClock(FRAMES_PER_PACKET, BYTES_PER_PACKET);
  const source = packetSource();
  source.add(1000);
  let sent = 0;
  clock.restart(0);
  clock.pump(source, () => (sent += 1), LEAD_MS, true, 0);
  assert.equal(sent, Math.ceil((PACKETS_PER_SECOND * LEAD_MS) / 1000));
  for (let now = 4; now <= 1000; now += 4) clock.pump(source, () => (sent += 1), LEAD_MS, true, now);
  assert.equal(sent, Math.ceil((PACKETS_PER_SECOND * (LEAD_MS + 1000)) / 1000));
});
