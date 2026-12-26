import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { AirPlayReceiver } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import { createAirplayGroupController } from '../src/application/outputs/airplayGroupController';
import type { AudioManager } from '../src/application/playback/audioManager';
import { removeGroupByLeader, upsertGroup } from '../src/application/groups/groupTracker';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

const LEADER = 71;
const MEMBER = 72;

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

/** A receiver that counts the sessions it was told about and the ones it was told have ended. */
async function makeRoom(
  zoneId: number,
  ports: ReturnType<typeof makeOutputPortsFake>,
): Promise<{ output: AirPlayOutput; opened: () => number; ended: () => number; stop: () => void }> {
  const methods: string[] = [];
  const receiver = new AirPlayReceiver(
    { name: `room ${zoneId}`, port: 0, onRequest: (info) => methods.push(info.method) },
    () => undefined,
  );
  const { port } = await receiver.start();
  const output = new AirPlayOutput(
    zoneId,
    `Room ${zoneId}`,
    { host: '127.0.0.1', port, features: '0x0' },
    ports,
    25,
  );
  const count = (method: string): number => methods.filter((entry) => entry === method).length;
  return {
    output,
    opened: () => count('RECORD'),
    ended: () => count('TEARDOWN'),
    stop: () => receiver.stop(),
  };
}

test('a paused or stopped group ends the session in every room, and resumes in every room', async () => {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const group = createAirplayGroupController({} as AudioManager);
  const timers: NodeJS.Timeout[] = [];
  Object.assign(ports, {
    airplayGroup: group,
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
  const leader = await makeRoom(LEADER, ports);
  const member = await makeRoom(MEMBER, ports);
  upsertGroup({ leader: LEADER, members: [LEADER, MEMBER], backend: 'test', source: 'manual' });
  const session = {
    zoneId: LEADER,
    stream: { id: 'stream-1' },
    playbackSource: { kind: 'url', url: 'http://localhost/stream.flac' },
  } as unknown as Parameters<AirPlayOutput['play']>[0];
  try {
    await leader.output.play(session);
    assert.deepEqual([leader.opened(), member.opened()], [1, 1], 'both rooms should play');

    await leader.output.pause(session);
    assert.ok(await waitUntil(() => leader.ended() === 1 && member.ended() === 1), 'pause');
    assert.equal(member.output.isRunning(), false);

    await leader.output.resume(session);
    assert.deepEqual([leader.opened(), member.opened()], [2, 2], 'both rooms should resume');

    await leader.output.stop(session);
    assert.ok(await waitUntil(() => leader.ended() === 2 && member.ended() === 2), 'stop');
    assert.equal(member.output.isRunning(), false);
  } finally {
    timers.forEach(clearInterval);
    removeGroupByLeader(LEADER);
    await leader.output.dispose();
    await member.output.dispose();
    leader.stop();
    member.stop();
  }
});
