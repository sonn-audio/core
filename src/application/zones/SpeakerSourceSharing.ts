import type { ComponentLogger } from '@/shared/logging/logger';
import type { ZoneContext } from '@/application/zones/internal/zoneTypes';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { AudioManager } from '@/application/playback/audioManager';
import type { OutputRouter } from '@/application/zones/OutputRouter';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import { isHeardAlong, type PlaybackMetadata } from '@/ports/types/playback';
import type { SessionKey } from '@/ports/types/SessionKey';

export type SpeakerSourceSharingDeps = {
  audioManager: Pick<AudioManager, 'startExternalPlayback' | 'stopPlayback' | 'getSession' | 'updateSessionMetadata' | 'updateSessionTiming' | 'hasOwnSession'>;
  outputRouter: Pick<OutputRouter, 'dispatchOutputs' | 'notifyOutputMetadata'>;
  getRoom: (zoneId: number) => ZoneContext | undefined;
  /** The rooms that play the music of this one on outputs of their own; see `ZoneManager.roomsPlayingOnOwnOutputs`. */
  roomsPlayingOnOwnOutputs: (ctx: ZoneContext) => ZoneContext[];
  /** What the room's speaker plays from a source of its own that others may hear; null when there is no such thing. */
  ownSourceOf: (zoneId: number) => string | null;
  hearOwnSource: (zoneId: number, rooms: number[], onEnd: HeardEnd) => Promise<HeardSource>;
  leaveGroup: (zoneId: number) => void;
  /** Has the session made in the format of the outputs of `room`. */
  alignOutputFormat: (carrierId: number, room: ZoneContext) => void;
  log: ComponentLogger;
};

type Shared = {
  readonly wanted: string;
  readonly key: SessionKey;
  readonly rooms: ZoneContext[];
  heard: HeardSource | null;
  since: number;
};

/** How long a source that would not be heard is left alone. */
const RETRY_MS = 10_000;

/**
 * Lets the other rooms of a group hear what the speaker of one of them plays from a source of its own, such as
 * the radio of a television. The speaker itself plays on, untouched: the controls of the group are those of its
 * source. The others play its sound from a session that is marked as heard along, so it never counts as music
 * of sonn's own that the speaker was taken away from.
 */
export class SpeakerSourceSharing {
  private readonly shared = new Map<number, Shared>();
  private readonly refused = new Map<number, { wanted: string; until: number }>();

  constructor(private readonly deps: SpeakerSourceSharingDeps) {}

  /** Brings what is shared in line with the group of the room and what its speaker plays. */
  public update(zoneId: number, patch: Partial<ZoneState> = {}): void {
    const ctx = this.deps.getRoom(zoneId);
    const current = this.shared.get(zoneId);
    const rooms = ctx ? this.roomsFor(ctx) : [];
    const wanted = ctx && rooms.length ? `${this.deps.ownSourceOf(zoneId)} ${ctx.music.key} ${rooms.map(({ id }) => id).join()}` : null;
    if (current?.wanted === wanted) {
      if (ctx && current?.heard) this.show(ctx, current, patch);
      return;
    }
    if (current) this.end(zoneId, current);
    if (!ctx || !wanted) return;
    const refused = this.refused.get(zoneId);
    if (refused?.wanted === wanted && Date.now() < refused.until) return;
    this.refused.delete(zoneId);
    const next: Shared = { wanted, key: ctx.music.key, rooms, heard: null, since: Date.now() };
    this.shared.set(zoneId, next);
    void this.begin(ctx, next);
  }

  public updateAll(zoneIds: Iterable<number>): void {
    for (const zoneId of new Set([...zoneIds, ...this.shared.keys()])) this.update(zoneId);
  }

  public stopAll(): void {
    for (const [zoneId, shared] of this.shared) this.end(zoneId, shared);
  }

  private roomsFor(ctx: ZoneContext): ZoneContext[] {
    if (ctx.music.room !== ctx.id || ctx.state.mode !== 'play' || !this.deps.ownSourceOf(ctx.id)) return [];
    if (this.deps.audioManager.hasOwnSession(ctx.music.key)) return [];
    return this.deps.roomsPlayingOnOwnOutputs(ctx);
  }

