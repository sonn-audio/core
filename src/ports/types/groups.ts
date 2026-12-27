export interface AudioSyncEventPlayer {
  id: string;
  playerid: number;
  name: string;
}

export interface AudioSyncGroupPayload {
  group: string;
  mastervolume: number;
  players: AudioSyncEventPlayer[];
  /** `static` is a Loxone fixed group, `dynamic` every other group. */
  type: 'dynamic' | 'static';
}

/**
 * Where a group comes from.
 *
 * - `manual`: made in sonn (Loxone app, public API, a Sendspin client) and kept in
 *   `groups.audioGroups`.
 * - `fixed`: a Loxone fixed group ("Audio Player Gruppe fixed"), configured in Loxone Config
 *   and handed to us in the Miniserver's audioserver config. The Miniserver is its source of
 *   truth: it is never persisted, it is announced as a static group rather than a dynamic one,
 *   and no ungroup command dissolves it. See `GroupManager.reconcileFixedGroups`.
 *
 * A group made in a speaker's own app (Sonos, B&O) is no record here: the speakers keep it, and
 * the API shows it from them (`StateControllerManager.speakerGroupLeaderOf`).
 */
export type GroupSource = 'manual' | 'fixed';

/** A fixed group as the Miniserver's config describes it, already narrowed to our zones. */
export interface FixedGroupDefinition {
  /** The group's uuid in the Loxone config, which is also its id here. */
  id: string;
  /** The first of its players that is one of our zones. */
  leader: number;
  /** All of its players that are our zones, leader first. */
  members: number[];
}

/**
 * A group of zones playing as one, tracked in memory.
 *
 * A group is the music, not its leader: its `id` stays the same while rooms join and leave and
 * while another room leads it (#538). The leader is the room whose stream the others play; a
 * zone is in one group at most.
 */
export interface GroupRecord {
  /** The group's own id: `grp-…` for one made in sonn, the Loxone uuid for a fixed group. */
  id: string;
  /** The zone whose stream the group plays. */
  leader: number;
  /** All zones of the group, leader first. */
  members: number[];
  source: GroupSource;
  /** Last modification timestamp */
  updatedAt: number;
}

/** What the tracker is given: a record without its timestamp, and without an id for a new one. */
export type GroupRecordInput = Omit<GroupRecord, 'updatedAt' | 'id'> & { id?: string };

export type GroupChangeEvent = 'new' | 'update' | 'remove';

/**
 * Told of every change, after the tracker is consistent again: a zone taken into one group has
 * already left the other when the other's change is told.
 *
 * An `update` comes with the group as it was. Another room leading the same group is an `update`
 * too: the group and its music go on, and only the room whose outputs drive it on the devices
 * changed. A listener that keeps something per leader moves it over rather than starting again.
 */
export type GroupChangeListener = (
  event: GroupChangeEvent,
  leader: number,
  record: GroupRecord,
  previous?: GroupRecord,
) => void;
