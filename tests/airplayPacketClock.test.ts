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

test('on PTP what was due during a track change is still owed, as the wall clock is the timeline', () => {
  const windows = trackChange(false);
  // The two seconds that arrived go out at once: the receiver places them by the clock.
  assert.ok(windows[0]! > PACKETS_PER_SECOND, `sent ${windows.join(', ')} per 100 ms`);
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
