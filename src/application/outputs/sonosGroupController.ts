import { createLogger } from '@/shared/logging/logger';
import { getGroupById, getGroupByZone, onGroupChanged } from '@/application/groups/groupTracker';
import type { GroupRecord } from '@/application/groups/types/groupRecord';

export type SonosGroupParticipant = {
  getZoneId(): number;
  ensureDeviceInfo(): Promise<string | null>;
  getDeviceUdn(): string | null;
  getS2GroupId(): string | null;
  joinToLeader(leaderUdn: string): Promise<boolean>;
  joinToLeaderS2(groupId: string): Promise<boolean>;
  leaveGroup(): Promise<void>;
  /**
   * Hand the coordination of this speaker's group to the speaker `udn`, the group playing on;
   * with `rejoin` this speaker stays in the group. True when the speaker took it.
   */
  delegateCoordinationTo(udn: string, rejoin: boolean): Promise<boolean>;
};

export type SonosGroupCoordinator = {
  register: (zoneId: number, output: SonosGroupParticipant) => void;
  unregister: (zoneId: number) => void;
  tryJoinLeader: (output: SonosGroupParticipant) => Promise<boolean>;
  syncGroupMembers: (leader: SonosGroupParticipant) => Promise<void>;
  /**
   * Whether this speaker took over as the coordinator of its group's speakers as its room came to
   * drive the group, the group playing on (`ZoneOutput.carryGroup`).
   */
  carried: (output: SonosGroupParticipant) => Promise<boolean>;
  /** Says which rooms stepped out of their group (`GroupManager.isAway`). */
  setStepOutCheck: (isAway: (zoneId: number) => boolean) => void;
};

export class SonosGroupController {
  private readonly log = createLogger('Output', 'SonosGroups');
  private readonly outputs = new Map<number, SonosGroupParticipant>();
  /** The rooms besides its leader that each group, by id, has on the speakers. */
  private readonly membersByGroup = new Map<string, Set<number>>();
  /** A coordinator hand-over under way, by the room taking over; see `carried`. */
  private readonly handOvers = new Map<number, Promise<boolean>>();
  /**
   * Whether the room stepped out of its group with its speaker, which left the group by itself for
   * an input of its own, a soundbar for the TV (#545). That speaker is not ours to move: handing
   * the group on from it, or taking it out of a group it is no longer in, would reach the TV.
   */
  private isAway: (zoneId: number) => boolean = () => false;

  constructor() {
    onGroupChanged((event, _leader, record, previous) => {
      if (event === 'remove' && record) {
        void this.handleGroupRemoved(record);
        return;
      }
      if ((event === 'new' || event === 'update') && record) {
        void this.syncGroup(record, previous);
      }
    });
  }

  public setStepOutCheck(isAway: (zoneId: number) => boolean): void {
    this.isAway = isAway;
  }

  public register(zoneId: number, output: SonosGroupParticipant): void {
    this.outputs.set(zoneId, output);
  }

  public unregister(zoneId: number): void {
    this.outputs.delete(zoneId);
  }

  public async carried(output: SonosGroupParticipant): Promise<boolean> {
    const zoneId = output.getZoneId();
    const handOver = this.handOvers.get(zoneId);
    if (!handOver) {
      return false;
    }
    try {
      return await handOver;
    } finally {
      if (this.handOvers.get(zoneId) === handOver) {
        this.handOvers.delete(zoneId);
      }
    }
  }

  /**
   * Give the speaker of the room that drives `record` now the coordination of the group the speaker
   * of the room that drove it leads, so the speakers play on as they were (#538). The old speaker
   * stays in the group when its room does. When it cannot be handed over, a room that left takes
   * its speaker out all the same: Sonos then gives the rest of the group to another of its speakers.
   */
  private async handOver(previous: GroupRecord, record: GroupRecord): Promise<boolean> {
    const from = this.outputs.get(previous.leader);
    const to = this.outputs.get(record.leader);
    // Sonos took the speaker out of the group and gave the rest of it a coordinator of its own; the
    // room that carries the music now loads it as at a new track.
    if (!from || !to || this.isAway(previous.leader)) {
      return false;
    }
    const udn = await to.ensureDeviceInfo();
    // Whether the old coordinator's room stays is what the group is by now. A room that leaves
    // the group it drives hands the music over first and is out right after, and the group of
    // two it leaves is gone: decided from the hand-over alone, its speaker stayed in the group
    // and the two speakers played on together (#538).
    const stays = getGroupById(record.id)?.members.includes(previous.leader) ?? false;
    if (udn && (await from.delegateCoordinationTo(udn, stays))) {
      this.log.info('sonos group coordination handed over', { from: previous.leader, to: record.leader, stays });
      return true;
    }
    this.log.info('sonos group coordination not handed over', { from: previous.leader, to: record.leader, stays });
    if (!stays) {
      await from.leaveGroup().catch(() => undefined);
    }
    return false;
  }

