import { createLogger } from '@/shared/logging/logger';
import { getGroupByZone, onGroupChanged } from '@/application/groups/groupTracker';
import type { AudioOutputSettings } from '@/ports/types/audioFormat';

/** The PCM stream a room's output feeds the group's Snapclients from, handed to another room. */
export type SnapcastHandedStream = {
  stream: NodeJS.ReadableStream;
  settings: AudioOutputSettings;
};

export type SnapcastGroupRegistration = {
  zoneId: number;
  baseStreamId: string;
  baseClientIds: string[];
  refresh: () => void;
  /** Give up the stream this output feeds, still running, for another room's output to feed on. */
  handOffStream?: () => SnapcastHandedStream | null;
  /** Feed on the stream another room's output gave up (`handOffStream`). */
  adoptStream?: (handed: SnapcastHandedStream, from: number) => void;
};

export type SnapcastGroupPlan = {
  shouldPlay: boolean;
  streamId: string;
  clientIds: string[];
  leaderZoneId: number;
  isLeader: boolean;
};

export type SnapcastGroupCoordinator = {
  register: (info: SnapcastGroupRegistration) => void;
  unregister: (zoneId: number) => void;
  buildPlan: (
    zoneId: number,
    baseStreamId: string,
    baseClientIds: string[],
  ) => SnapcastGroupPlan;
};

/** The Snapcast stream a group's clients play: the group's own, so it stays while rooms come and go. */
export function snapcastGroupStreamId(groupId: string): string {
  return `group-${groupId}`;
}

/**
 * Align Snapcast streams with the groups.
 *
 * A group's Snapclients all play one stream of the group's own, which the output of the room that
 * drives the group feeds from the group's music; the other rooms' outputs feed nothing. When
 * another room comes to drive the group, its output takes the running stream over from the room
 * that drove it, so the clients play on without a break (#538).
 */
class SnapcastGroupController {
  private readonly log = createLogger('Output', 'SnapcastGroups');
  private readonly outputs = new Map<number, SnapcastGroupRegistration>();

  constructor() {
    onGroupChanged((event, _leader, record, previous) => {
      if (event === 'update' && previous && previous.leader !== record.leader) {
        this.moveStream(previous.leader, record.leader);
      }
      // Group changes can affect any snapcast output; refresh all to avoid stale mappings.
      for (const output of this.outputs.values()) {
        output.refresh();
      }
    });
  }

  public register(info: SnapcastGroupRegistration): void {
    this.outputs.set(info.zoneId, info);
  }

  public unregister(zoneId: number): void {
    this.outputs.delete(zoneId);
  }

  public buildPlan(zoneId: number, baseStreamId: string, baseClientIds: string[]): SnapcastGroupPlan {
    const group = getGroupByZone(zoneId);
    const alone = {
      shouldPlay: true,
      streamId: baseStreamId,
      clientIds: baseClientIds,
      leaderZoneId: zoneId,
      isLeader: true,
    };
    if (!group || group.members.length === 0) {
      return alone;
    }
    // The room driving the group feeds it, or the first of its rooms with a Snapcast output.
    const leaderZoneId = this.outputs.has(group.leader)
      ? group.leader
      : group.members.find((memberId) => this.outputs.has(memberId));
    if (leaderZoneId === undefined) {
      return alone;
    }
    const clientIds = new Set<string>();
    for (const memberId of group.members) {
      this.outputs.get(memberId)?.baseClientIds.forEach((id) => clientIds.add(id));
    }
    const isLeader = leaderZoneId === zoneId;
    if (!isLeader) {
      this.log.debug('snapcast grouped member skipping local stream', { zoneId, leaderZoneId });
    }
    return {
      shouldPlay: isLeader,
      streamId: snapcastGroupStreamId(group.id),
      clientIds: Array.from(clientIds),
      leaderZoneId,
      isLeader,
    };
  }

  private moveStream(from: number, to: number): void {
    const source = this.outputs.get(from);
    const target = this.outputs.get(to);
    if (!source?.handOffStream || !target?.adoptStream) {
      return;
    }
    const handed = source.handOffStream();
    if (!handed) {
      return;
    }
    target.adoptStream(handed, from);
    this.log.info('snapcast group stream fed from another room', { from, to });
  }
}

export function createSnapcastGroupController(): SnapcastGroupCoordinator {
  return new SnapcastGroupController();
}
