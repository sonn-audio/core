import assert from 'node:assert/strict';
import { createGroupManager } from '../src/application/groups/groupManager';
import { getGroupByZone } from '../src/application/groups/groupTracker';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { NotifierPort } from '../src/ports/NotifierPort';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import { test } from './testHarness';

test('a group changed twice within a second syncs its AirPlay rooms after the second change too', async () => {
  const synced: string[] = [];
  const groupManager = createGroupManager({
    notifier: { notifyAudioSyncEvent: () => {} } as unknown as NotifierPort,
    airplayGroup: {
      syncCurrentGroup: async (leader: number) => {
        synced.push(getGroupByZone(leader)?.members.join() ?? 'none');
      },
      stopGroupMembers: async () => {},
    } as any,
    configPort: { updateConfig: async () => ({}) } as unknown as ConfigPort,
  });
  groupManager.initOnce({
    zoneManager: {
      getState: () => undefined,
      getAllZoneStates: () => [],
      getTechnicalSnapshot: () => null,
      syncGroupMembersToLeader: () => {},
      syncMusicToGroups: () => {},
      showOwnQueueAfterGroup: () => {},
      applyPatch: () => {},
      handleCommand: () => {},
    } as unknown as ZoneManagerFacade,
  });
  const change = (members: number[]) =>
    groupManager.upsert({ leader: 71, members, source: 'manual' });
  try {
    change([71, 72]);
    change([71, 72, 73]);
    change([71, 72, 73, 74]);
    assert.deepEqual(synced, ['71,72'], 'the first change goes through at once');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(synced, ['71,72', '71,72,73,74'], 'the later ones together, with the last members');
  } finally {
    groupManager.removeGroup(71);
  }
});
