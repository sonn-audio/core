import type { ComponentLogger } from '@/shared/logging/logger';
import type { ZoneContext } from '@/application/zones/internal/zoneTypes';

export type SpeakerFollowingDeps = {
  getRoom: (zoneId: number) => ZoneContext | undefined;
  /** The rooms that play the music of this one on outputs of their own; see `ZoneManager.roomsPlayingOnOwnOutputs`. */
  roomsPlayingOnOwnOutputs: (ctx: ZoneContext) => ZoneContext[];
  /** Whether sonn plays music of its own in the room. */
  hasOwnSession: (ctx: ZoneContext) => boolean;
  /** The source of its own the speaker of a room is on, when others of its make can play along with it. */
  sourceOf: (zoneId: number) => string | null;
  canFollow: (zoneId: number) => boolean;
  /** The room whose speaker this one's plays along with. */
  leaderOf: (zoneId: number) => number | null;
  playsNothing: (zoneId: number) => boolean;
  follow: (zoneId: number, leaderId: number) => Promise<void>;
  isGrouped: (zoneId: number, withId: number) => boolean;
  join: (zoneId: number, leaderId: number) => void;
  /** Takes a room out of its group; what its speaker plays by itself goes on. */
  leave: (zoneId: number) => void;
  showStopped: (zoneId: number) => void;
  log: ComponentLogger;
};

/** How long a speaker gets to play along before it is asked again. */
const RETRY_MS = 10_000;
/** A speaker says it stopped before its leader says the same. */
const SETTLE_MS = 1_500;

/**
 * Speakers that play along with each other by themselves, as Bang & Olufsen products do, and the groups of
 * sonn: the one is made to match the other. In a group whose music is a source of one of those speakers the
 * others are told to play along with it, and get the sound from it. Speakers grouped in their own app are
 * a group here too.
 */
export class SpeakerFollowing {
  private readonly followed = new Map<number, { leader: number; source: string | null }>();
  private readonly asked = new Map<number, { wanted: string; until: number }>();
  private readonly leaving = new Map<number, NodeJS.Timeout>();

  constructor(private readonly deps: SpeakerFollowingDeps) {}

  /** The rooms of the group whose speakers get the sound from the speaker of this one. */
  public roomsFor(ctx: ZoneContext): ZoneContext[] {
    if (this.sourceFor(ctx) === null) return [];
    return this.deps.roomsPlayingOnOwnOutputs(ctx).filter(({ id }) => this.deps.canFollow(id));
  }

  /** Has the speakers of the group of a room play along with its own. */
  public update(leaderId: number): void {
    const ctx = this.deps.getRoom(leaderId);
    if (!ctx || ctx.state.mode !== 'play') return;
    const source = this.sourceFor(ctx);
    for (const { id } of this.roomsFor(ctx)) {
      if (this.deps.leaderOf(id) === leaderId) {
        this.followed.set(id, { leader: leaderId, source });
        continue;
      }
      const wanted = `${leaderId} ${source}`;
      const asked = this.asked.get(id);
      if (this.leaving.has(id) || (asked?.wanted === wanted && Date.now() < asked.until)) continue;
      this.asked.set(id, { wanted, until: Date.now() + RETRY_MS });
      this.deps.log.info('speaker is told to play along with another', { zoneId: id, leaderId, source });
      this.deps.follow(id, leaderId).catch((err: unknown) =>
        this.deps.log.warn('speaker does not play along', { zoneId: id, leaderId, message: err instanceof Error ? err.message : String(err) }));
    }
  }

  /** The speaker of a room began or ended to play along with another. */
  public changed(zoneId: number): void {
    const { deps } = this;
    const leader = deps.leaderOf(zoneId);
    if (leader !== null) {
      clearTimeout(this.leaving.get(zoneId));
      this.leaving.delete(zoneId);
      this.asked.delete(zoneId);
      this.followed.set(zoneId, { leader, source: deps.sourceOf(leader) });
      if (deps.isGrouped(zoneId, leader)) return;
      deps.log.info('speakers grouped in their own app', { zoneId, leaderId: leader });
      deps.join(zoneId, leader);
      return;
    }
    const before = this.followed.get(zoneId);
    this.followed.delete(zoneId);
    if (!before || !deps.isGrouped(zoneId, before.leader)) return;
    const timer = setTimeout(() => {
      this.leaving.delete(zoneId);
      this.stopped(zoneId, before);
    }, SETTLE_MS);
    timer.unref();
    this.leaving.set(zoneId, timer);
  }

  public stopAll(): void {
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
    this.followed.clear();
    this.asked.clear();
  }

  private stopped(zoneId: number, before: { leader: number; source: string | null }): void {
    const { deps } = this;
    const leader = deps.getRoom(before.leader);
    if (!leader || !deps.isGrouped(zoneId, before.leader)) return;
    // Only the speaker that goes while the other plays on was taken out. Else the source ended or changed.
    if (leader.state.mode !== 'play' || before.source === null || this.sourceFor(leader) !== before.source) {
      this.update(before.leader);
      return;
    }
    deps.log.info('speaker taken out of its group in its own app', { zoneId, leaderId: before.leader });
    deps.leave(zoneId);
    if (deps.playsNothing(zoneId)) deps.showStopped(zoneId);
  }

  private sourceFor(ctx: ZoneContext): string | null {
    return ctx.music.room === ctx.id && !this.deps.hasOwnSession(ctx) ? this.deps.sourceOf(ctx.id) : null;
  }
}
