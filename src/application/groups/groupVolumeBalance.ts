/**
 * A group's one volume, and how its rooms move with it.
 *
 * The group volume is the average of its rooms. Setting it moves every room by the same amount,
 * so the rooms keep how they stand to each other. A room that runs into 0 or 100 stops there, and
 * what it could not take is shared out over the rooms that still can, so the group lands where
 * it was set; that is the Sendspin rule for a group volume.
 *
 * How the rooms stood is remembered from the first move on: turn a group down to nothing and up
 * again, and the quiet bedroom comes back quieter than the living room instead of as loud as it.
 * The note is dropped the moment it stops describing the group: somebody changed one room on its
 * own, or the group gained or lost a room. The next move then starts from what the rooms are.
 */
export class GroupVolumeBalance {
  private readonly groups = new Map<string, { offsets: Map<number, number>; applied: Map<number, number> }>();

  /**
   * The level each room should get for a group volume of `target`.
   *
   * @param volumes Every room's current level.
   */
  public plan(groupId: string, target: number, volumes: ReadonlyMap<number, number>): Map<number, number> {
    let remembered = this.groups.get(groupId);
    const stillHolds =
      remembered !== undefined &&
      remembered.applied.size === volumes.size &&
      [...volumes].every(([zoneId, volume]) => remembered!.applied.get(zoneId) === volume);
    if (!remembered || !stillHolds) {
      const average = [...volumes.values()].reduce((sum, volume) => sum + volume, 0) / Math.max(volumes.size, 1);
      remembered = {
        offsets: new Map([...volumes].map(([zoneId, volume]) => [zoneId, volume - average])),
        applied: new Map(),
      };
      this.groups.set(groupId, remembered);
    }
    const goal = clamp(target);
    const levels = new Map<number, number>();
    for (const zoneId of volumes.keys()) {
      levels.set(zoneId, goal + (remembered.offsets.get(zoneId) ?? 0));
    }
    // Clamped rooms give what they could not take to the others, for this move only: the offsets
    // stay, so a room back from the end takes its own place again.
    for (let round = 0; round < volumes.size; round += 1) {
      let lost = 0;
      const free: number[] = [];
      for (const [zoneId, level] of levels) {
        const kept = clamp(level);
        lost += level - kept;
        levels.set(zoneId, kept);
        if (kept > 0 && kept < 100) free.push(zoneId);
      }
      if (Math.abs(lost) < 0.5 || !free.length) break;
      for (const zoneId of free) {
        levels.set(zoneId, levels.get(zoneId)! + lost / free.length);
      }
    }
    const rounded = new Map<number, number>();
    levels.forEach((level, zoneId) => rounded.set(zoneId, Math.round(clamp(level))));
    return rounded;
  }

  /** Record the levels the rooms actually ended up at, which is what the next move is checked against. */
  public applied(groupId: string, volumes: ReadonlyMap<number, number>): void {
    const remembered = this.groups.get(groupId);
    if (remembered) {
      remembered.applied = new Map(volumes);
    }
  }

  public forget(groupId: string): void {
    this.groups.delete(groupId);
  }
}

/** The volume of a group: the average of its rooms, rounded. */
export function groupVolume(volumes: readonly number[]): number {
  if (!volumes.length) return 0;
  return Math.round(volumes.reduce((sum, volume) => sum + clamp(volume), 0) / volumes.length);
}

function clamp(value: number): number {
  return Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
}
