import { buildResponse } from '@/adapters/loxone/commands/responses';
import type { GroupManager } from '@/application/groups/groupManager';
import type { GroupTrackerPort } from '@/ports/GroupTrackerPort';
import { newGroupId } from '@/application/groups/groupTracker';

import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { ConfigPort } from '@/ports/ConfigPort';
import { normalizeOutputProtocol } from '@/application/zones/outputProtocol';
import { createLogger } from '@/shared/logging/logger';

function clampVolume(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(n)));
}

const GROUP_UPDATE_RE = /^audio\/cfg\/dgroup\/update\/([^/]+)(?:\/([^/]+))?$/;
const MASTER_VOLUME_RE = /^audio\/(\d+)\/mastervolume\/(-?\d+)(?:\/.*)?$/;
const GROUP_VOLUME_RE = /^audio\/grouped\/volume\/([^/]+)\/([^/]+)(?:\/.*)?$/;
const GROUP_PLAYBACK_RE = /^audio\/grouped\/(pause|play|resume|stop)\/([^/]+)(?:\/.*)?$/;

export function createGroupHandlers(
  zoneManager: ZoneManagerFacade,
  groupManager: GroupManager,
  configPort: ConfigPort,
  groupTracker: GroupTrackerPort,
) {
  return {
    audioCfgDynamicGroup: (command: string) =>
      audioCfgDynamicGroup(groupManager, zoneManager, configPort, groupTracker, command),
    audioMasterVolume: (command: string) =>
      audioMasterVolume(groupManager, zoneManager, groupTracker, command),
    audioGroupedVolume: (command: string) =>
      audioGroupedVolume(groupManager, zoneManager, command),
    audioGroupedPlayback: (command: string) => audioGroupedPlayback(zoneManager, command),
  };
}

function resolveOutputProtocol(zoneManager: ZoneManagerFacade, zoneId: number): string {
  const snapshot = zoneManager.getTechnicalSnapshot(zoneId);
  if (!snapshot) {
    return 'unknown';
  }
  const fallback = snapshot.transports[0] ?? null;
  // Normalize to the protocol family (sendspin-cast/-dlna/-sonos → sendspin) so
  // the grouping match agrees with what the player shows; otherwise a Cast/DLNA
  // member is wrongly dropped from a sendspin group.
  return normalizeOutputProtocol(snapshot.activeOutput ?? fallback) ?? 'unknown';
}

/** Whether the app names a Loxone fixed group, as it does when that group is edited. */
function isFixedId(groupManager: GroupManager, id: string): boolean {
  return groupManager.getFixedGroupIds().includes(id);
}

async function audioCfgDynamicGroup(
  groupManager: GroupManager,
  zoneManager: ZoneManagerFacade,
  configPort: ConfigPort,
  groupTracker: GroupTrackerPort,
  command: string,
) {
  const match = command.match(GROUP_UPDATE_RE);
  if (!match) {
    return buildResponse(command, 'dgroup_update', { success: false, error: 'invalid-url' });
  }

  const groupIdRaw = match[1] ?? '';
  const zoneListRaw = match[2];

  if (!zoneListRaw) {
    // A group keeps its id across restarts and new leaders, so the id the app has is enough.
    const existing = groupTracker.getGroupById(groupIdRaw);
    if (existing) {
      groupManager.removeGroup(existing.id);
    } else {
      createLogger('Groups', 'Handlers').debug('dgroup unsync: no group found', { groupIdRaw });
    }
    return buildResponse(command, 'dgroup_update', { id: groupIdRaw });
  }

  const zoneIds = zoneListRaw
    .split(',')
    .map(Number)
    .filter((id) => Number.isFinite(id) && id > 0);

  if (!zoneIds.length) {
    return buildResponse(command, 'dgroup_update', { success: false, error: 'no-zones' });
  }

  // An edit of a group the app has keeps the group's music: the room it plays through goes on
  // doing so while it stays, else another room that was in the group already, as when that room
  // leaves (#538). The app lists the room it edits from first, which only says whose music a new
  // group plays.
  const named = groupIdRaw === 'new' ? undefined : groupTracker.getGroupById(groupIdRaw);
  const kept = named && named.source !== 'fixed' ? named : undefined;
  const leader = kept
    ? (zoneIds.includes(kept.leader) ? kept.leader : zoneIds.find((zoneId) => kept.members.includes(zoneId)) ?? zoneIds[0]!)
    : zoneIds[0]!;
  const members = zoneIds.filter((zoneId) => zoneId !== leader);
  const leaderState = zoneManager.getState(leader);
  if (!leaderState) {
    return buildResponse(command, 'dgroup_update', { success: false, error: 'leader-missing' });
  }
  const allowMixedGroup = configPort.getConfig()?.groups?.mixedGroupEnabled === true;
  const leaderProtocol = resolveOutputProtocol(zoneManager, leader);
  const memberProtocols = members.map((memberId) => ({
    id: memberId,
    protocol: resolveOutputProtocol(zoneManager, memberId),
  }));
  const filteredMembers = allowMixedGroup
    ? members
    : memberProtocols.filter((member) => member.protocol === leaderProtocol).map((member) => member.id);
  const droppedMembers = allowMixedGroup
    ? []
    : members.filter((memberId) => !filteredMembers.includes(memberId));
  if (droppedMembers.length) {
    createLogger('Groups', 'Handlers').debug('dropped group members (protocol mismatch)', {
      leader,
      droppedMembers,
    });
  }

  // An edit of a group the app has is a change of that group, which keeps its id; its rooms that
  // stay play on. `new` is a group of its own: rooms it takes
  // from another group leave that one, which plays on without them. The app lists a fixed group
  // as a group too and lets it be edited, which sends its uuid here; a group that takes in more
  // players is a dynamic one with an id of its own, and a fixed group is never taken down here:
  // the group manager regroups around it (#430).
  // One room is no group: the Audioserver takes a group the app leaves one room in down, and does
  // not make one of a single room. sonn kept it, listed as "+0" (#538).
  if (!kept && !filteredMembers.length) {
    return buildResponse(command, 'dgroup_update', { id: groupIdRaw });
  }

  let id: string;
  if (kept) {
    id = kept.id;
  } else if (groupIdRaw === 'new' || named || isFixedId(groupManager, groupIdRaw)) {
    id = newGroupId();
  } else {
    // An id the app holds and we do not know any more: kept, so the app finds its group again.
    id = groupIdRaw;
  }
  const formed = groupManager.upsert({
    id,
    leader,
    members: filteredMembers,
    source: 'manual',
  });

  // The room left plays the group's music on: it carries it now, and is on its own once the group
  // is down, as when a room leaves a group of two.
  if (formed && formed.source !== 'fixed' && formed.members.length < 2) {
    groupManager.removeGroup(formed.id);
    return buildResponse(command, 'dgroup_update', { id: formed.id });
  }

  // Asked for exactly the players of a fixed group: that group is what they are in now.
  return buildResponse(command, 'dgroup_update', { id: formed?.id ?? groupIdRaw });
}

