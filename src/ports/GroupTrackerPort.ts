import type { GroupChangeListener, GroupRecord } from '@/ports/types/groups';

/**
 * Port for reading the in-memory audio sync-group registry. Adapters depend on this
 * abstraction instead of reaching directly into application module state. Changing a group
 * goes through the GroupManager, which keeps fixed groups, persistence and stopping rooms that
 * leave in step; this port only reads.
 */
export interface GroupTrackerPort {
  getGroupByZone(zoneId: number): GroupRecord | undefined;
  getGroupByLeader(leader: number): GroupRecord | undefined;
  getGroupById(id: string): GroupRecord | undefined;
  onGroupChanged(listener: GroupChangeListener): () => void;
}
