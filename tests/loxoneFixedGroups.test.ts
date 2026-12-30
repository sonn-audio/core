import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createGroupManager } from '../src/application/groups/groupManager';
import { createGroupTrackerPort } from '../src/application/groups/groupTrackerPort';
import { getAllGroups, getGroupByZone, onGroupChanged } from '../src/application/groups/groupTracker';
import { LoxoneConfigService } from '../src/adapters/loxone/services/loxoneConfigService';
import { extractFixedGroupsFromLoxoneConfig } from '../src/adapters/loxone/services/loxoneFixedGroups';
import { createGroupHandlers } from '../src/adapters/loxone/commands/handlers/groupHandlers';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { NotifierPort } from '../src/ports/NotifierPort';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { AudioServerConfig } from '../src/domain/config/types';
import type { ZoneState } from '../src/domain/zones/zoneState';
import type { AudioSyncGroupPayload } from '../src/ports/types/groups';
import { AudioType } from '../src/domain/zones/enums';

// A Loxone fixed group ("Audio Player Gruppe fixed") is configured in Loxone Config only. The
// Miniserver hands it to us in its audioserver config (audio/cfg/setconfig), and the app sends
// every command for it to the first player. sonn ignored the `groups` in that config, so the
// first player played while the others stayed stopped (#434).

const OUR_MAC = '000C29678C56';
const FOREIGN_MAC = '000C290E5497';
const GROUP = '2197102c-0107-dfc5-ffff4decce15e82a';
const OTHER_GROUP = '3a00aa00-0107-dfc5-ffff4decce15e82a';

function payload(groups: Array<{ uuid: string; players: number[] }>, foreignGroups = groups): unknown {
  const player = (playerid: number, group?: string) => ({
    uuid: `uuid-${playerid}`,
    playerid,
    bt: 'off',
    ...(group ? { playerGroup: group } : {}),
    outputs: [],
  });
  return [
    {
      [OUR_MAC]: {
        master: '504F9411157A',
        host: '192.168.1.252',
        uuid: '1a14f479-0000',
        players: [player(20), player(19), player(14, GROUP), player(15, GROUP), player(16)],
        extensions: [],
        groups: groups.map((g) => ({ uuid: g.uuid, bt: 'on', players: g.players })),
      },
    },
    {
      [FOREIGN_MAC]: {
        master: '504F9411157A',
        players: [player(30), player(31)],
        extensions: [],
        groups: [
          ...foreignGroups.map((g) => ({ uuid: g.uuid, bt: 'on', players: g.players })),
          { uuid: OTHER_GROUP, bt: 'on', players: [30, 31] },
        ],
      },
    },
  ];
}

function setUp() {
  const zones = new Map<number, ZoneState>(
    [14, 15, 16, 19, 20].map((id) => [
      id,
      { id, name: `Zone ${id}`, volume: 30, mode: 'stop', power: 'on' } as unknown as ZoneState,
    ]),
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
    replaceAll: async () => {},
  } as unknown as ZoneManagerFacade;

  const cfg = {
    system: { audioserver: { macId: OUR_MAC, extensions: [] }, miniserver: {} },
    rawAudioConfig: { raw: null, rawString: null, crc32: null },
    zones: [],
    groups: { powerGroups: [], audioGroups: [] },
  } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (fn: (c: AudioServerConfig) => unknown) => {
      await fn(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;

  const syncEvents: AudioSyncGroupPayload[][] = [];
  const notifier = {
    notifyAudioSyncEvent: (p: AudioSyncGroupPayload[]) => syncEvents.push(p),
  } as unknown as NotifierPort;
  const groupManager = createGroupManager({
    notifier,
    airplayGroup: { syncCurrentGroup: async () => {}, stopGroupMembers: async () => {} } as any,
    configPort,
  });
  groupManager.initOnce({ zoneManager });

  const configService = new LoxoneConfigService(
    zoneManager,
    configPort,
    { refreshFromConfig: () => {} } as unknown as ContentManager,
    notifier,
    groupManager,
  );
  const setconfig = (raw: unknown) =>
    configService.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });
  const handlers = createGroupHandlers(zoneManager, groupManager, createGroupTrackerPort());
  const cleanUp = () => {
    groupManager.reconcileFixedGroups([]);
    for (const group of getAllGroups()) groupManager.removeGroup(group.leader);
  };
  return { cfg, groupManager, configService, setconfig, handlers, syncEvents, commands, cleanUp, zones };
}

