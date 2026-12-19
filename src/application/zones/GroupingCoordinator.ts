import type { ZoneState } from '@/domain/zones/zoneState';
import { getGroupByLeader } from '@/application/groups/groupTracker';

type GroupingCoordinatorDeps = {
  getState: (zoneId: number) => ZoneState | undefined;
  applyPatch: (zoneId: number, patch: Partial<ZoneState>, force?: boolean) => void;
  /**
   * Whether a member was paused on its own and sits its group out (#409). Its leader's
   * `play` is not mirrored onto it until it is played itself. The protocol that holds it
   * out of the group keeps the hold, so this only asks.
   */
  isMemberHeld: (memberId: number) => boolean;
  /**
   * The zones whose speakers are members of the leader's speaker group on the devices, grouped in
   * the speakers' own app rather than in sonn; see `StateControllerManager.speakerGroupMembersOf`.
   */
  speakerGroupMembersOf?: (leaderId: number) => number[];
};

export class GroupingCoordinator {
  // The zones whose patch is being handed on to their members right now; see applyGroupPatchToMembers.
  private readonly handingOn = new Set<number>();

  constructor(private readonly deps: GroupingCoordinatorDeps) {}

  public syncGroupMembersToLeader(leaderId: number): void {
    const leaderState = this.deps.getState(leaderId);
    if (!leaderState) {
      return;
    }
    const patch = this.stripGroupStateFields(leaderState);
    this.applyGroupPatchToMembers(leaderId, patch, true);
  }

  /** Put the leader's state on one member, as `syncGroupMembersToLeader` does for all of them. */
  public syncMemberToLeader(memberId: number, leaderId: number): void {
    const leaderState = this.deps.getState(leaderId);
    if (!leaderState) {
      return;
    }
    this.deps.applyPatch(memberId, this.stripGroupStateFields(leaderState));
  }

  public syncGroupMembersPatch(
    leaderId: number,
    patch: Partial<ZoneState>,
    force: boolean,
  ): void {
    const filtered = this.stripGroupStateFields(patch);
    if (!Object.keys(filtered).length) {
      return;
    }
    this.applyGroupPatchToMembers(leaderId, filtered, force);
  }

  private applyGroupPatchToMembers(
    leaderId: number,
    patch: Partial<ZoneState>,
    force: boolean,
  ): void {
    // A speaker grouped in the speakers' own app has no group of sonn's, but plays its leader's
    // music all the same (#481).
    const members = new Set([
      ...(getGroupByLeader(leaderId)?.members ?? []),
      ...(this.deps.speakerGroupMembersOf?.(leaderId) ?? []),
    ]);
    // A member hands what it is given on to its own members, and the two kinds of group can
    // disagree: a fixed group led by one speaker while the speakers grouped themselves the other
    // way round. The patch then went back to the zone it came from, endlessly once it was forced,
    // and the group listener died of a full stack, so Loxone never heard of the group (#524). A
    // zone whose patch is being handed on already has it.
    this.handingOn.add(leaderId);
    try {
      for (const memberId of members) {
        if (memberId === leaderId || this.handingOn.has(memberId)) {
          continue;
        }
        if (patch.mode === 'play' && this.deps.isMemberHeld(memberId)) {
          const { mode: _mode, ...rest } = patch;
          this.deps.applyPatch(memberId, rest, force);
          continue;
        }
        this.deps.applyPatch(memberId, patch, force);
      }
    } finally {
      this.handingOn.delete(leaderId);
    }
  }

  private stripGroupStateFields(
    patch: Partial<ZoneState>,
  ): Partial<ZoneState> {
    const {
      id: _id,
      name: _name,
      volume: _volume,
      eq: _eq,
      ...rest
    } = patch;
    return rest;
  }
}
