import type { WebProduct } from '@sonn-audio/node-beolink';
import type { ApiQueue } from '@/domain/zones/apiTypes';
import { createLogger } from '@/shared/logging/logger';
import { resolveAbsoluteUrl } from '@/shared/streamUrl';

/** How much of the queue a product gets, from what plays on. The app shows no more than this ahead. */
const LENGTH = 100;
/** With this many behind it, the queue moves up to what plays. */
const BEHIND = 50;
/** Changes that follow each other quickly go in at once. */
const SHOW_AFTER_MS = 500;
/** Between two pieces of music a room can stop for a moment. */
const HIDE_AFTER_MS = 2000;

/** Below the address of this server. */
export const BEOLINK_QUEUE_PATH = '/beolink/queue/';

/** The queues of the rooms. */
export type BeolinkRoomQueues = {
  /** Null when the room plays something else than its queue. */
  read(zoneId: number, start: number, limit: number): ApiQueue | null;
  /** Has the room play an item. False when it is no longer in the queue. */
  play(zoneId: number, id: string): boolean;
};

/**
 * The queue of a room, put into the product that plays it. The B&O app shows the queue of the product itself,
 * which knows nothing of ours.
 *
 * Every item has an address here. A product where one is chosen asks for it: that is how we hear of the choice.
 */
export class BeolinkQueue {
  private readonly log = createLogger('Output', 'BeoLink');
  private wanted = false;
  private timer: NodeJS.Timeout | null = null;
  private work: Promise<void> = Promise.resolve();
  /** What the product has, by our id. */
  private ids: ReadonlyMap<string, string> = new Map();
  private shown = '';
  private start = 0;
  private first: string | null = null;

  constructor(
    private readonly zoneId: number,
    private readonly product: Pick<WebProduct, 'setQueue' | 'clearQueue'>,
    private readonly queues: () => BeolinkRoomQueues | null,
    private readonly baseUrl: () => string,
    private readonly afterMs = { show: SHOW_AFTER_MS, hide: HIDE_AFTER_MS },
  ) {}

  /** Whether the product has something of ours. */
  public get isShown(): boolean {
    return this.ids.size > 0;
  }

  /** What an item of ours is called in the queue of the product. */
  public nameOf(id: string | undefined): string | undefined {
    return id === undefined ? undefined : this.ids.get(id);
  }

  /** What a product goes on to when it cannot play an item. */
  public followerOf(id: string): string | undefined {
    const ids = [...this.ids.keys()];
    const at = ids.indexOf(id);
    return at < 0 ? undefined : ids[(at + 1) % ids.length];
  }

  /** The product plays the room, or something of the queue has changed. */
  public show(): void {
    if (this.wanted && this.timer) return;
    this.wanted = true;
    this.after(this.afterMs.show);
  }

  public hide(): void {
    if (!this.wanted) return;
    this.wanted = false;
    this.after(this.afterMs.hide);
  }

  /** Takes it out now. */
  public async clear(): Promise<void> {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.next();
  }

  private after(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.next();
    }, ms);
  }

  private next(): Promise<void> {
    this.work = this.work.then(() => this.update()).catch((err: unknown) => {
      this.log.warn('queue not shown on the BeoLink product', { zoneId: this.zoneId, message: err instanceof Error ? err.message : String(err) });
    });
    return this.work;
  }

  private async update(): Promise<void> {
    const items = this.wanted ? this.read() : [];
    const shown = items.length ? JSON.stringify(items) : '';
    if (shown === this.shown) return;
    // Also when it fails: the same is not tried again.
    this.shown = shown;
    if (!items.length) {
      const names = [...this.ids.values()];
      this.ids = new Map();
      if (names.length) await this.product.clearQueue(names);
      return;
    }
    const names = await this.product.setQueue(items.map(({ id, title, artist, image, duration }) => ({
      url: `${this.baseUrl()}${BEOLINK_QUEUE_PATH}${this.zoneId}/${encodeURIComponent(id)}.mp3`,
      title,
      artist,
      ...(image ? { image } : {}),
      duration,
    })));
    this.ids = new Map(items.map(({ id }, at) => [id, names[at]!]));
  }

  /** From where it began before, for as long as that is not too far back: a list that stays as it is needs no writing. */
  private read(): Array<{ id: string; title: string; artist: string; image: string | null; duration: number }> {
    const queues = this.queues();
    const now = queues?.read(this.zoneId, 0, 1)?.currentIndex ?? null;
    if (!queues || now === null) return [];
    const from = (start: number) => queues.read(this.zoneId, start, LENGTH)?.items ?? [];
    let items = now >= this.start && now - this.start <= BEHIND ? from(this.start) : [];
    if (!items.length || items[0]!.id !== this.first) {
      this.start = now;
      items = from(now);
      this.first = items[0]?.id ?? null;
    }
    return items.map(({ id, title, artist, coverUrl, duration }) => ({ id, title, artist, image: resolveAbsoluteUrl(this.baseUrl(), coverUrl), duration }));
  }
}
