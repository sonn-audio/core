import type { ComponentLogger } from '@/shared/logging/logger';
import type { ContentPort } from '@/ports/ContentPort';
import type { QueueItem } from '@/ports/types/queueTypes';
import type { ZoneAudioHelpers } from '@/application/zones/internal/zoneAudioHelpers';
import type { QueueAuthority, ZoneContext } from '@/application/zones/internal/zoneTypes';
import type { ZoneRepository } from '@/application/zones/ZoneRepository';
import { moreLikeThis } from '@/application/zones/queue/moreLikeThis';

/** How far into its last track a queue is before more is looked for: a track skipped past asks nothing. */
const LISTENED_SEC = 15;
/** How many tracks are added at a time. The last of them asks for the next lot. */
const ADDED = 10;
/** A row that opens onto other rows, as an artist's folder lists them beside its songs. */
const CONTAINER = /:(library-)?(album|artist|playlist)s?:/i;

export interface AutoplayControllerDeps {
  zoneRepo: ZoneRepository;
  contentPort: ContentPort;
  audioHelpers: ZoneAudioHelpers;
  log: ComponentLogger;
  isLocalQueueAuthority: (authority: QueueAuthority | undefined | null) => boolean;
  /** What playing `uri` would queue, cut to `maxItems`. */
  buildQueueForUri: (uri: string, zoneName: string, maxItems: number) => Promise<QueueItem[]>;
  notifyQueueUpdated: (zoneId: number, size: number) => void;
}

/**
 * Keeps a room playing when its queue runs out, for a room that is set to (`playback.autoplay`).
 *
 * A queue used to end with its last track and the room went quiet, whatever had been playing. With
 * the setting on, the last track of a queue brings its own company: a little way into it the tracks
 * that go with it (see `moreLikeThis`) are added behind it, as ordinary queue items. They are there
 * to be seen, moved and removed before they play, and gapless and crossfade find them the way they
 * find any next track. The last of those does the same, so the room plays on until somebody stops it.
 *
 * Only a queue of the zone's own, and only after a song: a station has no end to follow, and a
 * line-in, a phone streaming in or an announcement is not something to find company for. Repeat
 * has the floor when it is on, since a queue that repeats does not run out.
 *
 * Whatever goes wrong leaves what was: nothing added, and the queue ends where it ended before.
 */
export class AutoplayController {
  private readonly pending = new Map<number, Promise<boolean>>();
  /** The track last asked about, per zone: one that brought nothing is not asked again every second. */
  private readonly asked = new Map<number, string>();

  constructor(private readonly deps: AutoplayControllerDeps) {}

  /** Called as playback moves on. */
  public onPosition(zoneId: number, time: number): void {
    const ctx = this.deps.zoneRepo.get(zoneId);
    if (!ctx || time < LISTENED_SEC || !this.wanted(ctx)) {
      return;
    }
    void this.topUp(ctx);
  }

  /**
   * For the end of the last track: whether something now stands behind it.
   *
   * Waits for a search that is under way, and starts one for a track that ended before it was
   * `LISTENED_SEC` old.
   */
  public async atEnd(ctx: ZoneContext): Promise<boolean> {
    if (!this.wanted(ctx)) {
      return false;
    }
    return (await this.topUp(ctx)) || ctx.queueController.nextIndex() >= 0;
  }

  /** Forget what was asked for a zone: it is gone, or was reconfigured. */
  public clear(zoneId: number): void {
    this.asked.delete(zoneId);
  }

  private wanted(ctx: ZoneContext): boolean {
    if (ctx.config.playback?.autoplay !== true || ctx.alert) {
      return false;
    }
    if (ctx.inputMode && ctx.inputMode !== 'queue' && ctx.inputMode !== 'spotify') {
      return false;
    }
    if (!this.deps.isLocalQueueAuthority(ctx.queue.authority) || ctx.queueController.nextIndex() >= 0) {
      return false;
    }
    const last = ctx.queueController.current();
    return Boolean(last && !this.deps.audioHelpers.isRadioAudiopath(last.audiopath, last.audiotype));
  }

  private topUp(ctx: ZoneContext): Promise<boolean> {
    const running = this.pending.get(ctx.id);
    if (running) {
      return running;
    }
    const seed = ctx.queueController.current();
    if (!seed || this.asked.get(ctx.id) === seed.unique_id) {
      return Promise.resolve(false);
    }
    this.asked.set(ctx.id, seed.unique_id);
    const run = this.add(ctx, seed).finally(() => this.pending.delete(ctx.id));
    this.pending.set(ctx.id, run);
    return run;
  }

  private async add(ctx: ZoneContext, seed: QueueItem): Promise<boolean> {
    try {
      const more = await moreLikeThis(
        {
          content: this.deps.contentPort,
          artistTracks: async (artistId, limit) =>
            (await this.deps.buildQueueForUri(artistId, ctx.name, limit)).filter(
              (item) => !CONTAINER.test(item.audiopath),
            ),
        },
        seed,
        ctx.queue.items,
        ADDED,
      );
      // The services took their time, and the room may have gone on to something else meanwhile.
      const still =
        this.deps.zoneRepo.get(ctx.id) === ctx &&
        ctx.queueController.current()?.unique_id === seed.unique_id &&
        this.wanted(ctx);
      if (!more.length || !still) {
        this.deps.log.debug('autoplay added nothing', { zoneId: ctx.id, found: more.length, still });
        return false;
      }
      ctx.queueController.setItems(ctx.queue.items.concat(more), ctx.queueController.currentIndex());
      this.deps.notifyQueueUpdated(ctx.id, ctx.queue.items.length);
      this.deps.log.info('autoplay added to the queue', {
        zoneId: ctx.id,
        after: seed.title,
        added: more.length,
        total: ctx.queue.items.length,
      });
      return true;
    } catch (error) {
      this.deps.log.debug('autoplay failed', {
        zoneId: ctx.id,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
