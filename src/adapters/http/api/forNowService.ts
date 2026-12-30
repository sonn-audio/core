/**
 * `GET /api/v1/for-now`: what the house would want to hear now, as things that can be played.
 *
 * What to put forward and why is `planForNow`; here each is found again. A record is kept by its name,
 * because it may have been a cd or an LP: it is looked up in the collection first, then in the
 * services, and one that is nowhere is left out.
 */
import type { CollectionService } from '@/adapters/http/api/collectionService';
import type { DiscoverService } from '@/adapters/http/api/discoverService';
import { albumKey, leadOf, leftAt, planForNow, type Suggestion, type Work } from '@/application/listening/forNow';
import type { ListeningLog } from '@/application/listening/listeningLog';
import { encodeContainerRef, resolveUriFromRef } from '@/domain/media/browseRef';
import type { ApiBrowseItem, ApiBrowseResult, ApiForNow, ApiForNowItem, ApiSearchResult } from '@/domain/zones/apiTypes';

const MOST = 8;
const NEW_WITHIN_MS = 30 * 86_400_000;
/** What was looked up stands this long, found or not. */
const KEPT_MS = 12 * 3_600_000;
const KEPT_MOST = 500;
/** Asking a service is what takes time; what is not found by then waits for the next asking. */
const SEARCHES = 6;

export type ForNowDeps = {
  listeningLog: ListeningLog;
  collection: Pick<CollectionService, 'list'>;
  discover: Pick<DiscoverService, 'describe'>;
  browse: {
    browse: (id: string, start: number, limit: number) => Promise<ApiBrowseResult | null>;
    describeItem: (id: string) => Promise<ApiBrowseItem | null>;
    search: (request: { query: string; kinds: string[]; services: string[]; limit: number }) => Promise<ApiSearchResult>;
  };
  /** What plays in the rooms now, as `albumKey`: that needs no suggesting. */
  playing: () => ReadonlySet<string>;
  now?: () => number;
};

export class ForNowService {
  private readonly found = new Map<string, { item: ApiBrowseItem | null; at: number }>();
  private searches = 0;
  private readonly now: () => number;

