import { createLogger } from '@/shared/logging/logger';
import type { NotifierPort } from '@/ports/NotifierPort';
import type { AirplayGroupCoordinator } from '@/application/outputs/airplayGroupController';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { AudioServerConfig } from '@/domain/config/types';
import {
  getAllGroups,
  getGroupById,
  getGroupByLeader,
  getGroupByZone,
  newGroupId,
  onGroupChanged,
  removeGroup as removeTrackedGroup,
  upsertGroup,
} from '@/application/groups/groupTracker';
import type { AudioSyncEventPlayer } from '@/application/groups/types/audioSyncEventPlayer';
import type { AudioSyncGroupPayload } from '@/application/groups/types/AudioSyncGroupPayload';
import type { GroupRecord } from '@/application/groups/types/groupRecord';
import type { FixedGroupDefinition, GroupRecordInput } from '@/ports/types/groups';
import { GroupVolumeBalance, groupVolume } from '@/application/groups/groupVolumeBalance';
import { GroupStepOuts } from '@/application/groups/groupStepOuts';
import { AudioType } from '@/domain/zones/enums';

type GroupChangeEvent = 'new' | 'update' | 'remove';

/**
 * What a join or leave of one room came to. `members` is the room's group afterwards, leader
 * first, and empty when it plays alone; `changed` is false when it already was where it was asked
 * to be.
 */
export type GroupMembershipResult =
  | { ok: true; changed: boolean; leader: number; members: number[] }
  | { ok: false; reason: 'fixed-group' | 'not-joined' | 'not-left' };

function clampVolume(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(n)));
}

export class GroupManager {
  private readonly log = createLogger('Groups', 'Manager');
  private readonly volumeBalance = new GroupVolumeBalance();
  private readonly lastSyncAt = new Map<number, number>();
  private readonly pendingSyncs = new Map<number, NodeJS.Timeout>();
  private notifier: NotifierPort;
  private zoneManager: ZoneManagerFacade | null = null;
  private readonly airplayGroup: AirplayGroupCoordinator;
  private readonly configPort: ConfigPort;
  /** The Miniserver's fixed groups as last applied, each with the leader it has now. */
  private fixedDefinitions: FixedGroupDefinition[] = [];
  /** The rooms out of their group for now; see `stepOut`. */
  private readonly stepOuts = new GroupStepOuts();
  /** Set while a group is taken down only to be put up again in another shape. */
  private regrouping = false;
  /** A write of the groups made in sonn is due; several changes in one tick make one write. */
  private persistPending = false;

  constructor(notifier: NotifierPort, airplayGroup: AirplayGroupCoordinator, configPort: ConfigPort) {
    this.notifier = notifier;
    this.airplayGroup = airplayGroup;
    this.configPort = configPort;
    onGroupChanged((event: GroupChangeEvent, leader: number, record: GroupRecord, previous?: GroupRecord): void => {
      const context = { leader, id: record.id };
      if (record.source === 'manual') {
        this.schedulePersist();
      }
      switch (event) {
        case 'new':
          this.log.info('group created', context);
          this.syncAirplayGroup(leader);
          this.zones.syncGroupMembersToLeader(leader);
          this.refreshZoneEmit(leader);
          break;
        case 'update':
          this.log.info('group updated', context);
          // A group driven from another room that plays on in step needs no new sync: one now
          // would start every sender again to reach a speaker that does not play.
          if (!(previous && previous.leader !== leader && this.airplayGroup.handOver(previous.leader, leader, record.members))) {
            this.syncAirplayGroup(leader);
          }
          this.zones.syncGroupMembersToLeader(leader);
          this.refreshZoneEmit(leader);
          break;
        case 'remove': {
          this.log.info('group removed', context);
          // Taken down to be put up again: the rooms share the music until the new group says
          // who carries it.
          if (!this.regrouping) {
            this.zones.syncMusicToGroups();
          }
          // Taken down to be put up again around another leader or as part of a larger group:
          // its rooms keep playing, so none of them is stopped on the way.
          if (!this.regrouping) {
            this.stopFormerMembers(record.leader, record.members);
          }
          // A fixed group is announced from `fixedDefinitions`, not from its tracked record: it
          // stays listed while it changes leader or a dynamic group holds its players, and
          // `reconcileFixedGroups` retracts it once the Miniserver's config drops it.
          if (record.source === 'fixed') {
            this.refreshZoneEmit(leader);
            record.members.forEach((memberId) => this.refreshZoneEmit(memberId));
            break;
          }
          const emptyPayload: AudioSyncGroupPayload = {
            group: record.id,
            mastervolume: 0,
            players: [],
            type: 'dynamic',
          };
          this.notifier.notifyAudioSyncEvent([emptyPayload]);
          // Force a re-broadcast so audio_event payloads pick up the now-empty syncedzones.
          this.refreshZoneEmit(leader);
          record.members.forEach((memberId) => this.refreshZoneEmit(memberId));
          break;
        }
        default:
          this.log.warn('unknown group change event', { event, leader });
          break;
      }

      try {
        this.broadcastGroupState();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('group broadcast failed', { leader, message });
      }
    });
  }