  public async tryJoinLeader(output: SonosGroupParticipant): Promise<boolean> {
    const group = getGroupByZone(output.getZoneId());
    if (!group || group.leader === output.getZoneId()) {
      return false;
    }
    const leader = this.outputs.get(group.leader);
    if (!leader) {
      return false;
    }
    const leaderUdn = await leader.ensureDeviceInfo();
    if (leaderUdn) {
      const leaderS2GroupId = leader.getS2GroupId();
      if (leaderS2GroupId) {
        return output.joinToLeaderS2(leaderS2GroupId);
      }
      return output.joinToLeader(leaderUdn);
    }
    return false;
  }

  public async syncGroupMembers(leader: SonosGroupParticipant): Promise<void> {
    const group = getGroupByZone(leader.getZoneId());
    if (!group || group.leader !== leader.getZoneId()) {
      return;
    }
    const leaderUdn = await leader.ensureDeviceInfo();
    const leaderS2GroupId = leader.getS2GroupId();
    if (!leaderUdn && !leaderS2GroupId) {
      return;
    }
    const members = new Set<number>(group.members);
    members.delete(group.leader);
    for (const memberId of members) {
      const output = this.outputs.get(memberId);
      if (!output) continue;
      try {
        if (leaderS2GroupId) {
          await output.joinToLeaderS2(leaderS2GroupId);
        } else if (leaderUdn) {
          await output.joinToLeader(leaderUdn);
        }
      } catch (err) {
        this.log.debug('sonos join failed', {
          leader: group.leader,
          member: memberId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async syncGroup(record: GroupRecord, previous?: GroupRecord): Promise<void> {
    let known = this.membersByGroup.get(record.id) ?? new Set<number>();
    if (previous && previous.leader !== record.leader) {
      // The speakers stay grouped under the room that drives the group now: the ones that were in
      // it are in it still, apart from the old coordinator's when its room left.
      const handOver = this.handOver(previous, record);
      this.handOvers.set(record.leader, handOver);
      await handOver;
      // The group as it is now: a room leaving the group it drove was dropped after the hand-over,
      // and a group of two is gone with it. A later change of leader is that one's to handle.
      const current = getGroupById(record.id);
      if (!current || current.leader !== record.leader) {
        return;
      }
      record = current;
      known = new Set(previous.members.filter((id) => id !== record.leader && id !== previous.leader));
      if (record.members.includes(previous.leader)) {
        known.add(previous.leader);
      }
    }
    // The room driving the group leads its speakers and never leaves them.
    known.delete(record.leader);
    const members = new Set<number>(record.members);
    members.delete(record.leader);
    this.membersByGroup.set(record.id, members);
    const leader = this.outputs.get(record.leader);
    if (!leader) {
      return;
    }
    const leaderUdn = await leader.ensureDeviceInfo();
    const leaderS2GroupId = leader.getS2GroupId();
    if (!leaderUdn && !leaderS2GroupId) {
      return;
    }

    for (const memberId of members) {
      if (known.has(memberId)) {
        continue;
      }
      const output = this.outputs.get(memberId);
      if (!output) continue;
      try {
        if (leaderS2GroupId) {
          await output.joinToLeaderS2(leaderS2GroupId);
        } else if (leaderUdn) {
          await output.joinToLeader(leaderUdn);
        }
      } catch (err) {
        this.log.debug('sonos join failed', {
          leader: record.leader,
          member: memberId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const memberId of known) {
      if (members.has(memberId) || this.isAway(memberId)) {
        continue;
      }
      const output = this.outputs.get(memberId);
      if (!output) continue;
      try {
        await output.leaveGroup();
      } catch (err) {
        this.log.debug('sonos leave failed', {
          leader: record.leader,
          member: memberId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async handleGroupRemoved(record: GroupRecord): Promise<void> {
    const previous = this.membersByGroup.get(record.id);
    this.membersByGroup.delete(record.id);
    const members = previous ?? new Set<number>(record.members);
    members.delete(record.leader);
    // A group taken down to be put up again around another leader, as a fixed group is when its
    // music is started on another of its rooms, is back by the next tick. Its rooms belong to the
    // new group then, which joins them itself. The new leader leaving reached its speaker after
    // the old leader had joined it, and split the speakers the new group had just put together
    // (#524).
    await Promise.resolve();
    for (const memberId of members) {
      if (getGroupByZone(memberId) || this.isAway(memberId)) continue;
      const output = this.outputs.get(memberId);
      if (!output) continue;
      try {
        await output.leaveGroup();
      } catch (err) {
        this.log.debug('sonos leave failed', {
          leader: record.leader,
          member: memberId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export const sonosGroupController: SonosGroupCoordinator = new SonosGroupController();