  private async begin(ctx: ZoneContext, shared: Shared): Promise<void> {
    const { audioManager, outputRouter, log } = this.deps;
    const isCurrent = (): boolean => this.shared.get(ctx.id) === shared;
    try {
      const rooms = shared.rooms.map(({ id }) => id);
      const heard = await this.deps.hearOwnSource(ctx.id, rooms, (dismissed, isOtherFormat) => {
        if (!isCurrent()) return;
        if (dismissed) this.takenOut(ctx.id, shared);
        else if (isOtherFormat) {
          this.end(ctx.id, shared);
          this.update(ctx.id);
        }
        else this.giveUp(ctx.id, shared, 'it ended');
      });
      if (!isCurrent()) {
        await heard.stop();
        return;
      }
      shared.heard = heard;
      this.deps.alignOutputFormat(ctx.id, shared.rooms[0]!);
      const session = audioManager.startExternalPlayback(shared.key, 'speaker', heard.playbackSource, metadataOf(ctx.state));
      if (!session) throw new Error('no session');
      for (const room of shared.rooms) outputRouter.dispatchOutputs(room, room.outputs, 'play', session);
      log.info('rooms hear what the speaker of another plays', { zoneId: ctx.id, source: ctx.state.sourceName, rooms: shared.rooms.map(({ id }) => id) });
    } catch (err) {
      if (isCurrent()) this.giveUp(ctx.id, shared, err instanceof Error ? err.message : String(err));
    }
  }

  /** Someone took the listener out in the app of the speaker. That is leaving the group; the others go on listening. */
  private takenOut(zoneId: number, shared: Shared): void {
    const listener = shared.heard?.listener;
    const rooms = listener === undefined ? shared.rooms.map(({ id }) => id) : [listener];
    this.deps.log.info('rooms taken out at the speaker they listened to', { zoneId, rooms });
    this.end(zoneId, shared);
    // A room of a fixed group stays in it. It is not brought back at once.
    this.refused.set(zoneId, { wanted: shared.wanted, until: Date.now() + RETRY_MS });
    for (const room of rooms) this.deps.leaveGroup(room);
  }

  private giveUp(zoneId: number, shared: Shared, reason: string): void {
    this.deps.log.warn('rooms cannot hear what the speaker of another plays', { zoneId, reason });
    const wentWell = shared.heard !== null && Date.now() - shared.since > RETRY_MS;
    if (!wentWell) this.refused.set(zoneId, { wanted: shared.wanted, until: Date.now() + RETRY_MS });
    this.end(zoneId, shared);
    // A hitch in the network: it is heard again if it still plays.
    if (wentWell) this.update(zoneId);
  }

  private end(zoneId: number, { key, rooms, heard }: Shared): void {
    this.shared.delete(zoneId);
    if (!heard) return;
    // Music of sonn's own can have taken its place by now.
    const session = this.deps.audioManager.getSession(key);
    if (isHeardAlong(session)) {
      for (const room of rooms) if (room.music.key === key) this.deps.outputRouter.dispatchOutputs(room, room.outputs, 'stop', session);
      this.deps.audioManager.stopPlayback(key);
    }
    void heard.stop().catch((err: unknown) => this.deps.log.debug('listening along not ended cleanly', { zoneId, message: String(err) }));
  }

  private show(ctx: ZoneContext, { key, rooms }: Shared, patch: Partial<ZoneState>): void {
    if (patch.time !== undefined) this.deps.audioManager.updateSessionTiming(key, ctx.state.time ?? 0, ctx.state.duration ?? 0);
    if (!['title', 'artist', 'album', 'coverurl', 'station'].some((field) => field in patch)) return;
    this.deps.audioManager.updateSessionMetadata(key, metadataOf(ctx.state));
    for (const room of rooms) this.deps.outputRouter.notifyOutputMetadata(room.id, room, patch);
  }
}

function metadataOf(state: ZoneState): PlaybackMetadata {
  const { title, artist, album, coverurl, station, duration } = state;
  return { title: title ?? '', artist: artist ?? '', album: album ?? '', coverurl, station, duration, isRadio: !duration };
}
