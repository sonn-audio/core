import type { FixedGroupDefinition } from '@/ports/types/groups';

/**
 * The rooms that stepped out of their group for now, each with the id of the group it left.
 *
 * A Sonos soundbar in a group goes to TV audio when the TV comes on, and Sonos takes it out of the
 * group ("Ungroup on Autoplay"). Its room steps out of the group with it, a Loxone fixed group
 * too, which no room leaves otherwise, so sonn and the Loxone app say what the speakers do. It is
 * back in a fixed group as that group plays again; a dynamic group it leaves for good (#545).
 * `GroupManager.stepOut` and `GroupManager.bringBack` do that; this is what they keep.
 */
export class GroupStepOuts {
  private readonly away = new Map<number, string>();

  public has(zoneId: number): boolean {
    return this.away.has(zoneId);
  }

  public get size(): number {
    return this.away.size;
  }

  public add(zoneId: number, groupId: string): void {
    this.away.set(zoneId, groupId);
  }

  /** The room is back, or put elsewhere; true when it was out. */
  public delete(zoneId: number): boolean {
    return this.away.delete(zoneId);
  }

  /** The rooms out of the group `groupId`. */
  public outOf(groupId: string): number[] {
    return [...this.away].filter(([, id]) => id === groupId).map(([zoneId]) => zoneId);
  }

  /** Forget the rooms out of a group that `keep` says is gone. */
  public prune(keep: (zoneId: number, groupId: string) => boolean): void {
    for (const [zoneId, groupId] of this.away) {
      if (!keep(zoneId, groupId)) this.away.delete(zoneId);
    }
  }

  /** A fixed group as it plays: its players that did not step out, the leader among them. */
  public playing(definition: FixedGroupDefinition): FixedGroupDefinition {
    const members = definition.members.filter((zoneId) => !this.away.has(zoneId));
    const leader = members.includes(definition.leader) ? definition.leader : (members[0] ?? definition.leader);
    return { id: definition.id, leader, members };
  }

  /** The fixed groups as they play; one with a single room left is no group for now. */
  public playingGroups(definitions: readonly FixedGroupDefinition[]): FixedGroupDefinition[] {
    return definitions.map((definition) => this.playing(definition)).filter((d) => d.members.length > 1);
  }
}
