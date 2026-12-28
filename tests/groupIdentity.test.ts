import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createGroupManager } from '../src/application/groups/groupManager';
import { createGroupTrackerPort } from '../src/application/groups/groupTrackerPort';
import {
  getAllGroups,
  getGroupById,
  getGroupByZone,
  onGroupChanged,
  removeGroup,
  upsertGroup,
} from '../src/application/groups/groupTracker';
import { createGroupHandlers } from '../src/adapters/loxone/commands/handlers/groupHandlers';
import { ConfigRepository } from '../src/application/config/configRepository';
import { ApiEventHub } from '../src/adapters/http/api/apiEventHub';
import { publishGroupEvents } from '../src/adapters/http/api/groupEvents';
import type { ApiGroup } from '../src/domain/zones/apiTypes';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { NotifierPort } from '../src/ports/NotifierPort';
import type { StoragePort } from '../src/ports/StoragePort';
import type { AudioServerConfig } from '../src/domain/config/types';
import type { ZoneState } from '../src/domain/zones/zoneState';

// A group is the music, not its leader: it has an id of its own that stays while rooms come and
// go and while another room leads it, and a room is in one group at most (#538).

function clearGroups(): void {
  for (const group of getAllGroups()) removeGroup(group.id);
}

function setUp() {
  const zones = new Map<number, ZoneState>(
    [1, 2, 3, 4, 5].map((id) => [id, { id, name: `Zone ${id}`, volume: 30, mode: 'play' } as unknown as ZoneState]),
  );
  const commands: string[] = [];
  const zoneManager = {
    getState: (id: number) => zones.get(id),
    getAllZoneStates: () => [...zones.values()],
    getTechnicalSnapshot: () => null,
    syncGroupMembersToLeader: () => {},
    syncMusicToGroups: () => {},
    applyPatch: () => {},
    handleCommand: (id: number, command: string) => commands.push(`${id}:${command}`),
    showOwnQueueAfterGroup: () => {},
  } as unknown as ZoneManagerFacade;
  const cfg = { groups: { mixedGroupEnabled: false, powerGroups: [], audioGroups: [] } } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (fn: (c: AudioServerConfig) => unknown) => {
      await fn(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
  const groupManager = createGroupManager({
    notifier: { notifyAudioSyncEvent: () => {} } as unknown as NotifierPort,
    airplayGroup: { syncCurrentGroup: async () => {}, stopGroupMembers: async () => {} } as never,
    configPort,
  });
  groupManager.initOnce({ zoneManager });
  const handlers = createGroupHandlers(zoneManager, groupManager, configPort, createGroupTrackerPort());
  const cleanUp = () => {
    groupManager.reconcileFixedGroups([]);
    clearGroups();
  };
  return { cfg, groupManager, handlers, commands, cleanUp };
}

test('a room taken into another group leaves the first, which plays on without it (#538)', () => {
  try {
    const first = upsertGroup({ leader: 1, members: [1, 2, 3], source: 'manual' }).record;
    const second = upsertGroup({ leader: 4, members: [4, 3], source: 'manual' }).record;
    assert.deepEqual(getGroupById(first.id)?.members, [1, 2], 'one group per room');
    assert.equal(getGroupByZone(3)?.id, second.id);

    // Left with its leader alone it is no group.
    upsertGroup({ leader: 4, members: [4, 2], source: 'manual' });
    assert.equal(getGroupById(first.id), undefined);
    assert.equal(getGroupByZone(1), undefined);
    assert.equal(getAllGroups().filter((group) => group.members.includes(2)).length, 1);
  } finally {
    clearGroups();
  }
});

test('a group keeps its id when another room leads it (#538)', () => {
  const told: string[] = [];
  const off = onGroupChanged((event, leader, record, previous) =>
    told.push(`${event}:${leader}:${record.id}:${previous?.leader ?? '-'}`),
  );
  try {
    const { record } = upsertGroup({ leader: 1, members: [1, 2], source: 'manual' });
    told.length = 0;
    upsertGroup({ id: record.id, leader: 2, members: [2, 1], source: 'manual' });
    assert.equal(getGroupByZone(1)?.id, record.id);
    assert.equal(getGroupByZone(1)?.leader, 2);
    // The group and its music go on: one update, which says who drove it before.
    assert.deepEqual(told, [`update:2:${record.id}:1`]);
  } finally {
    off();
    clearGroups();
  }
});

test('the app editing a group keeps its id and its music, and stops nobody who stays (#538)', async () => {
  const { handlers, commands, cleanUp } = setUp();
  try {
    const made = JSON.stringify(await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/1,2,3'));
    const id = (made.match(/grp-[^"\\]+/) ?? [])[0]!;
    commands.length = 0;

    // Edited from another room, which the app lists first: the music stays the group's.
    const edited = JSON.stringify(await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}/2,1`));
    assert.match(edited, new RegExp(id), 'the same group');
    assert.equal(getGroupByZone(1)?.leader, 1, 'it plays through the same room');
    assert.deepEqual(commands, ['3:stop'], 'only the room that is out stops');

    // A new room listed first joins the group's music.
    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}/4,2,1`);
    assert.equal(getGroupByZone(4)?.leader, 1);

    // The room it played through left: it goes on through a room that was in it, not the new one.
    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}/5,4,2`);
    assert.equal(getGroupByZone(5)?.id, id);
    assert.equal(getGroupByZone(5)?.leader, 4);

    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}`);
    assert.equal(getGroupByZone(1), undefined, 'the app ungroups it by that id');
  } finally {
    cleanUp();
  }
});

test('the app leaving one room in a group takes the group down, that room playing on (#538)', async () => {
  const { handlers, commands, cleanUp } = setUp();
  try {
    const made = JSON.stringify(await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/1,2'));
    const id = (made.match(/grp-[^"\\]+/) ?? [])[0]!;
    commands.length = 0;

    // The room it played through is the one taken out: the other plays the music on, alone.
    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}/2`);
    assert.equal(getGroupById(id), undefined, 'one room is no group, as on the Audioserver');
    assert.equal(getGroupByZone(2), undefined);
    assert.deepEqual(commands, ['1:stop'], 'only the room that is out stops');

    // Nor is one room asked for as a new group.
    await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/3');
    assert.equal(getGroupByZone(3), undefined);
  } finally {
    cleanUp();
  }
});

test('a room going over to another group is not stopped on the way (#538)', () => {
  const { groupManager, commands, cleanUp } = setUp();
  try {
    groupManager.upsert({ leader: 1, members: [1, 2], source: 'manual' });
    commands.length = 0;
    groupManager.upsert({ leader: 4, members: [4, 2], source: 'manual' });
    assert.deepEqual(getGroupByZone(2)?.members, [4, 2]);
    assert.equal(getGroupByZone(1), undefined, 'the group it left is gone with one room in it');
    assert.deepEqual(commands, [], 'the room plays the new music, and the old leader plays on');
  } finally {
    cleanUp();
  }
});

test('the groups made in sonn are stored as they are now, by id (#538)', async () => {
  const { cfg, groupManager, cleanUp } = setUp();
  try {
    const first = groupManager.upsert({ leader: 1, members: [1, 2, 3], source: 'manual' })!;
    groupManager.upsert({ leader: 4, members: [4, 3], source: 'manual' });
    await new Promise((resolve) => setImmediate(resolve));
    const stored = cfg.groups?.audioGroups ?? [];
    assert.deepEqual(
      stored.map((group) => [group.origin, group.members, group.id === first.id]),
      [
        [1, [1, 2], true],
        [4, [4, 3], false],
      ],
      'the room the second group took is gone from the first in the store too',
    );
  } finally {
    cleanUp();
  }
});

test('a group stored before groups had an id or an origin of their own keeps them (#538)', async () => {
  const stored = {
    groups: {
      audioGroups: [
        { leader: 1, members: [1, 2], externalId: 'grp-1-sendspin-abc' },
        { leader: 3, members: [3, 4] },
        { id: 'grp-5', origin: 5, members: [5, 6] },
      ],
    },
  };
  const storage = {
    readJson: async () => JSON.parse(JSON.stringify(stored)),
    writeJson: async () => {},
  } as unknown as StoragePort;
  const cfg = await new ConfigRepository(storage).load();
  assert.deepEqual(cfg.groups?.audioGroups, [
    { id: 'grp-1-sendspin-abc', origin: 1, members: [1, 2] },
    { id: 'grp-5', origin: 5, members: [5, 6] },
  ]);
});

test('a group change reaches the API as a group event, music from another room as one change (#538)', () => {
  const events: string[] = [];
  const hub = new ApiEventHub();
  const unsubscribe = hub.subscribe((event) => {
    if (event.type === 'group.changed') events.push(`changed:${event.group.id}:${event.group.origin}`);
    if (event.type === 'group.removed') events.push(`removed:${event.id}`);
  });
  const lookup = (zoneId: number): ApiGroup | null => {
    const group = getGroupByZone(zoneId);
    return group && group.members.length > 1
      ? { id: group.id, kind: 'sonn', members: group.members, origin: group.leader, volume: 0 }
      : null;
  };
  const off = publishGroupEvents(hub, createGroupTrackerPort(), lookup);
  try {
    const { record } = upsertGroup({ leader: 1, members: [1, 2], source: 'manual' });
    upsertGroup({ id: record.id, leader: 2, members: [2, 1], source: 'manual' });
    removeGroup(record.id);
    assert.deepEqual(events, [`changed:${record.id}:1`, `changed:${record.id}:2`, `removed:${record.id}`]);
  } finally {
    off();
    unsubscribe();
    clearGroups();
  }
});
