import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SnapcastOutput } from '../src/adapters/outputs/snapcast/snapcastOutput';
import { createSnapcastGroupController } from '../src/application/outputs/snapcastGroupController';
import * as tracker from '../src/application/groups/groupTracker';

// Spotify Connect into a Snapcast zone: a play and the resume right behind it both started a
// stream while neither had registered one yet. Both registered the zone's stream, and the client
// was left with neither: playing, but no sound (#457).

test('a play overtaken by a resume registers one stream, the latest (#457)', async () => {
  const registered: string[] = [];
  const destroyed: string[] = [];
  let created = 0;
  const firstChunks: Array<() => void> = [];
  const ports = {
    snapcastGroup: {
      register: () => undefined,
      unregister: () => undefined,
      buildPlan: () => ({ streamId: '6', clientIds: ['ec:66'], shouldPlay: true, leaderZoneId: null }),
    },
    snapcastCore: {
      setClientLatency: () => undefined,
      clearStream: () => undefined,
      setStream: (_id: string, _zone: number, _settings: unknown, stream: { name: string }) =>
        void registered.push(stream.name),
    },
    audioManager: { keyOfRoom: (zoneId: number) => zoneId },
    engine: {
      createStream: () => {
        const name = `stream-${++created}`;
        return { name, destroy: () => void destroyed.push(name) };
      },
      waitForFirstChunk: () => new Promise<boolean>((resolve) => firstChunks.push(() => resolve(true))),
    },
  } as any;
  const output = new SnapcastOutput(6, 'Pracovna', { clientIds: 'ec:66' }, ports);
  const session = { playbackSource: { kind: 'pipe' } } as any;

  const play = output.play(session);
  const resume = output.resume(session);
  firstChunks.forEach((release) => release());
  await Promise.all([play, resume]);

  assert.deepEqual(registered, ['stream-2'], 'only the latest start reaches the clients');
  assert.ok(destroyed.includes('stream-1'), 'the overtaken one is let go of');
});

test("another room driving a group feeds its clients from the same stream, without a break (#538)", async () => {
  const [A, B, C] = [971, 972, 973];
  const registered: string[] = [];
  const destroyed: string[] = [];
  const mapped: string[] = [];
  let created = 0;
  const ports = {
    snapcastGroup: createSnapcastGroupController(),
    snapcastCore: {
      setClientLatency: () => undefined,
      clearStream: () => undefined,
      releaseStream: () => undefined,
      setClientStream: (clientId: string, streamId: string) => void mapped.push(`${clientId}>${streamId}`),
      setStream: (id: string, zone: number, _settings: unknown, stream: { name: string }, clients: string[]) =>
        void registered.push(`${id}:${zone}:${stream.name}:${[...clients].sort().join(',')}`),
    },
    audioManager: { keyOfRoom: () => 500 },
    engine: {
      createStream: () => {
        const name = `stream-${++created}`;
        return { name, destroy: () => void destroyed.push(name) };
      },
      waitForFirstChunk: async () => true,
    },
  } as any;
  const outputs = new Map([A, B, C].map((id) => [id, new SnapcastOutput(id, `Room ${id}`, { clientIds: `c${id}` }, ports)]));
  const { record } = tracker.upsertGroup({ leader: A, members: [A, B, C], source: 'manual' });
  const groupStream = `group-${record.id}`;
  try {
    await outputs.get(A)!.play({ playbackSource: { kind: 'pipe' } } as any);
    assert.deepEqual(registered, [`${groupStream}:${A}:stream-1:c${A},c${B},c${C}`]);

    registered.length = 0;
    mapped.length = 0;
    tracker.upsertGroup({ id: record.id, leader: C, members: [B, C], source: 'manual' });
    assert.deepEqual(registered, [`${groupStream}:${C}:stream-1:c${B},c${C}`], 'the same stream, fed from C');
    assert.ok(mapped.includes(`c${A}>${A}`), 'the room that left is back on its own stream');
    assert.ok(!mapped.some((m) => m.startsWith(`c${B}>`) && !m.endsWith(groupStream)), 'the others stay');
    assert.equal(await outputs.get(C)!.carryGroup(A), true, 'nothing for C to start');

    await outputs.get(A)!.stop(null);
    assert.deepEqual(destroyed, [], 'the stream lives on in C');
    assert.equal(created, 1);
  } finally {
    tracker.removeGroup(record.id);
    for (const output of outputs.values()) await output.dispose();
  }
});