  public constructor(private readonly deps: ForNowDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  public async describe(): Promise<ApiForNow> {
    const plan = planForNow(this.deps.listeningLog.heardHours(), this.now());
    if (plan.known.size === 0) return { items: [] };
    this.searches = 0;
    const albums = (await this.deps.collection.list({ kind: 'album', services: [], sort: 'added', start: 0, limit: 100_000 })).items;
    const mine = new Map(albums.map((album) => [albumKey(album.name, album.artist ?? ''), album]));
    const taken = new Set(this.deps.playing());
    const resolve = async (list: Suggestion[], most: number, as: (one: Suggestion, item: ApiBrowseItem) => Promise<ApiForNowItem | null>): Promise<ApiForNowItem[]> => {
      const items: ApiForNowItem[] = [];
      for (const one of list) {
        if (items.length >= most) break;
        if (taken.has(one.work.key)) continue;
        const item = await this.find(one.work, mine).catch(() => null);
        const made = item && (await as(one, item).catch(() => null));
        if (made) {
          taken.add(one.work.key);
          items.push(made);
        }
      }
      return items;
    };
    const plain = async (one: Suggestion, item: ApiBrowseItem): Promise<ApiForNowItem> => ({ ...said(item, one.work), reason: one.reason });

    const unfinished = await resolve(plan.unfinished.slice(0, 4), 2, (one, item) => this.goOn(one, item));
    const moment = await resolve(plan.moment, 4, plain);
    const forgotten = await resolve(plan.forgotten, 4, plain);
    const fresh: ApiForNowItem[] = [];
    const more: ApiForNowItem[] = [];
    const offer = (item: ApiBrowseItem, to: ApiForNowItem[], kind: 'new' | 'artist'): void => {
      const artist = plan.favourites.get(leadOf(item.artist ?? ''));
      const key = albumKey(item.name, item.artist ?? '');
      if (!artist || !item.playable || taken.has(key) || plan.known.has(key)) return;
      taken.add(key);
      to.push({ ...said(item), reason: { kind, artist } });
    };
    for (const album of albums) {
      if (album.addedAt && this.now() - Date.parse(album.addedAt) < NEW_WITHIN_MS) offer(album, fresh, 'new');
    }
    if (plan.favourites.size > 0) {
      const { shelves } = await this.deps.discover.describe({ services: [] }).catch(() => ({ shelves: [] }));
      for (const item of shelves.flatMap((shelf) => shelf.items)) {
        if (item.kind === 'album') offer(item, more, 'artist');
      }
    }
    /* Some of each first, so no one reason fills the row; then the rest of them, in the same order. */
    const kinds: [ApiForNowItem[], number][] = [[unfinished, 2], [moment, 3], [fresh, 2], [forgotten, 2], [more, 1]];
    return {
      items: [...kinds.flatMap(([list, first]) => list.slice(0, first)), ...kinds.flatMap(([list, first]) => list.slice(first))].slice(0, MOST),
    };
  }

  /** The record from where it was left, or null when it was not left halfway. */
  private async goOn(one: Suggestion, album: ApiBrowseItem): Promise<ApiForNowItem | null> {
    const songs = ((await this.deps.browse.browse(album.id, 0, 200))?.items ?? []).filter((item) => item.kind === 'track');
    const next = leftAt(songs.map((song) => song.name), this.deps.listeningLog.lastHeardOf(one.work.title));
    const song = next === null ? undefined : songs[next];
    if (!song) return null;
    return {
      ...said(album, one.work),
      uri: `${resolveUriFromRef(song.id)}/parentpath/${resolveUriFromRef(album.id)}/${next}`,
      reason: one.reason,
    };
  }

  private async find(work: Work, mine: ReadonlyMap<string, ApiBrowseItem>): Promise<ApiBrowseItem | null> {
    const own = mine.get(work.key);
    if (own) return own;
    const held = this.found.get(work.key);
    if (held && this.now() - held.at < KEPT_MS) return held.item;
    const item = await this.lookUp(work);
    if (item === undefined) return null;
    if (this.found.size >= KEPT_MOST) this.found.clear();
    this.found.set(work.key, { item, at: this.now() });
    return item;
  }

  /** Undefined when it was not asked, and so is not known to be nowhere. */
  private async lookUp(work: Work): Promise<ApiBrowseItem | null | undefined> {
    if (work.kind === 'radio') {
      const stations = (await this.deps.collection.list({ kind: 'radio', services: [], sort: 'name', start: 0, limit: 1000 })).items;
      const station = stations.find((one) => one.name.toLowerCase() === work.title.toLowerCase());
      return station ?? { id: work.uri, name: work.title, kind: 'radio', browsable: false, playable: true, service: 'radio', ...(work.coverUrl ? { coverUrl: work.coverUrl } : {}) };
    }
    if (work.kind === 'playlist') {
      const id = encodeContainerRef({ kind: 'playlist', service: work.uri.split(':')[0]!, folderId: work.uri });
      const described = await this.deps.browse.describeItem(id).catch(() => null);
      return described ? { ...described, name: work.title || described.name } : { id: work.uri, name: work.title, kind: 'playlist', browsable: true, playable: true, service: '', ...(work.coverUrl ? { coverUrl: work.coverUrl } : {}) };
    }
    if (this.searches >= SEARCHES) return undefined;
    this.searches += 1;
    const answer = await this.deps.browse.search({ query: `${work.title} ${work.artist}`, kinds: ['album'], services: [], limit: 5 });
    return answer.items.album?.find((album) => album.playable && albumKey(album.name, album.artist ?? '') === work.key) ?? null;
  }
}

function said(item: ApiBrowseItem, work?: Work): Omit<ApiForNowItem, 'reason'> {
  const cover = item.coverUrl || work?.coverUrl;
  return {
    uri: item.id,
    title: item.name || work?.title || '',
    artist: item.artist ?? work?.artist ?? '',
    kind: item.kind,
    service: item.service,
    coverUrl: cover || null,
  };
}
