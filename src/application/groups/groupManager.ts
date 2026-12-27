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
import { GroupVolumeBalance } from '@/application/groups/groupVolumeBalance';

type GroupChangeEvent = 'new' | 'update' | 'remove';

/**
 * What a join or leave of one room came to. `members` is the room's group afterwards, leader
 * first, and empty when it plays alone; `changed` is false when it already was where it was asked
 * to be.
 */
export type GroupMembershipResult =
  | { ok: true; changed: boolean; leader: number; members: number[] }
  | { ok: false; reason: 'leads-group' | 'fixed-group' | 'not-joined' | 'not-left' };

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
  /** Set while a group is taken down only to be put up again in another shape. */
  private regrouping = false;
  /** A write of the groups made in sonn is due; several changes in one tick make one write. */
  private persistPending = false;

  constructor(notifier: NotifierPort, airplayGroup: AirplayGroupCoordinator, configPort: ConfigPort) {
    this.notifier = notifier;
    this.airplayGroup = airplayGroup;
    this.configPort = configPort;
    onGroupChanged((event: GroupChangeEvent, leader: number, record: GroupRecord): void => {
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
          this.syncAirplayGroup(leader);
          this.zones.syncGroupMembersToLeader(leader);
          this.refreshZoneEmit(leader);
          break;
        case 'remove': {
          this.log.info('group removed', context);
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
    const fixed = this.fixedDefinitions.map((definition) =>
      this.buildGroupPayload(definition.id, definition.leader, definition.members, 'static'),
    );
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

    const masterVolume = clampVolume(leaderState.volume);
    const zoneIds = Array.from(new Set<number>([leader, ...members]));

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

  public async applyMasterVolume(zoneId: number, target: number): Promise<void> {
    const group = getGroupByZone(zoneId);
    if (!group) {
      this.log.debug('no group found for zone', { zoneId });
      return;
    }

    const leaderState = this.zones.getState(group.leader);
    if (!leaderState) {
      this.log.warn('leader state missing', { leader: group.leader });
      return;
    }

    const volumes = new Map<number, number>();
    for (const memberId of new Set<number>([group.leader, ...group.members])) {
      const state = this.zones.getState(memberId);
      if (!state) {
        this.log.debug('skip volume sync for unknown zone', { memberId });
        continue;
      }
      volumes.set(memberId, clampVolume(state.volume));
    }
    const planned = this.volumeBalance.plan(group.leader, clampVolume(target), volumes);
    planned.forEach((level, memberId) => this.setZoneVolume(memberId, level));
    // Read back rather than trust the plan: a zone may cap the level at its own maximum.
    const reached = new Map<number, number>();
    for (const memberId of planned.keys()) {
      reached.set(memberId, clampVolume(this.zones.getState(memberId)?.volume));
    }
    this.volumeBalance.applied(group.leader, reached);

    this.broadcastGroupState();
  }

  /**
   * Apply the Sendspin group volume algorithm: move all players by the same delta,
   * clamp to [0,100], redistribute any lost delta across unclamped players until
   * either the target group volume is achieved as closely as possible or all players
   * are clamped.
   */
  public applySpecGroupVolume(zoneId: number, target: number): void {
    const group = getGroupByZone(zoneId);
    const memberIds = group ? new Set<number>([group.leader, ...group.members]) : new Set([zoneId]);
    const players = [...memberIds].map((id) => {
      const state = this.zones.getState(id);
      return { id, volume: clampVolume(state?.volume) };
    });
    if (!players.length) return;

    const currentGroupVolume =
      players.reduce((acc, p) => acc + p.volume, 0) / Math.max(players.length, 1);
    let remainingDelta = clampVolume(target) - currentGroupVolume;

    // Iteratively redistribute lost delta.
    for (let i = 0; i < 10; i += 1) {
      let lostDelta = 0;
      const unclamped: number[] = [];
      const nextVolumes: number[] = [];
      players.forEach((p, idx) => {
        const proposed = p.volume + remainingDelta;
        const clamped = clampVolume(proposed);
        nextVolumes[idx] = clamped;
        if (clamped !== proposed) {
          lostDelta += proposed - clamped;
        } else {
          unclamped.push(idx);
        }
      });

      players.forEach((p, idx) => {
        p.volume = nextVolumes[idx] ?? 0;
      });

      if (Math.abs(lostDelta) < 0.0001 || !unclamped.length) {
        break;
      }

      remainingDelta = lostDelta / unclamped.length;
    }

    players.forEach((p) => {
      this.setZoneVolume(p.id, p.volume);
    });
    this.broadcastGroupState();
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
      this.fixedDefinitions
        .filter((definition) => definition.members.includes(record.leader))
        .flatMap((definition) => definition.members),
    );
    const removed = kept.size
      ? this.regroup(() => removeTrackedGroup(record.id))
      : removeTrackedGroup(record.id);
    if (removed && kept.size) {
      this.stopFormerMembers(
        record.leader,
        record.members.filter((memberId) => !kept.has(memberId)),
      );
    }
    if (!removed) {
      this.log.warn('failed to remove group', { identifier });
      return;
    }
    // A fixed group the dynamic one had taken in is there again once it is gone.
    if (this.fixedDefinitions.length) {
      this.applyFixedGroups();
    }
  }

  /**
   * Put a group up, or change it. Without an id it is the group made in sonn the leader leads,
   * or a new one; a group keeps its id when another room comes to lead it. Answers the group the
   * leader is in afterwards.
   */
  public upsert(input: GroupRecordInput): GroupRecord | undefined {
    let record: GroupRecordInput & { id: string } = { ...input, id: input.id ?? this.idFor(input) };
    if (record.source !== 'fixed') {
      const zones = [record.leader, ...record.members];
      const touched = this.fixedDefinitions.filter((definition) =>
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
            definition.leader = record.leader;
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
    // Another room leading the same group is told as the group coming down around the old leader
    // and up around the new one; its rooms play on through that.
    const { changed } =
      previous && previous.leader !== record.leader
        ? this.regroup(() => upsertGroup(record))
        : upsertGroup(record);
    if (changed) {
      // Stop members that were removed compared to previous state; keep leader playing.
      if (previous) {
        const prevMembers = new Set<number>(previous.members);
        const nextMembers = new Set<number>(record.members);
        prevMembers.forEach((memberId) => {
          if (memberId === record.leader) return;
          if (!nextMembers.has(memberId) && !getGroupByZone(memberId)) {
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
   * Take a member out of the group made in sonn it is in, as the app does when it drops one room
   * from the group: the rest of the group keeps playing, and a group left with one zone is
   * dissolved. True when the zone is out.
   *
   * A fixed group, and a player of one that a group made in sonn holds, stay as they are: only a
   * new config from the Miniserver changes a fixed group, and its players always play together.
   */
  public removeMember(zoneId: number): boolean {
    const record = getGroupByZone(zoneId);
    if (!record || record.source === 'fixed' || record.leader === zoneId) {
      return false;
    }
    if (this.fixedDefinitions.some((definition) => definition.members.includes(zoneId))) {
      return false;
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
   * Put a room in the group another room is in, whoever leads it: the room says what it wants to
   * hear, and the group around that music is the one it joins (#538). A room that plays alone
   * becomes the leader of a new group. The rest of the group plays on as it was.
   *
   * A room in another group made in sonn leaves it first, so it is in one group only. A room of a
   * fixed group brings the whole fixed group along, as any group with one of its players does.
   * Refused for a room that leads a group of its own, since the others follow its music and have
   * nothing left to hear, and for a room of a fixed group that another group holds, which only the
   * Miniserver's config or that group can let go.
   */
  public join(zoneId: number, targetId: number): GroupMembershipResult {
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
      if (own.leader === zoneId) {
        return { ok: false, reason: 'leads-group' };
      }
      this.removeMember(zoneId);
    }
    const dynamic = target && target.source !== 'fixed' ? target : null;
    this.upsert({ id: dynamic?.id, leader, members: [...members, zoneId], source: 'manual' });
    const now = getGroupByZone(zoneId);
    if (now?.leader !== leader) {
      return { ok: false, reason: 'not-joined' };
    }
    return { ok: true, changed: true, leader, members: [...now.members] };
  }

  /**
   * Take a room out of its group, the rest playing on, as the B&O leave does (#538). A room that
   * plays alone is already out. Refused for the leader, whose music the others follow, and for a
   * room of a fixed group: only the Miniserver's config changes that one (`removeMember`).
   */
  public leave(zoneId: number): GroupMembershipResult {
    const record = getGroupByZone(zoneId);
    if (!record || record.members.length < 2) {
      return { ok: true, changed: false, leader: zoneId, members: [] };
    }
    if (record.source === 'fixed') {
      return { ok: false, reason: 'fixed-group' };
    }
    if (record.leader === zoneId) {
      return { ok: false, reason: 'leads-group' };
    }
    if (this.fixedDefinitions.some((definition) => definition.members.includes(zoneId))) {
      return { ok: false, reason: 'fixed-group' };
    }
    if (!this.removeMember(zoneId)) {
      return { ok: false, reason: 'not-left' };
    }
    return { ok: true, changed: true, leader: zoneId, members: [] };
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
   * Make `zoneId` the leader of the fixed group it is in. True when the group was handed over.
   *
   * With `endPreviousLeader` the old leader's own playback is ended first: content is about to
   * be started on the new one, and what the old leader played would otherwise go on as a session
   * nobody hears. A regroup from the app leaves it alone.
   */
  public leadFixedGroup(zoneId: number, opts: { endPreviousLeader?: boolean } = {}): boolean {
    const record = getGroupByZone(zoneId);
    if (!record || record.source !== 'fixed' || record.leader === zoneId) {
      return false;
    }
    const definition = this.fixedDefinitions.find((d) => d.id === record.id);
    if (definition) {
      definition.leader = zoneId;
    }
    this.log.info('fixed group led by another player', {
      id: record.id,
      from: record.leader,
      to: zoneId,
    });
    // Down before the old leader is stopped: stopped as a member, it would stop the whole group.
    this.regroup(() => removeTrackedGroup(record.id));
    if (opts.endPreviousLeader) {
      try {
        this.zones.handleCommand(record.leader, 'stop');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('failed to stop the previous leader of a fixed group', { zoneId: record.leader, message });
      }
    }
    this.upsert({ id: record.id, leader: zoneId, members: record.members, source: 'fixed' });
    return true;
  }

  /** Put the tracked fixed groups up as `fixedDefinitions` says, around the dynamic groups. */
  private applyFixedGroups(): void {
    const wanted = new Map(this.fixedDefinitions.map((definition) => [definition.id, definition]));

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
      const touched = this.fixedDefinitions.filter((definition) =>
        definition.members.some((zoneId) => record.members.includes(zoneId)),
      );
      const missing = touched.flatMap((d) => d.members).filter((zoneId) => !record.members.includes(zoneId));
      if (!missing.length) continue;
      this.upsert({ id: record.id, leader: record.leader, members: record.members, source: record.source });
    }

    for (const definition of this.fixedDefinitions) {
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
    const left = members.filter((memberId) => memberId !== leader && !getGroupByZone(memberId));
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
      if (!cfg.groups) cfg.groups = { mixedGroupEnabled: false, powerGroups: [], audioGroups: [] };
      cfg.groups.audioGroups = getAllGroups()
        .filter((record) => record.source === 'manual')
        .map((record) => ({ id: record.id, leader: record.leader, members: [...record.members] }));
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
export type GroupManagerWritePort = Pick<GroupManager, 'upsert' | 'removeGroup' | 'join' | 'leave' | 'applyMasterVolume'>;

type GroupManagerDeps = {
  notifier: NotifierPort;
  airplayGroup: AirplayGroupCoordinator;
  configPort: ConfigPort;
};

export function createGroupManager(deps: GroupManagerDeps): GroupManager {
  return new GroupManager(deps.notifier, deps.airplayGroup, deps.configPort);
}