test('only our own section and our own players make up a fixed group (#434)', () => {
  const raw = payload([
    { uuid: GROUP, players: [14, 15, 31] },
    // Only one of these is ours.
    { uuid: 'lonely', players: [30, 19] },
  ]);
  assert.deepEqual(extractFixedGroupsFromLoxoneConfig(raw, OUR_MAC), [
    { id: GROUP, leader: 14, members: [14, 15] },
  ]);
  assert.deepEqual(
    extractFixedGroupsFromLoxoneConfig(JSON.stringify(raw), OUR_MAC.toLowerCase()),
    [{ id: GROUP, leader: 14, members: [14, 15] }],
    'the stored string form reads the same',
  );
  assert.deepEqual(extractFixedGroupsFromLoxoneConfig(raw, 'AABBCCDDEEFF'), []);
});

test('a setconfig with a fixed group groups its players, leader first (#434)', async () => {
  const { cfg, setconfig, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));

    const group = getGroupByZone(15);
    assert.ok(group, 'the second player is grouped');
    assert.equal(group.leader, 14);
    assert.deepEqual(group.members, [14, 15]);
    assert.equal(group.id, GROUP);
    assert.equal(group.source, 'fixed');
    assert.equal(getAllGroups().length, 1, "the other audioserver's group is not ours");

    assert.deepEqual(cfg.groups?.audioGroups, [], 'the Miniserver owns it: not persisted');
  } finally {
    cleanUp();
  }
});

// The Loxone app knows a fixed group only from the audio_sync_event list, which the Miniserver
// passes on as the audioserver's `grouping` state. Its grouping screens hide the players of a
// group listed there as `static` and offer the fixed group instead. sonn left fixed groups out
// of the list, so the app offered the guest bathroom of a fixed group as a free player (#485).

const staticGroup = (players: number[], mastervolume = 30): AudioSyncGroupPayload => ({
  group: GROUP,
  mastervolume,
  players: players.map((id) => ({ id: `zone-${id}`, playerid: id, name: `Zone ${id}` })),
  type: 'static',
});

test('a fixed group is announced to the app as a static group (#485)', async () => {
  const { groupManager, setconfig, syncEvents, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));

    assert.deepEqual(groupManager.getGroupSyncPayload(), [staticGroup([14, 15])], 'listed for a new client');
    assert.deepEqual(syncEvents.at(-1), [staticGroup([14, 15])], 'and sent to those connected');
  } finally {
    cleanUp();
  }
});

