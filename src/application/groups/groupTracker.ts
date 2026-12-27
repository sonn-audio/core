import { randomBytes } from 'node:crypto';
import { createLogger } from '@/shared/logging/logger';
import type {
  GroupChangeEvent,
  GroupChangeListener,
  GroupRecord,
  GroupRecordInput,
} from '@/ports/types/groups';

export type { GroupChangeEvent, GroupChangeListener } from '@/ports/types/groups';

const log = createLogger('Groups', 'Tracker');

/** Groups by their own id. */
const groupsById = new Map<string, GroupRecord>();
/** The group each zone is in; a zone is in one group at most. */
const groupIdByZone = new Map<number, string>();
const listeners = new Set<GroupChangeListener>();

/** A new group's id. Opaque: nothing reads a zone out of it, so it survives a new leader. */
export function newGroupId(): string {
  return `grp-${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

function normalizeMembers(leader: number, members: readonly number[]): number[] {
  const unique = new Set<number>();
  for (const member of members) {
    const id = Math.floor(member);
    if (Number.isFinite(id) && id > 0 && id !== leader) {
      unique.add(id);
    }
  }
  return [leader, ...Array.from(unique).sort((a, b) => a - b)];
}

type Change = { event: GroupChangeEvent; leader: number; record: GroupRecord };

function emit(changes: readonly Change[]): void {
  for (const { event, leader, record } of changes) {
    for (const listener of listeners) {
      try {
        listener(event, leader, record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn('group change listener failed', { event, leader, id: record.id, message });
      }
    }
  }
}

function drop(record: GroupRecord): void {
  groupsById.delete(record.id);
  for (const zoneId of record.members) {
    if (groupIdByZone.get(zoneId) === record.id) {
      groupIdByZone.delete(zoneId);
    }
  }
}

function store(record: GroupRecord): void {
  groupsById.set(record.id, record);
  record.members.forEach((zoneId) => groupIdByZone.set(zoneId, record.id));
}

/**
 * Put a group up, or change the one with this id.
 *
 * Without an id it is the group the leader leads, or a new one. A zone of it that is in another
 * group leaves that one first, as it can only play one thing: the other group goes on without
 * it, or is gone when one zone is left or the zone led it.
 */
export function upsertGroup(input: GroupRecordInput): { record: GroupRecord; changed: boolean } {
  const leader = Math.floor(input.leader);
  const members = normalizeMembers(leader, input.members);
  const id = input.id?.trim() || getGroupByLeader(leader)?.id || newGroupId();
  const previous = groupsById.get(id);

  const changes: Change[] = [];
  const affected = new Map<string, GroupRecord>();
  for (const zoneId of members) {
    const otherId = groupIdByZone.get(zoneId);
    if (!otherId || otherId === id) continue;
    const other = affected.get(otherId) ?? groupsById.get(otherId);
    if (other) affected.set(otherId, other);
  }
  for (const other of affected.values()) {
    const rest = other.members.filter((zoneId) => !members.includes(zoneId));
    drop(other);
    if (rest.length < 2 || !rest.includes(other.leader)) {
      changes.push({ event: 'remove', leader: other.leader, record: other });
    } else {
      const shrunk: GroupRecord = { ...other, members: rest, updatedAt: Date.now() };
      store(shrunk);
      changes.push({ event: 'update', leader: shrunk.leader, record: shrunk });
    }
  }

  const changed =
    !previous ||
    previous.leader !== leader ||
    previous.source !== input.source ||
    previous.members.join(',') !== members.join(',');
  const record: GroupRecord = { id, leader, members, source: input.source, updatedAt: Date.now() };
  if (previous) drop(previous);
  store(record);

  if (!previous) {
    changes.push({ event: 'new', leader, record });
  } else if (previous.leader !== leader) {
    changes.push({ event: 'remove', leader: previous.leader, record: previous });
    changes.push({ event: 'new', leader, record });
  } else if (changed) {
    changes.push({ event: 'update', leader, record });
  }
  emit(changes);
  return { record, changed };
}

export function removeGroup(id: string): boolean {
  const record = groupsById.get(id);
  if (!record) {
    return false;
  }
  drop(record);
  emit([{ event: 'remove', leader: record.leader, record }]);
  return true;
}

/** Removes the group this zone leads; false when it leads none. */
export function removeGroupByLeader(leader: number): boolean {
  const record = getGroupByLeader(leader);
  return record ? removeGroup(record.id) : false;
}

export function getGroupByZone(zoneId: number): GroupRecord | undefined {
  const id = groupIdByZone.get(zoneId);
  return id ? groupsById.get(id) : undefined;
}

/** The group this zone leads, if it leads one. */
export function getGroupByLeader(leader: number): GroupRecord | undefined {
  const record = getGroupByZone(leader);
  return record?.leader === leader ? record : undefined;
}

export function getGroupById(id: string): GroupRecord | undefined {
  return groupsById.get(id.trim());
}

export function getAllGroups(): ReadonlyArray<GroupRecord> {
  return Array.from(groupsById.values());
}

export function clearAllGroups(): void {
  groupsById.clear();
  groupIdByZone.clear();
  listeners.clear();
}

export function onGroupChanged(listener: GroupChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