  /**
   * Forces a re-broadcast of a zone's audio_event so the payload picks up
   * fresh `syncedzones` / `mastervolume` after a group composition change.
   */
  private refreshZoneEmit(zoneId: number): void {
    if (!this.zoneManager) return;
    if (!this.zoneManager.getState(zoneId)) return;
    try {
      this.zoneManager.applyPatch(zoneId, {}, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('failed to refresh zone emit', { zoneId, message });
    }
  }

  /**
   * The current groups as the `audio_sync_event` list. Built here once so the
   * change broadcast below and a client's connect snapshot send the same thing.
   *
   * The Loxone app learns every group from this list, the fixed ones too: the Miniserver
   * passes it on as the audioserver's `grouping` state, and the app's grouping screens only
   * treat players as a fixed group when it is listed here as `type: 'static'`. Left out, its
   * players were offered one by one, as if they were not grouped (#485).
   *
   * A fixed group is listed as Loxone configured it, also while a dynamic group holds its
   * players: the app expects that and shows the dynamic group for them. The static groups go
   * first, so the older app screens, which take the last group a player is in, see the dynamic
   * one.
   */
  public getGroupSyncPayload(): AudioSyncGroupPayload[] {
    // A room that stepped out of its fixed group is listed outside it, and the app shows it as a
    // room of its own that can join the group again (#545).
    const fixed = this.fixedDefinitions.map((definition) => {
      const { id, leader, members } = this.stepOuts.playing(definition);
      return members.length ? this.buildGroupPayload(id, leader, members, 'static') : null;
    });
    const dynamic = getAllGroups()
      .filter((record) => record.source !== 'fixed')
      .map((record) => this.buildGroupPayload(record.id, record.leader, record.members, 'dynamic'));
    return [...fixed, ...dynamic].filter((p): p is AudioSyncGroupPayload => Boolean(p));
  }

  public broadcastGroupState(): void {
    const payload = this.getGroupSyncPayload();

    if (!payload.length) {
      this.log.debug('no groups to broadcast');
      return;
    }

    this.notifier.notifyAudioSyncEvent(payload);
    this.log.debug('broadcasted groups', { count: payload.length });
  }

  public setNotifier(notifier: NotifierPort): void {
    this.notifier = notifier;
  }

  public initOnce(deps: { zoneManager: ZoneManagerFacade }): void {
    if (this.zoneManager) {
      throw new Error('group manager already initialized');
    }
    if (!deps.zoneManager) {
      throw new Error('group manager missing zone manager');
    }
    this.zoneManager = deps.zoneManager;
  }

  private get zones(): ZoneManagerFacade {
    if (!this.zoneManager) {
      throw new Error('zone manager not configured');
    }
    return this.zoneManager;
  }

  private syncAirplayGroup(leader: number): void {
    const now = Date.now();
    const last = this.lastSyncAt.get(leader) ?? 0;
    if (now - last < 1000) {
      // Put off rather than dropped: rooms picked quickly one after another all have to join.
      if (!this.pendingSyncs.has(leader)) {
        const timer = setTimeout(() => {
          this.pendingSyncs.delete(leader);
          this.syncAirplayGroup(leader);
        }, last + 1000 - now);
        timer.unref();
        this.pendingSyncs.set(leader, timer);
      }
      return;
    }
    this.lastSyncAt.set(leader, now);
    void this.airplayGroup.syncCurrentGroup(leader);
  }

  private buildGroupPayload(
    group: string,
    leader: number,
    members: readonly number[],
    type: AudioSyncGroupPayload['type'],
  ): AudioSyncGroupPayload | null {
    const leaderState = this.zones.getState(leader);
    if (!leaderState) {
      return null;
    }

    const zoneIds = Array.from(new Set<number>([leader, ...members]));
    const masterVolume = groupVolume(zoneIds.map((zoneId) => clampVolume(this.zones.getState(zoneId)?.volume)));

    const players: AudioSyncEventPlayer[] = zoneIds
      .map((zoneId) => {
        const state = this.zones.getState(zoneId);
        if (!state) {
          return null;
        }
        return {
          id: `zone-${zoneId}`,
          playerid: zoneId,
          name: state.name ?? `Zone ${zoneId}`,
        };
      })
      .filter((p): p is AudioSyncEventPlayer => Boolean(p));

    if (!players.length) {
      return null;
    }

    return { group, mastervolume: masterVolume, players, type };
  }

  /**
   * The volume of the group a room is in, named by that room or by the group's id: the average of
   * its rooms. Null when there is no such group.
   */
  public getGroupVolume(identifier: number | string): number | null {
    const group = typeof identifier === 'number' ? getGroupByZone(identifier) : getGroupById(identifier);
    if (!group) return null;
    return groupVolume(group.members.map((memberId) => clampVolume(this.zones.getState(memberId)?.volume)));
  }

  /**
   * Set the volume of the group a room is in, named by that room or by the group's id: every room
   * moves by the same amount and keeps how it stands to the others (`GroupVolumeBalance`). False
   * when there is no such group.
   */
  public setGroupVolume(identifier: number | string, target: number): boolean {
    const group = typeof identifier === 'number' ? getGroupByZone(identifier) : getGroupById(identifier);
    if (!group) {
      this.log.debug('no group found for group volume', { identifier });
      return false;
    }
    const volumes = new Map<number, number>();
    for (const memberId of group.members) {
      const state = this.zones.getState(memberId);
      if (!state) {
        this.log.debug('skip volume for unknown zone', { memberId });
        continue;
      }
      volumes.set(memberId, clampVolume(state.volume));
    }
    const planned = this.volumeBalance.plan(group.id, clampVolume(target), volumes);
    planned.forEach((level, memberId) => this.setZoneVolume(memberId, level));
    // Read back rather than trust the plan: a zone may cap the level at its own maximum.
    const reached = new Map<number, number>();
    for (const memberId of planned.keys()) {
      reached.set(memberId, clampVolume(this.zones.getState(memberId)?.volume));
    }
    this.volumeBalance.applied(group.id, reached);

    this.broadcastGroupState();
    return true;
  }

  private setZoneVolume(zoneId: number, volume: number): void {
    try {
      this.zones.handleCommand(zoneId, 'volume_set', String(volume));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('failed to update zone volume', { zoneId, message });
    }
  }

  /** Dissolves a group, named by its id or by the zone that leads it. */
  public removeGroup(identifier: number | string): void {
    const record = typeof identifier === 'number' ? getGroupByLeader(identifier) : getGroupById(identifier);

    if (!record) {
      this.log.debug('no group found for identifier', { identifier });
      return;
    }
    if (record.source === 'fixed') {
      // Configured in Loxone Config; only a new config from the Miniserver changes it.
      this.log.info('fixed group cannot be dissolved here', { identifier, leader: record.leader });
      return;
    }

    // The rooms of a fixed group its leader is in come back as that fixed group, around the same
    // leader, so they play on. Stopped with the others, a Sonos speaker that still followed the
    // leader left its group, and only the leader played on (#537).
    const kept = new Set(
      this.playingFixed
        .filter((definition) => definition.members.includes(record.leader))
        .flatMap((definition) => definition.members),
    );
    const removed = kept.size
      ? this.regroup(() => removeTrackedGroup(record.id))
      : removeTrackedGroup(record.id);
    if (!removed) {
      this.log.warn('failed to remove group', { identifier });
      return;
    }
    // A fixed group the dynamic one had taken in is there again once it is gone.
    if (this.fixedDefinitions.length) {
      this.applyFixedGroups();
    }
    // Stopped only now: with the fixed group back, the rooms that are out have music of their own
    // again. Before that they still shared the group's, and their stop stopped the fixed group (#554).
    if (kept.size) {
      this.stopFormerMembers(
        record.leader,
        record.members.filter((memberId) => !kept.has(memberId)),
      );
    }
  }

  /**
   * Put a group up, or change it. Without an id it is the group made in sonn the leader leads,
   * or a new one; a group keeps its id when another room comes to lead it. Answers the group the
   * leader is in afterwards.
   */
  public upsert(input: GroupRecordInput): GroupRecord | undefined {
    this.bringBackNamed([input.leader, ...input.members]);
    let record: GroupRecordInput & { id: string } = { ...input, id: input.id ?? this.idFor(input) };
    if (record.source !== 'fixed') {
      const zones = [record.leader, ...record.members];
      const touched = this.playingFixed.filter((definition) =>
        definition.members.some((zoneId) => zones.includes(zoneId)),
      );
      if (touched.length) {
        // The players of a fixed group always play the same source (Loxone's own definition of
        // it), so a dynamic group that takes in one of them takes in all of them.
        const all = Array.from(new Set([...zones, ...touched.flatMap((definition) => definition.members)]));
        const only = touched.length === 1 ? touched[0]! : null;
        if (only && all.length === only.members.length) {
          // Exactly the fixed group: nothing to form, only who leads it. A group made in sonn
          // that this leader leads gives way to it, so the rooms it added are out and stopped. It
          // stayed as it was, and a room taken out of it played on (#537). A group another room
          // leads is not this leader's to change.
          const holder = getGroupByZone(record.leader);
          if (holder && holder.source !== 'fixed' && holder.leader === record.leader) {
            this.removeGroup(holder.id);
          }
          this.leadFixedGroup(record.leader);
          return getGroupByZone(record.leader);
        }
        this.log.info('dynamic group takes in a fixed group', {
          leader: record.leader,
          fixedGroups: touched.map((definition) => definition.id),
          members: all,
        });
        for (const definition of touched) {
          if (definition.members.includes(record.leader)) {
            this.setFixedLeader(definition.id, record.leader);
          }
          const fixed = getGroupById(definition.id);
          if (fixed?.source === 'fixed') {
            this.regroup(() => removeTrackedGroup(fixed.id));
          }
        }
        record = { ...record, members: all };
      }
    }
    const previous = getGroupById(record.id);
    // Another room leading the same group is an update of it: its rooms play on through that.
    const { changed } = upsertGroup(record);
    if (changed) {
      // Stop members that were removed compared to previous state; keep leader playing.
      if (previous) {
        const prevMembers = new Set<number>(previous.members);
        const nextMembers = new Set<number>(record.members);
        prevMembers.forEach((memberId) => {
          if (memberId === record.leader) return;
          if (!nextMembers.has(memberId) && !getGroupByZone(memberId) && !this.stepOuts.has(memberId)) {
            void this.airplayGroup.stopGroupMembers(record.leader, [memberId]);
            try {
              this.zones.handleCommand(memberId, 'stop');
              this.zones.showOwnQueueAfterGroup(memberId);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              this.log.warn('failed to stop zone after member removal', { zoneId: memberId, message });
            }
          }
        });
      }
    }
    return getGroupByZone(record.leader);
  }

  /** The id an upsert without one gets: the group made in sonn the leader leads, or a new one. */
  private idFor(input: GroupRecordInput): string {
    const led = getGroupByLeader(input.leader);
    if (input.source === 'fixed') {
      return led?.source === 'fixed' ? led.id : newGroupId();
    }
    return led && led.source !== 'fixed' ? led.id : newGroupId();
  }

  /**
   * Take a room out of the group made in sonn it is in, as the app does when it drops one room
   * from the group: the rest of the group keeps playing, and a group left with one room is
   * dissolved, that room playing on. True when the room is out.
   *
   * Any room can go, the one whose outputs carry the music too: the music is handed to another
   * room of the group first, which carries it from then on (`handOver`).
   *
   * A fixed group, and a player of one that a group made in sonn holds, stay as they are: only a
   * new config from the Miniserver changes a fixed group, and its players always play together.
   */
  public removeMember(zoneId: number): boolean {
    let record = getGroupByZone(zoneId);
    if (!record || record.source === 'fixed') {
      return false;
    }
    if (this.fixedDefinitions.some((definition) => definition.members.includes(zoneId))) {
      return false;
    }
    if (record.leader === zoneId) {
      const next = record.members.find((memberId) => memberId !== zoneId);
      if (next === undefined) {
        return false;
      }
      record = this.handOver(record, next);
      if (!record || record.leader === zoneId) {
        return false;
      }
    }
    const members = record.members.filter((memberId) => memberId !== zoneId);
    if (members.length < 2) {
      this.removeGroup(record.leader);
    } else {
      this.upsert({ id: record.id, leader: record.leader, members, source: record.source });
    }
    return !getGroupByZone(zoneId);
  }

  /**
   * Have `to` carry the music of the group made in sonn `record` is, instead of the room that does:
   * that room is about to leave. The group comes down around the one room and up around the other
   * without any of its rooms stopping, and the music goes on through the outputs of `to`
   * (`ZoneManager.syncMusicToGroups`). The group as it is afterwards.
   */
  private handOver(record: GroupRecord, to: number): GroupRecord | undefined {
    this.log.info('group music handed to another room', { id: record.id, from: record.leader, to });
    return this.upsert({ id: record.id, leader: to, members: record.members, source: record.source });
  }

  /**
   * Put a room in the group another room is in, whoever leads it: the room says what it wants to
   * hear, and the group around that music is the one it joins (#538). A room that plays alone
   * becomes the leader of a new group. The rest of the group plays on as it was.
   *
   * A room in another group made in sonn leaves it first, so it is in one group only; that group
   * plays on without it. A room of a fixed group brings the whole fixed group along, as any group
   * with one of its players does. Refused for a room of a fixed group that another group holds,
   * which only the Miniserver's config or that group can let go.
   */
  public join(zoneId: number, targetId: number): GroupMembershipResult {
    this.bringBackNamed([zoneId]);
    const target = getGroupByZone(targetId);
    const leader = target?.leader ?? targetId;
    const members = target?.members ?? [targetId];
    if (members.includes(zoneId)) {
      return { ok: true, changed: false, leader, members: [...members] };
    }
    const own = getGroupByZone(zoneId);
    const inFixed = this.fixedDefinitions.some((definition) => definition.members.includes(zoneId));
    if (own && own.source !== 'fixed') {
      if (inFixed) {
        return { ok: false, reason: 'fixed-group' };
      }
      this.removeMember(zoneId);
    }
    const dynamic = target && target.source !== 'fixed' ? target : null;
    this.log.info('room joins a group', { zoneId, target: targetId, id: dynamic?.id });
    this.upsert({ id: dynamic?.id, leader, members: [...members, zoneId], source: 'manual' });
    const now = getGroupByZone(zoneId);
    if (now?.leader !== leader) {
      return { ok: false, reason: 'not-joined' };
    }
    return { ok: true, changed: true, leader, members: [...now.members] };
  }

  /**
   * Take a room out of its group, the rest playing on, as the B&O leave does (#538), whichever
   * room it is. A room that plays alone is already out. Refused for a room of a fixed group: only
   * the Miniserver's config changes that one (`removeMember`).
   */
  public leave(zoneId: number): GroupMembershipResult {
    this.stepOuts.delete(zoneId);
    const record = getGroupByZone(zoneId);
    if (!record || record.members.length < 2) {
      return { ok: true, changed: false, leader: zoneId, members: [] };
    }
    if (record.source === 'fixed') {
      return { ok: false, reason: 'fixed-group' };
    }
    if (this.fixedDefinitions.some((definition) => definition.members.includes(zoneId))) {
      return { ok: false, reason: 'fixed-group' };
    }
    // Logged here: a leave over the API leaves no other trace, and one sent a moment after a join
    // was what took a new group of two down again (#538).
    this.log.info('room leaves its group', { zoneId, id: record.id });
    if (!this.removeMember(zoneId)) {
      return { ok: false, reason: 'not-left' };
    }
    return { ok: true, changed: true, leader: zoneId, members: [] };
  }

  /**
   * Take a room out of its group: its speaker went to an input of its own by itself, as a Sonos
   * soundbar does when the TV comes on and Sonos takes it out of its group ("Ungroup on
   * Autoplay"). The rest stays a group, the music handed to another room first when the room
   * carried it. A room leaves a dynamic group for good, as it would by hand. A fixed group, the one
   * kind of group a room never leaves, it leaves for now: so sonn and the Loxone app say what the
   * speakers do, and the app shows the room as one of its own that can join the group again
   * (#545); it is back as the group plays again (`bringBack`). Nothing is stopped here, its speaker
   * least of all. True when the room is out.
   */
  public stepOut(zoneId: number): boolean {
    let record = getGroupByZone(zoneId);
    if (!record || record.members.length < 2) {
      return false;
    }
    if (record.leader === zoneId) {
      const next = record.members.find((memberId) => memberId !== zoneId)!;
      this.setFixedLeader(record.id, next);
      record = this.handOver(record, next);
      if (!record || record.leader === zoneId) {
        return false;
      }
    }
    // A player of a fixed group belongs to that group, whatever group holds it now. Out of a
    // dynamic group it is kept only until the next play, so its speaker is left alone meanwhile.
    const fixed = this.fixedDefinitions.find((definition) => definition.members.includes(zoneId));
    this.stepOuts.add(zoneId, fixed?.id ?? record.id);
    this.log.info('room steps out of its group; its speaker went to an input of its own', { zoneId, id: record.id });
    if (record.source === 'fixed') {
      this.applyFixedGroups();
    } else {
      const members = record.members.filter((memberId) => memberId !== zoneId);
      if (members.length < 2) {
        this.removeGroup(record.id);
      } else {
        this.upsert({ id: record.id, leader: record.leader, members, source: record.source });
      }
    }
    this.broadcastGroupState();
    return !getGroupByZone(zoneId);
  }

  /** Whether the room stepped out of its group (`stepOut`). */
  public isAway(zoneId: number): boolean {
    return this.stepOuts.has(zoneId);
  }

  /**
   * Bring the rooms that stepped out of the fixed group of `zoneId` back into it as it plays: the
   * next play is the group's, in all its rooms. One whose speaker still plays its own input stays
   * out (a soundbar still on TV), except `zoneId` itself when something was `chosen` to play in it:
   * that takes its speaker from the TV anyway, and the speaker can go on reporting the TV after it
   * is off (#545). A room out of a dynamic group is not brought back. The rooms that came back.
   */
  public bringBack(zoneId: number, chosen = false): number[] {
    this.stepOuts.prune((_zoneId, groupId) => this.isFixedId(groupId));
    if (!this.stepOuts.size) {
      return [];
    }
    if (this.stepOuts.has(zoneId) && !chosen && this.playsOwnInput(zoneId)) {
      return [];
    }
    const back = this.fixedDefinitions
      .filter((definition) => definition.members.includes(zoneId))
      .flatMap((definition) => this.stepOuts.outOf(definition.id))
      .filter((awayId) => (chosen && awayId === zoneId) || !this.playsOwnInput(awayId));
    if (!back.length) {
      return [];
    }
    back.forEach((awayId) => this.stepOuts.delete(awayId));
    this.log.info('rooms back in their fixed group as it plays again', { zoneId, rooms: back });
    this.applyFixedGroups();
    this.broadcastGroupState();
    return back;
  }

  /** The fixed groups as they play, without the rooms that stepped out of them. */
  private get playingFixed(): FixedGroupDefinition[] {
    return this.stepOuts.playingGroups(this.fixedDefinitions);
  }

  /** The room's speaker plays an input of its own: TV audio or a line-in. */
  private playsOwnInput(zoneId: number): boolean {
    const state = this.zoneManager?.getState(zoneId);
    return state?.audiotype === AudioType.LineIn && state.mode === 'play';
  }

  /** A room that stepped out of its group and is put in one by hand is back. */
  private bringBackNamed(zoneIds: readonly number[]): void {
    if (zoneIds.filter((zoneId) => this.stepOuts.delete(zoneId)).length) {
      this.applyFixedGroups();
    }
  }

  private isFixedId(id: string): boolean {
    return this.fixedDefinitions.some((definition) => definition.id === id);
  }

  private setFixedLeader(id: string, leader: number): void {
    const definition = this.fixedDefinitions.find((d) => d.id === id);
    if (definition?.members.includes(leader)) {
      definition.leader = leader;
    }
  }

  /** The ids of the Loxone fixed groups, which are their uuids in the Miniserver's config. */
  public getFixedGroupIds(): string[] {
    return this.fixedDefinitions.map((definition) => definition.id);
  }

    public getAllGroups(): ReadonlyArray<GroupRecord> {
    return getAllGroups();
  }

  /**
   * Bring the tracked fixed groups in line with the Miniserver's config.
   *
   * Called with the full list every time a config arrives (and at startup from the stored
   * one): groups no longer in it are removed, new ones are created, changed membership is
   * applied. The players then follow their leader through the same machinery as a dynamic
   * group.
   *
   * Loxone gives a fixed group no master: its players always play the same source, whichever of
   * them it was started on. So the leader is only who plays for the group right now. It starts
   * as the first player and moves to whichever player content is started on
   * (`leadFixedGroup`); a new config keeps the leader the group already has.
   */
  public reconcileFixedGroups(definitions: readonly FixedGroupDefinition[]): void {
    const previous = new Map(this.fixedDefinitions.map((definition) => [definition.id, definition.leader]));
    const claimed = new Set<number>();
    const wanted: FixedGroupDefinition[] = [];
    for (const definition of definitions) {
      const zones = Array.from(
        new Set([definition.leader, ...definition.members].filter((id) => Number.isInteger(id) && id > 0)),
      );
      if (zones.length < 2 || !definition.id || wanted.some((w) => w.id === definition.id)) {
        continue;
      }
      const taken = zones.filter((zoneId) => claimed.has(zoneId));
      if (taken.length) {
        this.log.warn('fixed group skipped: zones already in another fixed group', {
          id: definition.id,
          zones: taken,
        });
        continue;
      }
      zones.forEach((zoneId) => claimed.add(zoneId));
      const kept = previous.get(definition.id);
      const leader = kept !== undefined && zones.includes(kept) ? kept : zones[0]!;
      wanted.push({ id: definition.id, leader, members: zones });
    }
    const listed = (list: readonly FixedGroupDefinition[]): string =>
      JSON.stringify(list.map((definition) => [definition.id, definition.members]));
    const changed = listed(this.fixedDefinitions) !== listed(wanted);
    const dropped = this.fixedDefinitions.filter(
      (definition) => !wanted.some((w) => w.id === definition.id),
    );
    this.fixedDefinitions = wanted;
    // A room stays out of a fixed group that still has it.
    this.stepOuts.prune((zoneId, groupId) => {
      const definition = wanted.find((d) => d.id === groupId);
      return definition ? definition.members.includes(zoneId) : !dropped.some((d) => d.id === groupId);
    });
    this.applyFixedGroups();
    if (!changed) {
      return;
    }
    // Retracted as a dissolved dynamic group is, by naming it without players: the broadcast
    // below sends nothing once no group is left, and the app would go on showing it.
    if (dropped.length) {
      this.notifier.notifyAudioSyncEvent(
        dropped.map((definition) => ({
          group: definition.id,
          mastervolume: 0,
          players: [],
          type: 'static',
        })),
      );
    }
    // A fixed group whose players a dynamic group holds is not in the tracker, so no group
    // change announces what happened to it.
    this.broadcastGroupState();
  }

  /**
   * Make `zoneId` the room that drives the fixed group it is in, as the app asks when it groups
   * exactly that group's players from it. True when the group was handed over. The group stays up
   * meanwhile, and its music plays on.
   */
  public leadFixedGroup(zoneId: number): boolean {
    const record = getGroupByZone(zoneId);
    if (!record || record.source !== 'fixed' || record.leader === zoneId) {
      return false;
    }
    this.setFixedLeader(record.id, zoneId);
    this.log.info('fixed group driven from another player', {
      id: record.id,
      from: record.leader,
      to: zoneId,
    });
    this.upsert({ id: record.id, leader: zoneId, members: record.members, source: 'fixed' });
    return true;
  }

  /** Put the tracked fixed groups up as `fixedDefinitions` says, around the dynamic groups. */
  private applyFixedGroups(): void {
    const playing = this.playingFixed;
    const wanted = new Map(playing.map((definition) => [definition.id, definition]));

    for (const record of getAllGroups()) {
      if (record.source !== 'fixed') continue;
      const next = wanted.get(record.id);
      if (!next) {
        removeTrackedGroup(record.id);
      } else if (next.leader !== record.leader) {
        this.regroup(() => removeTrackedGroup(record.id));
      }
    }

    // A dynamic group that holds a player of a fixed group holds all of them.
    for (const record of getAllGroups()) {
      if (record.source === 'fixed') continue;
      const touched = playing.filter((definition) =>
        definition.members.some((zoneId) => record.members.includes(zoneId)),
      );
      const missing = touched.flatMap((d) => d.members).filter((zoneId) => !record.members.includes(zoneId));
      if (!missing.length) continue;
      this.upsert({ id: record.id, leader: record.leader, members: record.members, source: record.source });
    }

    for (const definition of playing) {
      const holder = getGroupByZone(definition.leader);
      if (holder && holder.source !== 'fixed') continue;
      this.upsert({ id: definition.id, leader: definition.leader, members: definition.members, source: 'fixed' });
    }
  }

  /**
   * Stop the rooms that played along with `leader` in a group that is gone; the leader plays on,
   * and so does a room that went over to another group.
   */
  private stopFormerMembers(leader: number, members: readonly number[]): void {
    const left = members.filter(
      (memberId) => memberId !== leader && !getGroupByZone(memberId) && !this.stepOuts.has(memberId),
    );
    if (!left.length) return;
    void this.airplayGroup.stopGroupMembers(leader, left);
    for (const memberId of left) {
      try {
        this.zones.handleCommand(memberId, 'stop');
        this.zones.showOwnQueueAfterGroup(memberId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('failed to stop zone after group removal', { zoneId: memberId, message });
      }
    }
  }

  private regroup<T>(step: () => T): T {
    this.regrouping = true;
    try {
      return step();
    } finally {
      this.regrouping = false;
    }
  }

  /**
   * Keep the groups made in sonn as they are now. Written whole from the tracker rather than one
   * entry at a time: a group can lose a room to another one, or be gone, without being touched
   * by name.
   */
  private schedulePersist(): void {
    if (this.persistPending) return;
    this.persistPending = true;
    queueMicrotask(() => {
      this.persistPending = false;
      void this.persistGroups().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('failed to store the groups', { message });
      });
    });
  }

