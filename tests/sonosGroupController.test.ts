import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosGroupController, type SonosGroupParticipant } from '../src/application/outputs/sonosGroupController';
import { removeGroupByLeader, upsertGroup } from '../src/application/groups/groupTracker';

const THIRD = 963;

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
    delegateCoordinationTo: async (udn, rejoin) => {
      calls.push(`${zoneId} hands to ${udn}${rejoin ? ' and stays' : ''}`);
      return delegates;
    },
  };
}

let delegates = true;

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function fixedGroup(leader: number): void {
  upsertGroup({ leader, members: [OLD_LEADER, NEW_LEADER], id: 'fixed-961', source: 'fixed' });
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

    // What leadFixedGroup does: the same group, driven from another of its rooms. The speakers
    // stay together and play on: the old coordinator hands over and stays.
    fixedGroup(NEW_LEADER);
    await settle();

    assert.deepEqual(calls, [`${OLD_LEADER} hands to RINCON_${NEW_LEADER} and stays`]);
    assert.equal(await controller.carried(speaker(NEW_LEADER, calls)), true, 'nothing to load again');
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

test("the room driving a group's speakers can leave, the speakers playing on (#538)", async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.register(id, speaker(id, calls));
  try {
    const { record } = upsertGroup({ leader: OLD_LEADER, members: [OLD_LEADER, NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    calls.length = 0;

    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    // The old coordinator hands the group over and is out; the third speaker is not touched.
    assert.deepEqual(calls, [`${OLD_LEADER} hands to RINCON_${NEW_LEADER}`]);
    assert.equal(await controller.carried(speaker(NEW_LEADER, calls)), true);

    // A speaker that will not hand over leaves all the same, and the new room starts the music.
    delegates = false;
    calls.length = 0;
    upsertGroup({ id: record.id, leader: THIRD, members: [THIRD, OLD_LEADER], source: 'manual' });
    await settle();
    assert.deepEqual(calls, [
      `${NEW_LEADER} hands to RINCON_${THIRD}`,
      `${NEW_LEADER} leaves`,
      `${OLD_LEADER} joins RINCON_${THIRD}`,
    ]);
    assert.equal(await controller.carried(speaker(THIRD, calls)), false);
  } finally {
    delegates = true;
    removeGroupByLeader(THIRD);
    removeGroupByLeader(NEW_LEADER);
    for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.unregister(id);
  }
});

test("the room that drove a group of two leaves it, and the speakers are apart (#538)", async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  for (const id of [OLD_LEADER, NEW_LEADER]) controller.register(id, speaker(id, calls));
  try {
    const { record } = upsertGroup({ leader: OLD_LEADER, members: [OLD_LEADER, NEW_LEADER], source: 'manual' });
    await settle();
    calls.length = 0;

    // What GroupManager.removeMember does: the music goes to the other room, then the room that
    // left is dropped, and a group of one is no group.
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [OLD_LEADER, NEW_LEADER], source: 'manual' });
    removeGroupByLeader(NEW_LEADER);
    await settle();

    assert.deepEqual(calls, [`${OLD_LEADER} hands to RINCON_${NEW_LEADER}`]);
  } finally {
    removeGroupByLeader(NEW_LEADER);
    removeGroupByLeader(OLD_LEADER);
    for (const id of [OLD_LEADER, NEW_LEADER]) controller.unregister(id);
  }
});

test("the room that drove a larger group leaves it, the rest playing on together (#538)", async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.register(id, speaker(id, calls));
  try {
    const { record } = upsertGroup({ leader: OLD_LEADER, members: [OLD_LEADER, NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    calls.length = 0;

    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [OLD_LEADER, NEW_LEADER, THIRD], source: 'manual' });
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [NEW_LEADER, THIRD], source: 'manual' });
    await settle();

    // The old coordinator is out; the new one does not leave its own group, the third is untouched.
    assert.deepEqual(calls, [`${OLD_LEADER} hands to RINCON_${NEW_LEADER}`]);
  } finally {
    removeGroupByLeader(NEW_LEADER);
    removeGroupByLeader(OLD_LEADER);
    for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.unregister(id);
  }
});

test('a speaker that left its group for the TV is not touched as its room steps out (#545)', async () => {
  const calls: Calls = [];
  const controller = new SonosGroupController();
  const away = new Set<number>();
  controller.setStepOutCheck((zoneId) => away.has(zoneId));
  for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.register(id, speaker(id, calls));
  try {
    const { record } = upsertGroup({ leader: OLD_LEADER, members: [OLD_LEADER, NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    calls.length = 0;

    // The soundbar the group played through went to TV: Sonos took it out and gave the rest a
    // coordinator of its own. Nothing is handed on from it, and it is not taken out again.
    away.add(OLD_LEADER);
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [OLD_LEADER, NEW_LEADER, THIRD], source: 'manual' });
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    assert.deepEqual(calls, []);
    assert.equal(await controller.carried(speaker(NEW_LEADER, calls)), false, 'the room carrying it loads it');

    // A member that went to TV, in a group that is gone with it.
    away.add(THIRD);
    removeGroupByLeader(NEW_LEADER);
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [NEW_LEADER, THIRD], source: 'manual' });
    await settle();
    calls.length = 0;
    removeGroupByLeader(NEW_LEADER);
    await settle();
    assert.deepEqual(calls, []);

    // Back in its group, it follows it again.
    away.clear();
    upsertGroup({ id: record.id, leader: NEW_LEADER, members: [NEW_LEADER, OLD_LEADER], source: 'manual' });
    await settle();
    assert.deepEqual(calls, [`${OLD_LEADER} joins RINCON_${NEW_LEADER}`]);
  } finally {
    removeGroupByLeader(NEW_LEADER);
    removeGroupByLeader(OLD_LEADER);
    for (const id of [OLD_LEADER, NEW_LEADER, THIRD]) controller.unregister(id);
  }
});