async function audioMasterVolume(
  groupManager: GroupManager,
  zoneManager: ZoneManagerFacade,
  groupTracker: GroupTrackerPort,
  command: string,
) {
  const match = command.match(MASTER_VOLUME_RE);
  if (!match) {
    return buildResponse(command, 'mastervolume', { success: false, error: 'invalid-url' });
  }

  const zoneId = Number(match[1]);
  const target = clampVolume(match[2]);
  const leaderState = zoneManager.getState(zoneId);

  if (!leaderState) {
    return buildResponse(command, 'mastervolume', { success: false, error: 'zone-not-found' });
  }

  groupManager.setGroupVolume(zoneId, target);
  const group = groupTracker.getGroupByZone(zoneId);

  return buildResponse(command, 'mastervolume', {
    success: true,
    target,
    group: group?.id ?? null,
  });
}

async function audioGroupedVolume(
  groupManager: GroupManager,
  zoneManager: ZoneManagerFacade,
  command: string,
) {
  const players: Array<{ playerid: number; volume: number }> = [];
  const match = command.match(GROUP_VOLUME_RE);
  if (!match) {
    return buildResponse(command, 'grouped_volume', { players });
  }

  const valueToken = decodeURIComponent(match[1] ?? '');
  const zonesToken = decodeURIComponent(match[2] ?? '');
  const zoneIds = zonesToken
    .split(',')
    .map(Number)
    .filter((id) => id > 0);

  const plus = new Set(['+', 'plus', 'up']);
  const minus = new Set(['-', 'minus', 'down']);

  for (const zoneId of zoneIds) {
    const state = zoneManager.getState(zoneId);
    if (!state) {
      continue;
    }

    const current = clampVolume(state.volume);
    const isPlus = plus.has(valueToken);
    const isMinus = minus.has(valueToken);
    let next = current;
    let payload: string;
    if (isPlus || isMinus) {
      payload = isPlus ? '+1' : '-1';
      next = clampVolume(current + (isPlus ? 1 : -1));
    } else {
      next = clampVolume(Number(valueToken));
      payload = String(next);
    }

    try {
      zoneManager.handleCommand(zoneId, 'volume_set', payload);
      const updated = zoneManager.getState(zoneId);
      players.push({ playerid: zoneId, volume: clampVolume(updated?.volume ?? next) });
    } catch {
      // zone refused the volume change — omit from the result set
    }
  }

  if (players.length > 0) {
    groupManager.broadcastGroupState();
  }

  return buildResponse(command, 'grouped_volume', { players });
}

async function audioGroupedPlayback(zoneManager: ZoneManagerFacade, command: string) {
  const match = command.match(GROUP_PLAYBACK_RE);
  const action = (match?.[1] ?? '') as 'pause' | 'play' | 'resume' | 'stop' | '';
  // The v17 client only sends pause/play; the response envelope is keyed per action
  // (`grouped_pause_result` / `grouped_play_result`) and `mode` literally echoes the URL action.
  const responseName =
    action === 'pause' || action === 'play' || action === 'resume' || action === 'stop'
      ? `grouped_${action}`
      : 'grouped_play';
  const responseMode = action === 'pause' ? 'pause' : 'play';

  const players: Array<{ playerid: number; mode: 'pause' | 'play' }> = [];
  if (!match) {
    return buildResponse(command, responseName, { players });
  }

  const targets = decodeURIComponent(match[2] ?? '')
    .split(',')
    .map(Number)
    .filter((id) => id > 0);

  const cmdMap: Record<string, 'pause' | 'resume' | 'stop'> = {
    pause: 'pause',
    stop: 'stop',
    play: 'resume',
    resume: 'resume',
  };
  const mapped = cmdMap[action];
  if (!mapped) {
    return buildResponse(command, responseName, { players });
  }

  for (const zoneId of targets) {
    if (!zoneManager.getState(zoneId)) {
      continue;
    }
    try {
      // The zones learn it is the group's command: a member's pause in it is the group
      // pausing, not that member stepping out on its own (#409).
      zoneManager.handleCommand(zoneId, mapped, undefined, { groupedTargets: targets });
      players.push({ playerid: zoneId, mode: responseMode });
    } catch {
      // zone refused the action — omit from the result set
    }
  }

  return buildResponse(command, responseName, { players });
}