  private persistGroups(): Promise<AudioServerConfig> {
    return this.configPort.updateConfig((cfg) => {
      if (!cfg.groups) cfg.groups = { powerGroups: [], audioGroups: [] };
      cfg.groups.audioGroups = getAllGroups()
        .filter((record) => record.source === 'manual')
        .map((record) => ({ id: record.id, origin: record.leader, members: [...record.members] }));
    });
  }
}

export type GroupManagerReadPort = Pick<GroupManager, 'getAllGroups'>;

/** What the Loxone config service needs to apply the Miniserver's fixed groups. */
export type FixedGroupsPort = Pick<GroupManager, 'reconcileFixedGroups'>;

/** The group list a Loxone client is sent on connect, as the change broadcast sends it. */
export type GroupSyncSnapshotPort = Pick<GroupManager, 'getGroupSyncPayload'>;

/**
 * Grouping as the public API needs it. Kept separate from the read port so a consumer
 * that only lists groups still cannot change them.
 */
export type GroupManagerWritePort = Pick<GroupManager, 'upsert' | 'removeGroup' | 'join' | 'leave' | 'setGroupVolume'>;

type GroupManagerDeps = {
  notifier: NotifierPort;
  airplayGroup: AirplayGroupCoordinator;
  configPort: ConfigPort;
};

export function createGroupManager(deps: GroupManagerDeps): GroupManager {
  return new GroupManager(deps.notifier, deps.airplayGroup, deps.configPort);
}