test('a fixed group stays static while a dynamic group holds its players (#485)', async () => {
  const { groupManager, setconfig, handlers, syncEvents, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    const reply = await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/16,15');
    const id = (JSON.stringify(reply).match(/grp-[^"\\]+/) ?? [])[0];
    assert.ok(id);

    const payloads = groupManager.getGroupSyncPayload();
    assert.deepEqual(
      payloads.map((g) => [g.group, g.type, g.players.map((p) => p.playerid)]),
      [
        [GROUP, 'static', [14, 15]],
        [id, 'dynamic', [16, 14, 15]],
      ],
      'the app shows the dynamic group for them, and the fixed one again once it is gone',
    );
    assert.deepEqual(syncEvents.at(-1), payloads);
  } finally {
    cleanUp();
  }
});

test('a fixed group taken out of the config is retracted from the app (#485)', async () => {
  const { setconfig, syncEvents, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    syncEvents.length = 0;

    await setconfig(payload([]));
    assert.deepEqual(syncEvents, [[{ ...staticGroup([]), mastervolume: 0 }]], 'named once without players');
  } finally {
    cleanUp();
  }
});

test('editing a fixed group in the app makes a dynamic group with an id of its own (#485)', async () => {
  const { groupManager, setconfig, handlers, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));

    const reply = await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${GROUP}/14,15,16`);
    const group = getGroupByZone(16);
    assert.equal(group?.source, 'manual');
    assert.deepEqual(group?.members, [14, 15, 16]);
    assert.notEqual(group?.id, GROUP, 'not the fixed group under another name');
    assert.match(JSON.stringify(reply), new RegExp(group?.id ?? 'missing'));

    groupManager.removeGroup(group!.id!);
    assert.equal(getGroupByZone(15)?.source, 'fixed', 'the fixed group is back');
  } finally {
    cleanUp();
  }
});

test('a later setconfig updates or removes the fixed group (#434)', async () => {
  const { setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    await setconfig(payload([{ uuid: GROUP, players: [14, 15, 16] }]));
    assert.deepEqual(getGroupByZone(16)?.members, [14, 15, 16], 'a player added in Loxone Config joins');

    await setconfig(payload([{ uuid: GROUP, players: [14, 16] }]));
    assert.deepEqual(getGroupByZone(14)?.members, [14, 16]);
    assert.equal(getGroupByZone(15), undefined, 'a player taken out leaves');
    assert.ok(commands.includes('15:stop'), 'and stops, as a member leaving a dynamic group does');

    await setconfig(payload([]));
    assert.deepEqual(getAllGroups(), [], 'a group no longer configured is gone');
  } finally {
    cleanUp();
  }
});

test('at startup the fixed groups come from the stored config (#434)', async () => {
  const { cfg, configService, cleanUp } = setUp();
  const raw = payload([{ uuid: GROUP, players: [14, 15] }]);
  // As config.json holds it after an earlier setconfig; the Miniserver does not send it
  // again while the CRC matches.
  cfg.rawAudioConfig = { raw, rawString: JSON.stringify(raw), crc32: 'abc' };
  const events: string[] = [];
  const off = onGroupChanged((event, leader) => events.push(`${event}:${leader}`));
  try {
    configService.applyFixedGroups();
    assert.deepEqual(getGroupByZone(15)?.members, [14, 15]);
    configService.applyFixedGroups();
    assert.deepEqual(events, ['new:14'], 'applying the same config again changes nothing');
  } finally {
    off();
    cleanUp();
  }
});

test('dgroup cannot dissolve a fixed group (#434)', async () => {
  const { setconfig, handlers, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));

    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${GROUP}`);
    await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/grp-14-sendspin-abc');
    assert.deepEqual(getGroupByZone(15)?.members, [14, 15], 'an ungroup leaves it alone');
    assert.equal(getGroupByZone(15)?.source, 'fixed');
  } finally {
    cleanUp();
  }
});

test('grouping exactly the players of a fixed group hands it to the leader asked for (#430)', async () => {
  // The app still offers "Create group" for those players, and sonn refused it: the
  // speakers stayed apart and the reporter could not group them at all.
  const { setconfig, handlers, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    commands.length = 0;

    const reply = await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/15,14');
    assert.doesNotMatch(JSON.stringify(reply), /error/);
    assert.match(JSON.stringify(reply), new RegExp(GROUP), 'the group they are in is the fixed one');
    const group = getGroupByZone(14);
    assert.equal(group?.leader, 15);
    assert.equal(group?.source, 'fixed');
    assert.deepEqual(commands, [], 'nothing is stopped on the way');
  } finally {
    cleanUp();
  }
});

