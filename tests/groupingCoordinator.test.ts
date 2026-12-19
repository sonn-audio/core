import assert from 'node:assert/strict';
import { test } from './testHarness';
import { GroupingCoordinator } from '../src/application/zones/GroupingCoordinator';
import { removeGroupByLeader, upsertGroup } from '../src/application/groups/groupTracker';
import type { ZoneState } from '../src/domain/zones/zoneState';

test("a fixed group whose speakers are grouped the other way round does not echo between them (#524)", () => {
  // In sonn the fixed group is led by 3 with 2 in it; on the Sonos devices 2 coordinates and 3
  // follows. A leader's patch went to 2 through sonn's group and back to 3 through the speaker
  // group, without end once it was forced: the group listener died of a full stack and Loxone
  // never heard of the group.
  // Zone ids no other test uses: the group tracker is shared, and its listeners with it.
  const LEADER = 903;
  const MEMBER = 902;
  const states = new Map<number, Partial<ZoneState>>([
    [MEMBER, { mode: 'stop', title: 'Old' }],
    [LEADER, { mode: 'stop', title: 'N-JOY' }],
  ]);
  const applied: Array<{ zoneId: number; patch: Partial<ZoneState> }> = [];
  let coordinator: GroupingCoordinator;
  const applyPatch = (zoneId: number, patch: Partial<ZoneState>, force?: boolean): void => {
    applied.push({ zoneId, patch });
    states.set(zoneId, { ...states.get(zoneId), ...patch });
    // What ZoneStateStore.applyPatch does after applying: hand the patch on to the zone's group.
    coordinator.syncGroupMembersPatch(zoneId, patch, force ?? false);
  };
  coordinator = new GroupingCoordinator({
    getState: (zoneId) => states.get(zoneId) as ZoneState | undefined,
    applyPatch,
    isMemberHeld: () => false,
    speakerGroupMembersOf: (leaderId) => (leaderId === MEMBER ? [LEADER] : []),
  });
  upsertGroup({ leader: LEADER, members: [LEADER, MEMBER], backend: 'Loxone', source: 'fixed', externalId: 'fixed-1' });
  try {
    coordinator.syncGroupMembersToLeader(LEADER);
    assert.deepEqual(
      applied.map((entry) => entry.zoneId),
      [MEMBER],
      'the member takes the leader once, and nothing comes back to the leader',
    );
    assert.equal(states.get(MEMBER)?.title, 'N-JOY');

    applied.length = 0;
    applyPatch(LEADER, { title: 'Next' }, true);
    assert.deepEqual(applied.map((entry) => entry.zoneId), [LEADER, MEMBER]);
  } finally {
    removeGroupByLeader(LEADER);
  }
});
