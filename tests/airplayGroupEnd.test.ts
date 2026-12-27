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
): Promise<{ output: AirPlayOutput; port: number; opened: () => number; ended: () => number; stop: () => void }> {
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
    port,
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
  upsertGroup({ leader: LEADER, members: [LEADER, MEMBER], source: 'manual' });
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

test('another room drives a playing group: every sender plays on, and a room that leaves ends only its own', async () => {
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
  const [first, second, third] = [81, 82, 83];
  const a = await makeRoom(first, ports);
  const b = await makeRoom(second, ports);
  const c = await makeRoom(third, ports);
  const rooms = [a, b, c];
  const { record } = upsertGroup({ leader: first, members: [first, second, third], source: 'manual' });
  const session = {
    zoneId: first,
    stream: { id: 'stream-1' },
    playbackSource: { kind: 'url', url: 'http://localhost/stream.flac' },
  } as unknown as Parameters<AirPlayOutput['play']>[0];
  const counts = (): number[] => rooms.flatMap((room) => [room.opened(), room.ended()]);
  try {
    await a.output.play(session);
    await b.output.play(session);
    await c.output.play(session);
    assert.deepEqual(counts(), [1, 0, 1, 0, 1, 0], 'the three rooms play');

    upsertGroup({ id: record.id, leader: second, members: [first, second, third], source: 'manual' });
    group.handOver(first, second, [first, second, third]);
    assert.equal(await b.output.carryGroup(first), true, 'the room that drives the group now has nothing to start');
    await group.syncCurrentGroup(second);
    assert.deepEqual(counts(), [1, 0, 1, 0, 1, 0], 'no sender starts again');

    upsertGroup({ id: record.id, leader: second, members: [second, third], source: 'manual' });
    await group.syncCurrentGroup(second);
    await a.output.stop(null);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(counts(), [1, 1, 1, 0, 1, 0], 'only the room that left stops');
    assert.equal(c.output.isRunning(), true);

    await b.output.stop(null);
    assert.ok(await waitUntil(() => b.ended() === 1 && c.ended() === 1), 'the group stops from the room that drives it');
  } finally {
    timers.forEach(clearInterval);
    removeGroupByLeader(second);
    for (const room of rooms) {
      await room.output.dispose();
      room.stop();
    }
  }
});

test('a room whose speaker never played hands the group on without the others starting again', async () => {
  // Seen on a speaker that refused every session: the group played in the other rooms, and the
  // room it came from leaving restarted every one of them.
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
  const [first, second, third] = [91, 92, 93];
  const a = await makeRoom(first, ports);
  const b = await makeRoom(second, ports);
  const c = await makeRoom(third, ports);
  const rooms = [a, b, c];
  a.stop();
  const { record } = upsertGroup({ leader: first, members: [first, second, third], source: 'manual' });
  const session = {
    zoneId: first,
    stream: { id: 'stream-1' },
    playbackSource: { kind: 'url', url: 'http://localhost/stream.flac' },
  } as unknown as Parameters<AirPlayOutput['play']>[0];
  try {
    await a.output.play(session);
    await b.output.play(session);
    await c.output.play(session);
    assert.deepEqual([a.opened(), b.opened(), c.opened()], [0, 1, 1], 'the others play');

    // In the order a room leaving puts it: handed on, then out, then the room that drives it now
    // asked to carry it.
    upsertGroup({ id: record.id, leader: second, members: [first, second, third], source: 'manual' });
    assert.equal(group.handOver(first, second, [first, second, third]), true, 'in step as it was');
    upsertGroup({ id: record.id, leader: second, members: [second, third], source: 'manual' });
    await group.syncCurrentGroup(second);
    assert.equal(await b.output.carryGroup(first), true, 'nothing to start');
    await a.output.stop(null);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([b.opened(), b.ended(), c.opened(), c.ended()], [1, 0, 1, 0], 'no sender starts again');
  } finally {
    timers.forEach(clearInterval);
    removeGroupByLeader(second);
    for (const room of rooms) {
      await room.output.dispose();
      room.stop();
    }
  }
});

test('a room rebuilt with a changed config still plays with its group', async () => {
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
  const leader = await makeRoom(LEADER, ports);
  const member = await makeRoom(MEMBER, ports);
  upsertGroup({ leader: LEADER, members: [LEADER, MEMBER], source: 'manual' });
  const session = {
    zoneId: LEADER,
    stream: { id: 'stream-1' },
    playbackSource: { kind: 'url', url: 'http://localhost/stream.flac' },
  } as unknown as Parameters<AirPlayOutput['play']>[0];
  // As a zone rebuild does it: the new output is there before the old one is gone.
  const disposed = member.output.dispose();
  const rebuilt = new AirPlayOutput(MEMBER, 'Room', { host: '127.0.0.1', port: member.port, features: '0x0' }, ports, 25);
  await disposed;
  try {
    await leader.output.play(session);
    assert.deepEqual([leader.opened(), member.opened()], [1, 1]);
  } finally {
    timers.forEach(clearInterval);
    removeGroupByLeader(LEADER);
    await leader.output.dispose();
    await rebuilt.dispose();
    leader.stop();
    member.stop();
  }
});