test('a dynamic group with a player of a fixed group takes in all of them, and gives them back (#430)', async () => {
  const { cfg, setconfig, handlers, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    commands.length = 0;

    const reply = await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/16,15');
    const id = (JSON.stringify(reply).match(/grp-[^"\\]+/) ?? [])[0];
    assert.ok(id, 'a dynamic group is formed');
    const group = getGroupByZone(14);
    assert.equal(group?.leader, 16);
    assert.deepEqual(group?.members, [16, 14, 15], 'its fixed partner comes along');
    assert.equal(group?.source, 'manual');
    assert.deepEqual(commands, [], 'nothing is stopped on the way');

    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${id}`);
    assert.equal(getGroupByZone(16), undefined);
    assert.deepEqual(getGroupByZone(15)?.members, [14, 15], 'the fixed group is back');
    assert.equal(getGroupByZone(15)?.source, 'fixed');
    assert.deepEqual(cfg.groups?.audioGroups, [], 'and the dynamic one is forgotten');
  } finally {
    cleanUp();
  }
});

test('dissolving a dynamic group led from a fixed group stops only the room it added (#537)', async () => {
  // The fixed group comes back around the same leader and plays on. Its rooms were stopped with
  // the added one, and a Sonos speaker stopped while it still followed the leader left its group.
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.upsert({ leader: 14, members: [14, 16], id: 'group-14', source: 'manual' });
    assert.deepEqual(getGroupByZone(16)?.members, [14, 15, 16], 'the fixed partner comes along');
    commands.length = 0;

    groupManager.removeGroup(14);
    assert.equal(getGroupByZone(16), undefined, 'the added room is out');
    assert.equal(getGroupByZone(15)?.leader, 14, 'the fixed group is back around the same leader');
    assert.equal(getGroupByZone(15)?.source, 'fixed');
    assert.deepEqual(commands, ['16:stop'], 'only the added room is stopped');
  } finally {
    cleanUp();
  }
});

test('taking the added room out of a dynamic group led from a fixed group leaves the fixed group (#537)', async () => {
  // As the Loxone app does when it drops one room. It stayed in the group and played on.
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.upsert({ leader: 14, members: [14, 16], id: 'group-14', source: 'manual' });
    commands.length = 0;

    assert.equal(groupManager.removeMember(16), true, 'the room is out');
    assert.equal(getGroupByZone(16), undefined);
    assert.equal(getGroupByZone(15)?.leader, 14, 'the fixed group plays on around the same leader');
    assert.equal(getGroupByZone(15)?.source, 'fixed');
    assert.deepEqual(commands, ['16:stop'], 'only the room taken out is stopped');
  } finally {
    cleanUp();
  }
});

test('setting a dynamic group to exactly its fixed group leaves the fixed group (#537)', async () => {
  // As the REST API does for a group of the leader and its fixed partners only.
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.upsert({ leader: 14, members: [14, 16], id: 'group-14', source: 'manual' });
    commands.length = 0;

    groupManager.upsert({ leader: 14, members: [14, 15], id: 'group-14', source: 'manual' });
    assert.equal(getGroupByZone(16), undefined, 'the added room is out');
    assert.equal(getGroupByZone(15)?.leader, 14);
    assert.equal(getGroupByZone(15)?.source, 'fixed');
    assert.deepEqual(commands, ['16:stop'], 'only the added room is stopped');
  } finally {
    cleanUp();
  }
});

test('a fixed group player cannot reshape a dynamic group another room leads (#537)', async () => {
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.upsert({ leader: 16, members: [16, 14, 19], id: 'group-16', source: 'manual' });
    commands.length = 0;

    groupManager.upsert({ leader: 14, members: [14, 15], id: 'group-14', source: 'manual' });
    assert.equal(getGroupByZone(14)?.leader, 16, 'the group of 16 stays as it was');
    assert.deepEqual(getGroupByZone(19)?.members, [16, 14, 15, 19]);
    assert.deepEqual(commands, [], 'nothing is stopped');
  } finally {
    cleanUp();
  }
});

test('rooms join and leave a fixed group one by one, the fixed group playing on (#538)', async () => {
  // The wall switches of #538: each room knows only itself and a room of the music it wants.
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    commands.length = 0;

    // Joining through a player that does not lead the fixed group still joins its group.
    const first = groupManager.join(16, 15);
    assert.deepEqual(first, { ok: true, changed: true, leader: 14, members: [14, 15, 16] });
    const second = groupManager.join(19, 14);
    assert.equal(second.ok && second.leader, 14);
    assert.deepEqual(getGroupByZone(19)?.members, [14, 15, 16, 19]);

    assert.deepEqual(groupManager.leave(16), { ok: true, changed: true, leader: 16, members: [] });
    assert.deepEqual(getGroupByZone(19)?.members, [14, 15, 19], 'the other added room stays');
    assert.deepEqual(commands, ['16:stop'], 'only the room that left is stopped');

    groupManager.leave(19);
    assert.equal(getGroupByZone(19), undefined);
    assert.equal(getGroupByZone(15)?.source, 'fixed', 'the fixed group is what is left');
    assert.equal(getGroupByZone(15)?.leader, 14);
    assert.deepEqual(commands, ['16:stop', '19:stop']);
  } finally {
    cleanUp();
  }
});

test('a room the Loxone app put with a fixed group leaves it through the API, whichever room the group plays through (#537)', async () => {
  // The fixed group's first player in the Miniserver's config is 14; the app adds 16 from the
  // other player. Taking 16 out went by the room leading the group, which the API caller could
  // not know; now the room leaves by its own id.
  const { groupManager, setconfig, handlers, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    await handlers.audioCfgDynamicGroup('audio/cfg/dgroup/update/new/15,14,16');
    assert.deepEqual([...(getGroupByZone(16)?.members ?? [])].sort(), [14, 15, 16]);
    commands.length = 0;

    assert.deepEqual(groupManager.leave(16), { ok: true, changed: true, leader: 16, members: [] });
    assert.equal(getGroupByZone(16), undefined);
    assert.equal(getGroupByZone(14)?.id, GROUP, 'the fixed group is what is left');
    assert.deepEqual([...(getGroupByZone(14)?.members ?? [])].sort(), [14, 15]);
    assert.deepEqual(commands, ['16:stop'], 'only the room that left is stopped');
  } finally {
    cleanUp();
  }
});

test('joining or leaving twice changes nothing the second time (#538)', async () => {
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.join(16, 14);
    commands.length = 0;
    assert.deepEqual(groupManager.join(16, 14), { ok: true, changed: false, leader: 14, members: [14, 15, 16] });
    assert.deepEqual(groupManager.join(16, 15), { ok: true, changed: false, leader: 14, members: [14, 15, 16] });
    groupManager.leave(16);
    assert.deepEqual(groupManager.leave(16), { ok: true, changed: false, leader: 16, members: [] });
    assert.deepEqual(commands, ['16:stop'], 'stopped once');
  } finally {
    cleanUp();
  }
});

test('a room joining a room that plays alone makes a group led by that room (#538)', () => {
  const { groupManager, cleanUp } = setUp();
  try {
    assert.deepEqual(groupManager.join(20, 19), { ok: true, changed: true, leader: 19, members: [19, 20] });
    // A group left with one room is no group: the leader plays alone again.
    groupManager.leave(20);
    assert.equal(getGroupByZone(19), undefined);
  } finally {
    cleanUp();
  }
});

test('a room joining other music leaves its own group first, the rest playing on (#538)', () => {
  const { groupManager, commands, cleanUp } = setUp();
  try {
    groupManager.join(20, 19);
    groupManager.join(16, 19);
    commands.length = 0;
    const moved = groupManager.join(16, 14);
    assert.deepEqual(moved, { ok: true, changed: true, leader: 14, members: [14, 16] });
    assert.deepEqual(getGroupByZone(20)?.members, [19, 20], 'the group it left plays on');
    assert.equal(getAllGroups().filter((g) => g.members.includes(16)).length, 1, 'in one group only');
  } finally {
    cleanUp();
  }
});

test('a room of a fixed group cannot leave or join elsewhere, any other room can (#538)', async () => {
  const { groupManager, setconfig, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    groupManager.join(20, 19);
    groupManager.join(21, 19);
    // The room the music came from goes, and the music stays with the group.
    assert.deepEqual(groupManager.leave(19), { ok: true, changed: true, leader: 19, members: [] });
    assert.deepEqual(getGroupByZone(20)?.members, [20, 21], 'the rest plays on');
    assert.equal(getGroupByZone(20)?.leader, 20, 'carried by the next room');
    // And it may join another group from a group of its own.
    groupManager.join(19, 22);
    assert.ok(groupManager.join(19, 16).ok);
    assert.deepEqual(getGroupByZone(22), undefined, 'the group it left was only the two of them');
    // Only the Miniserver's config changes a fixed group.
    assert.deepEqual(groupManager.leave(15), { ok: false, reason: 'fixed-group' });
    groupManager.join(16, 14);
    assert.deepEqual(groupManager.leave(15), { ok: false, reason: 'fixed-group' });
    assert.deepEqual(groupManager.join(15, 19), { ok: false, reason: 'fixed-group' });
    assert.deepEqual(getGroupByZone(15)?.members, [14, 15, 16], 'nothing moved');
  } finally {
    cleanUp();
  }
});

test('a fixed group driven from another of its players plays on (#430)', async () => {
  // Loxone gives a fixed group no master: whichever player is played, the group plays it.
  const { groupManager, setconfig, commands, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    commands.length = 0;

    assert.equal(groupManager.leadFixedGroup(15), true);
    assert.equal(getGroupByZone(14)?.leader, 15);
    assert.deepEqual(getGroupByZone(14)?.members, [15, 14]);
    assert.deepEqual(commands, [], 'nothing is stopped');

    assert.equal(groupManager.leadFixedGroup(15), false, 'already driving it');
    assert.equal(groupManager.leadFixedGroup(16), false, 'not in a fixed group');

    await setconfig(payload([{ uuid: GROUP, players: [14, 15, 16] }]));
    assert.equal(getGroupByZone(16)?.leader, 15, 'a new config keeps the leader it has');
  } finally {
    cleanUp();
  }
});

test('a dynamic group that holds a player of a new fixed group takes in the rest of it (#430)', async () => {
  const { cfg, groupManager, setconfig, cleanUp } = setUp();
  try {
    groupManager.upsert({ leader: 16, members: [16, 15], id: 'grp-16', source: 'manual' });
    groupManager.upsert({ leader: 19, members: [19, 20], id: 'grp-19', source: 'manual' });
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));

    assert.deepEqual(getGroupByZone(14)?.members, [16, 14, 15]);
    assert.deepEqual(getGroupByZone(19)?.members, [19, 20], 'a group without its players is untouched');
    assert.equal(
      getAllGroups().filter((g) => g.source === 'fixed').length,
      0,
      'the fixed group waits until the dynamic one is dissolved',
    );
    assert.deepEqual(
      [...(cfg.groups?.audioGroups?.find((g) => g.id === 'grp-16')?.members ?? [])].sort(),
      [14, 15, 16],
      'the persisted dynamic group follows',
    );

    groupManager.removeGroup('grp-16');
    assert.deepEqual(getGroupByZone(15)?.members, [14, 15]);
    assert.equal(getGroupByZone(15)?.source, 'fixed');
  } finally {
    cleanUp();
  }
});

// A Sonos soundbar in a group goes to TV audio when the TV comes on, and Sonos takes it out of
// the group ("Ungroup on Autoplay"). Its room steps out of the group with it, a fixed group too,
// so sonn and the Loxone app say what the speakers do; it is back as a fixed group plays again,
// a dynamic group it leaves for good (#545).

function listedPlayers(groupManager: ReturnType<typeof setUp>['groupManager'], id: string): number[] | undefined {
  return groupManager
    .getGroupSyncPayload()
    .find((group) => group.group === id)
    ?.players.map((player) => player.playerid);
}

test('a room whose speaker goes to TV steps out of its fixed group, and is back as the group plays (#545)', async () => {
  const { groupManager, setconfig, commands, zones, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15, 16] }]));
    commands.length = 0;

    assert.equal(groupManager.stepOut(15), true);
    assert.deepEqual(getGroupByZone(14)?.members, [14, 16], 'the group plays on without it');
    assert.equal(getGroupByZone(15), undefined);
    assert.deepEqual(listedPlayers(groupManager, GROUP), [14, 16], 'the app shows it outside the group');
    assert.deepEqual(commands, [], 'nobody is stopped, the TV least of all');

    // Played again while the TV is on: the soundbar stays with the TV.
    Object.assign(zones.get(15)!, { audiotype: AudioType.LineIn, mode: 'play' });
    assert.deepEqual(groupManager.bringBack(16), []);
    assert.equal(getGroupByZone(15), undefined);

    // The TV is off: the next play of the group is in every room of it.
    Object.assign(zones.get(15)!, { mode: 'stop' });
    assert.deepEqual(groupManager.bringBack(16), [15]);
    assert.deepEqual([...(getGroupByZone(15)?.members ?? [])].sort(), [14, 15, 16]);
    assert.deepEqual(listedPlayers(groupManager, GROUP)?.sort(), [14, 15, 16]);
  } finally {
    cleanUp();
  }
});

test('the room a fixed group of two plays through steps out, and the other plays on alone (#545)', async () => {
  const { groupManager, setconfig, commands, zones, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15] }]));
    commands.length = 0;

    assert.equal(groupManager.stepOut(14), true);
    assert.equal(getGroupByZone(15), undefined, 'one room is no group');
    assert.deepEqual(listedPlayers(groupManager, GROUP), [15], 'the fixed group is still listed, with what is left');
    assert.deepEqual(commands, [], 'the music plays on in the other room');

    // Played in the room that played on: the fixed group is whole again.
    assert.deepEqual(groupManager.bringBack(15), [14]);
    assert.deepEqual([...(getGroupByZone(14)?.members ?? [])].sort(), [14, 15]);
    // Something chosen in the room that stepped out is the group's too, also while its speaker
    // still reports the TV; a bare play there leaves the TV on.
    assert.equal(groupManager.stepOut(15), true);
    Object.assign(zones.get(15)!, { audiotype: AudioType.LineIn, mode: 'play' });
    assert.deepEqual(groupManager.bringBack(15), []);
    assert.deepEqual(groupManager.bringBack(15, true), [15]);
    assert.deepEqual([...(getGroupByZone(15)?.members ?? [])].sort(), [14, 15]);
  } finally {
    cleanUp();
  }
});

test('a room whose speaker goes to TV leaves a dynamic group for good (#545)', async () => {
  const { groupManager, commands, cleanUp } = setUp();
  try {
    groupManager.join(20, 19);
    groupManager.join(16, 19);
    commands.length = 0;
    assert.equal(groupManager.stepOut(20), true);
    assert.deepEqual(getGroupByZone(19)?.members, [19, 16]);
    assert.deepEqual(commands, []);
    assert.deepEqual(groupManager.bringBack(16), [], 'the group plays again without it');
    assert.equal(getGroupByZone(20), undefined);
    assert.equal(groupManager.isAway(20), false);

    // A group of two is gone once one room is out, as a group of one is.
    groupManager.leave(16);
    groupManager.join(16, 19);
    assert.equal(groupManager.stepOut(19), true);
    assert.equal(getGroupByZone(16), undefined);
    assert.deepEqual(groupManager.bringBack(16), []);
  } finally {
    cleanUp();
  }
});

test('a room that stepped out of its fixed group goes back to it from the app (#545)', async () => {
  const { groupManager, setconfig, handlers, cleanUp } = setUp();
  try {
    await setconfig(payload([{ uuid: GROUP, players: [14, 15, 16] }]));
    groupManager.stepOut(15);
    // The app offers it the fixed group: joining sends that group's players with it.
    await handlers.audioCfgDynamicGroup(`audio/cfg/dgroup/update/${GROUP}/15,14,16`);
    assert.equal(groupManager.isAway(15), false);
    assert.equal(getGroupByZone(15)?.id, GROUP, 'the fixed group, not a group of its own');
    assert.deepEqual([...(getGroupByZone(15)?.members ?? [])].sort(), [14, 15, 16]);
  } finally {
    cleanUp();
  }
});
