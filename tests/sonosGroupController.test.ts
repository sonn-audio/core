import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosGroupController, type SonosGroupParticipant } from '../src/application/outputs/sonosGroupController';
import { removeGroupByLeader, upsertGroup } from '../src/application/groups/groupTracker';

// High ids so the process-wide group tracker cannot collide with another test file's zones.
const OLD_LEADER = 961;
const NEW_LEADER = 962;

type Calls = string[];

function speaker(zoneId: number, calls: Calls): SonosGroupParticipant {
  return {
    getZoneId: () => zoneId,
    ensureDeviceInfo: async () => `RINCON_${zoneId}`,
    getDeviceUdn: () => `RINCON_${zoneId}`,
    getS2GroupId: () => null,
    joinToLeader: async (leaderUdn) => {
      calls.push(`${zoneId} joins ${leaderUdn}`);
      return true;
    },
    joinToLeaderS2: async () => false,
    leaveGroup: async () => {
      calls.push(`${zoneId} leaves`);
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function fixedGroup(leader: number): void {
  upsertGroup({ leader, members: [OLD_LEADER, NEW_LEADER], backend: 'sonos', externalId: 'fixed-961', source: 'fixed' });
}

test('a fixed group led by another of its rooms keeps its speakers together (#524)', async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  controller.register(OLD_LEADER, speaker(OLD_LEADER, calls));
  controller.register(NEW_LEADER, speaker(NEW_LEADER, calls));
  try {
    fixedGroup(OLD_LEADER);
    await settle();
    calls.length = 0;

    // What leadFixedGroup does: the group comes down and goes up again around the new leader.
    removeGroupByLeader(OLD_LEADER);
    fixedGroup(NEW_LEADER);
    await settle();

    assert.deepEqual(calls, [`${OLD_LEADER} joins RINCON_${NEW_LEADER}`]);
  } finally {
    removeGroupByLeader(NEW_LEADER);
    removeGroupByLeader(OLD_LEADER);
    controller.unregister(OLD_LEADER);
    controller.unregister(NEW_LEADER);
  }
});

test('the rooms of a group that is gone leave it', async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  controller.register(OLD_LEADER, speaker(OLD_LEADER, calls));
  controller.register(NEW_LEADER, speaker(NEW_LEADER, calls));
  try {
    fixedGroup(OLD_LEADER);
    await settle();
    calls.length = 0;

    removeGroupByLeader(OLD_LEADER);
    await settle();

    assert.deepEqual(calls, [`${NEW_LEADER} leaves`]);
  } finally {
    removeGroupByLeader(OLD_LEADER);
    controller.unregister(OLD_LEADER);
    controller.unregister(NEW_LEADER);
  }
});
