import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { AirPlayReceiver } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import { AirplayLaneSender } from '../src/adapters/outputs/airplay/laneSender';
import { removeGroupByLeader, upsertGroup } from '../src/application/groups/groupTracker';
import { createAirplayGroupController } from '../src/application/outputs/airplayGroupController';
import type { AudioManager } from '../src/application/playback/audioManager';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

const LEADER = 73;
const MEMBER = 74;
const RETRY_MS = 50;

const session = {
  zoneId: LEADER,
  stream: { id: 'stream-1' },
  playbackSource: { kind: 'url', url: 'http://localhost/stream.flac' },
} as unknown as Parameters<AirPlayOutput['play']>[0];

/** Plays in a room that is paused or stopped as soon as its receiver sees the session opening. */
async function interruptOpening(action: 'pause' | 'stop', members: number[]): Promise<void> {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const timers: NodeJS.Timeout[] = [];
  Object.assign(ports, {
    airplayGroup: createAirplayGroupController({} as AudioManager),
    engine: {
      ...ports.engine,
      hasSession: () => true,
      createStream: () => {
        const stream = new PassThrough({ highWaterMark: 1 << 22 });
        stream.write(Buffer.alloc(44_100 * 4, 1));
        timers.push(setInterval(() => stream.write(Buffer.alloc(4410 * 4, 1)), 50));
        return stream;
      },
    },
  });
  const cleanups: Array<() => void | Promise<void>> = [];
  const makeRoom = async (zoneId: number, onOpening: () => void): Promise<AirPlayOutput> => {
    let opened = false;
    const receiver = new AirPlayReceiver(
      {
        name: `room ${zoneId}`,
        port: 0,
        onRequest: (info) => {
          if (info.method === 'ANNOUNCE' && !opened) {
            opened = true;
            onOpening();
          }
        },
      },
      () => undefined,
    );
    const { port } = await receiver.start();
    const config = { host: '127.0.0.1', port, features: '0x0' };
    const output = new AirPlayOutput(zoneId, `Room ${zoneId}`, config, ports, 25);
    Object.assign(output, { retryIntervalMs: RETRY_MS });
    cleanups.push(() => output.dispose(), () => receiver.stop());
    return output;
  };
  const leader: AirPlayOutput = await makeRoom(LEADER, () => void leader[action](session));
  for (const member of members) {
    await makeRoom(member, () => undefined);
  }
  if (members.length > 0) {
    upsertGroup({ leader: LEADER, members: [LEADER, ...members], source: 'manual' });
  }
  try {
    await leader.play(session);
    assert.equal(leader.isRunning(), false, `a ${action} should end the session that was opening`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS * 6));
    assert.equal(leader.isRunning(), false, `the room should not start again after a ${action}`);
    if (action === 'pause') {
      await leader.resume(session);
      assert.equal(leader.isRunning(), true, 'the room should resume');
    }
  } finally {
    timers.forEach(clearInterval);
    removeGroupByLeader(LEADER);
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }
}

test('a pause or stop while an AirPlay session is opening ends it', async () => {
  await interruptOpening('pause', []);
  await interruptOpening('stop', []);
});

test('a pause or stop while an AirPlay group is opening does not start the leader again', async () => {
  await interruptOpening('pause', [MEMBER]);
  await interruptOpening('stop', [MEMBER]);
});

for (const action of ['stop', 'pause'] as const) {
  test(`a ${action} ends a start that waits for audio that never comes, and the next start is not turned away`, async () => {
    // As after a radio station that failed: its stream never sends, and the room is stopped.
    const sender = new AirplayLaneSender({ host: '127.0.0.1' }, { zoneId: 75, zoneName: 'Keuken' });
    const internals = sender as unknown as { raop: { start: () => Promise<boolean> } };
    let raopTried = false;
    internals.raop.start = async () => {
      raopTried = true;
      return false;
    };
    const silent = new PassThrough();
    const startedAt = Date.now();
    const first = sender.start(silent, 50);
    await new Promise((resolve) => setTimeout(resolve, 50));
    sender[action]();

    assert.equal(await first, false);
    assert.ok(Date.now() - startedAt < 1000, 'the start should give up at once, not after 15 seconds');
    assert.equal(raopTried, false, `a ${action} is no refusal: the AirPlay 1 lane must not be tried in its place`);

    // The next start reaches a lane again, instead of finding one still busy with the first.
    let reached = false;
    const ap2 = (sender as unknown as { ap2: { start: () => Promise<boolean> } }).ap2;
    ap2.start = async () => {
      reached = true;
      return true;
    };
    assert.equal(await sender.start(new PassThrough(), 50), true);
    assert.equal(reached, true);
    silent.destroy();
  });
}
