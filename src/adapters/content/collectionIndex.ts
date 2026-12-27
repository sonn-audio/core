/**
 * The collection index: every service's "yours", read through and kept as one list.
 *
 * A merged, sorted list cannot be asked of the services a page at a time. Each pages its own
 * list in its own order — one alphabetical, one by when it was saved — so the first sixty
 * albums of the house are not in anybody's first page. They have to be read through first, and
 * that is what this does: per service, from start to end, into a shelf that is then served
 * from memory and from disk.
 *
 * Three properties follow from what it costs:
 *
 * - **Nobody asking, nothing read.** A server that only ever serves a Miniserver must not walk
 *   a streaming account every hour. The reading starts when the collection is first asked for.
 * - **Old is better than empty.** A shelf past its age is served while it is read again, and a
 *   service that will not answer keeps the shelf it had.
 * - **One at a time, with a breath between pages.** Several services share an upstream rate
 *   limit, and seven thousand songs is a hundred and fifty requests to one of them.
 */
import { findCollectionRoots } from '@/adapters/content/collectionRoots';
import type {
  CollectionEntry,
  CollectionShelf,
  CollectionStore,
} from '@/adapters/content/collectionStore';
import {
  COLLECTION_KINDS,
  collectionKindOf,
  compareSortKeys,
  letterRuns,
  mergeKey,
  sortKey,
  type CollectionKind,
  type CollectionLetter,
} from '@/domain/media/collection';
import { isContainerKind, resolveItemKind } from '@/domain/media/contentKind';
import type { BrowsableService, ContentFolder, ContentFolderItem } from '@/ports/ContentTypes';
import { createLogger } from '@/shared/logging/logger';

/** The largest page every provider accepts; a larger one comes back empty from some. */
const PAGE_SIZE = 50;

/** How much of one folder is kept. Past it the shelf says it is the start of a longer one. */
const FOLDER_CAP = 25_000;

/** A shelf older than this is read again the next time the collection is asked for. */
const SHELF_MAX_AGE_MS = 60 * 60 * 1000;

/** A service that would not answer is left alone this long before it is asked again. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

/** The breath between two pages of one folder. */
const PAGE_PAUSE_MS = 100;

/**
 * How long one page may take before the service counts as not answering.
 *
 * A provider call that never settles would otherwise hold the whole round open for ever: the
 * index would say `building` until the next restart and no service would be read again.
 */
const PAGE_TIMEOUT_MS = 30_000;

/**
 * The order of a list: by its name, by its artist, or newest first — by when it was added, where
 * the services say, with what they say nothing about after it in order of name.
 */
export type CollectionSort = 'name' | 'artist' | 'added';

/** One row of the merged list: the same thing in every service that has it, first choice first. */
export type CollectionRow = {
  kind: CollectionKind;
  versions: Array<{ service: string; entry: CollectionEntry }>;
};

/** A merged list in order, with its divider cards. */
type CollectionView = { rows: CollectionRow[]; letters: CollectionLetter[] };

export type CollectionServiceStatus = {
  service: string;
  name: string;
  /** When its shelf was read, or null when it has not been read yet. */
  readAt: number | null;
  /** The last attempt to read it did not get an answer; what is served is the shelf before. */
  failed: boolean;
  truncated: boolean;
  counts: Record<CollectionKind, number>;
};

export type CollectionIndexDeps = {
  /** The services as they are configured now; asked every time, since that changes at runtime. */
  services: () => BrowsableService[];
  store: CollectionStore;
  /** Called whenever what the index would answer has changed. */
  onChange?: () => void;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
  /** How long one page may take; for tests. */
  pageTimeoutMs?: number;
};

type ReadFolder = { items: ContentFolderItem[]; truncated: boolean };

function emptyCounts(): Record<CollectionKind, number> {
  return { album: 0, artist: 0, playlist: 0, track: 0, radio: 0 };
}

function toEntry(item: ContentFolderItem, kind: CollectionKind): CollectionEntry | null {
  const name = (item.name ?? '').trim() || (item.title ?? '').trim();
  const id = (item.id ?? '').trim();
  const audiopath = (item.audiopath ?? '').trim();
  if (!name || (!id && !audiopath)) {
    return null;
  }
  const duration = Number(item.duration);
  const animated = (item.animatedCoverUrl ?? '').trim();
  return {
    kind,
    id,
    audiopath,
    name,
    // An album row does not always name its artist itself; where it is filed says so too.
    artist: (item.artist ?? '').trim() || (item.place?.albumArtist ?? '').trim(),
    album: (item.album ?? '').trim(),
    coverurl: (item.coverurl ?? '').trim() || (item.thumbnail ?? '').trim(),
    ...(animated ? { animatedCoverUrl: animated } : {}),
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    ...(typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? { addedAt: item.addedAt } : {}),
  };
}

/**
 * When a row came into the house: the first time any of its copies was added.
 *
 * The earliest, not the latest — an album saved in one service years ago and in another today
 * is not new. Null when no service says.
 */
export function addedOf(row: CollectionRow): number | null {
  let first: number | null = null;
  for (const { entry } of row.versions) {
    if (typeof entry.addedAt === 'number' && (first === null || entry.addedAt < first)) {
      first = entry.addedAt;
    }
  }
  return first;
}

export class CollectionIndex {
  private readonly log = createLogger('Content', 'Collection');
  private readonly shelves = new Map<string, CollectionShelf>();
  /**
   * What has been read so far of a service that has no shelf yet.
   *
   * A first reading of a large account takes minutes, most of them on its songs. Its albums are
   * in after seconds, and a listener looking at an empty page for the rest of that time would
   * be waiting for something that is already here. Never stored, and gone once the shelf is.
   */
  private readonly partial = new Map<string, CollectionEntry[]>();
  /** When a service last refused to be read, by service key. */
  private readonly refusedAt = new Map<string, number>();
  private readonly views = new Map<string, CollectionView>();
  /** A shelf's rows by id, kept for as long as that reading of the shelf is. */
  private readonly ids = new WeakMap<readonly CollectionEntry[], Map<string, CollectionEntry>>();
  private loading: Promise<void> | null = null;
  private round: Promise<void> | null = null;
  private listsRead: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;
  private readonly pageTimeoutMs: number;

  public constructor(private readonly deps: CollectionIndexDeps) {
    this.now = deps.now ?? Date.now;
    this.pause = deps.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pageTimeoutMs = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS;
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** True while services are being read through. */
  public get building(): boolean {
    return this.round !== null;
  }

  /**
   * Brings the stored shelves in and starts reading whatever is missing or old.
   *
   * Resolves once the stored shelves are in memory — not once the reading is done, which can
   * take a minute. A caller answers with what there is and says it is still building.
   */
  public async ensure(): Promise<void> {
    await this.load();
    this.start(false);
  }

  /** Reads every service again, whatever its age. Resolves when the reading has started. */
  public async refresh(): Promise<void> {
    await this.load();
    this.start(true);
  }

  /** Resolves when the round in progress, if any, has finished. For tests and for shutdown. */
  public async settled(): Promise<void> {
    await this.round;
    await this.listsRead;
  }

  /**
   * Reads the playlists of one provider again, and nothing else of it.
   *
   * For the lists that are made here: one that was made, named or thrown away a moment ago is on
   * its shelf at once, without the whole service being read through for it. One reading at a
   * time, and never across a round, so the two do not write one shelf over each other.
   */
  public rereadLists(provider: string): Promise<void> {
    this.listsRead = this.listsRead
      .then(() => this.readLists(provider))
      .catch((error: unknown) => {
        this.log.warn('lists not read again', {
          provider,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return this.listsRead;
  }

  private async readLists(provider: string): Promise<void> {
    await this.load();
    for (const service of this.deps.services().filter((candidate) => candidate.provider === provider)) {
      for (;;) {
        await this.round;
        const lists: CollectionEntry[] = [];
        const seen = new Set<string>();
        for (const probe of await service.collectionFolders()) {
          const root = findCollectionRoots((await this.readFolder(service, probe)).items).playlists;
          for (const item of root ? (await this.readFolder(service, root)).items : []) {
            const entry =
              collectionKindOf(resolveItemKind(item)) === 'playlist' ? toEntry(item, 'playlist') : null;
            const identity = entry && (entry.id || entry.audiopath);
            if (entry && identity && !seen.has(identity)) {
              seen.add(identity);
              lists.push(entry);
            }
          }
        }
        // The shelf as it is now, not as it was before the reading. One that was never read is
        // left to its first round, which will find the lists itself.
        const shelf = this.shelves.get(service.key);
        if (shelf) {
          const next = {
            ...shelf,
            entries: [...shelf.entries.filter((entry) => entry.kind !== 'playlist'), ...lists],
          };
          this.shelves.set(service.key, next);
          this.changed();
          await this.deps.store.save(next).catch(() => undefined);
        }
        // A round that began meanwhile may have read the lists before they changed, and writes
        // its shelf when it ends: read once more after it.
        if (!this.round) {
          break;
        }
      }
    }
  }

  private load(): Promise<void> {
    this.loading ??= this.deps.store
      .load()
      .then((shelves) => {
        for (const shelf of shelves) {
          this.shelves.set(shelf.service, shelf);
        }
      })
      .catch((error: unknown) => {
        this.log.warn('stored collection unreadable', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return this.loading;
  }

  private due(service: BrowsableService, force: boolean): boolean {
    const refused = this.refusedAt.get(service.key);
    if (!force && refused !== undefined && this.now() - refused < RETRY_AFTER_MS) {
      return false;
    }
    const shelf = this.shelves.get(service.key);
    return force || !shelf || shelf.outdated === true || this.now() - shelf.readAt >= SHELF_MAX_AGE_MS;
  }

  private start(force: boolean): void {
    if (this.round) {
      return;
    }
    const due = this.deps.services().filter((service) => this.due(service, force));
    if (due.length === 0) {
      return;
    }
    this.round = this.readAll(due).finally(() => {
      this.round = null;
      this.changed();
    });
    // Building is itself something a listener wants to hear about.
    this.deps.onChange?.();
  }

  private async readAll(services: BrowsableService[]): Promise<void> {
    for (const service of services) {
      try {
        const first = !this.shelves.has(service.key);
        const shelf = await this.readService(service, (entries) => {
          if (first) {
            this.partial.set(service.key, entries);
            this.changed();
          }
        });
        this.shelves.set(service.key, shelf);
        this.partial.delete(service.key);
        this.refusedAt.delete(service.key);
        this.changed();
        await this.deps.store.save(shelf).catch((error: unknown) => {
          this.log.warn('shelf not stored', {
            service: service.key,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      } catch (error) {
        // The shelf it had stays: a service that is down for an hour has not lost its albums.
        // Half a first reading does not: it would stand there as if it were the collection.
        this.partial.delete(service.key);
        this.refusedAt.set(service.key, this.now());
        this.log.warn('service not read', {
          service: service.key,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await this.forgetRemoved();
  }

  /** Shelves of services that are no longer configured go, in memory and on disk. */
  private async forgetRemoved(): Promise<void> {
    const configured = new Set(this.deps.services().map((service) => service.key));
    for (const key of [...this.shelves.keys()]) {
      if (!configured.has(key)) {
        this.shelves.delete(key);
        await this.deps.store.remove(key).catch(() => undefined);
      }
    }
  }

  private changed(): void {
    this.views.clear();
    this.deps.onChange?.();
  }

  /**
   * One service, from its collection folders down.
   *
   * Throws when the service does not answer at all, so the caller keeps the shelf it had: an
   * empty answer from a service that is down is not an empty collection.
   */
  private async readService(
    service: BrowsableService,
    /** Called after each folder with everything read so far. */
    onFolder: (entries: CollectionEntry[]) => void,
  ): Promise<CollectionShelf> {
    const entries: CollectionEntry[] = [];
    const seen = new Set<string>();
    let truncated = false;
    const keep = (items: ContentFolderItem[]): void => {
      for (const item of items) {
        // Filed by what the row itself is, not by the folder it was found in: a service's
        // "Likes" is songs in one and playlists in another.
        const kind = collectionKindOf(resolveItemKind(item));
        const entry = kind && toEntry(item, kind);
        if (!entry) {
          continue;
        }
        const identity = `${entry.kind}|${entry.id || entry.audiopath}`;
        if (!seen.has(identity)) {
          seen.add(identity);
          entries.push(entry);
        }
      }
    };

    let answered = false;
    for (const probe of await service.collectionFolders()) {
      const top = await this.readFolder(service, probe);
      answered ||= top.items.length > 0;
      const roots: string[] = [];
      if (service.provider === 'radio') {
        // The radio root is a handful of station lists, and each of them is a collection of
        // stations; a station standing in the root itself is one as well.
        keep(top.items);
        for (const item of top.items) {
          if (isContainerKind(resolveItemKind(item)) && (item.id || item.audiopath)) {
            roots.push((item.id || item.audiopath)!);
          }
        }
      } else {
        const found = findCollectionRoots(top.items);
        for (const root of [found.albums, found.artists, found.playlists, found.songs]) {
          if (root) {
            roots.push(root);
          }
        }
      }
      for (const root of roots) {
        const folder = await this.readFolder(service, root);
        truncated ||= folder.truncated;
        keep(folder.items);
        onFolder([...entries]);
      }
    }
    if (!answered) {
      throw new Error('the service listed nothing at its root');
    }
    return { service: service.key, readAt: this.now(), truncated, entries };
  }

  /** A whole folder, page by page. A refusal is thrown, not swallowed — see {@link readService}. */
  private async readFolder(service: BrowsableService, folderId: string): Promise<ReadFolder> {
    const items: ContentFolderItem[] = [];
    let firstOfLastPage: string | undefined;
    while (items.length < FOLDER_CAP) {
      const asked = Math.min(PAGE_SIZE, FOLDER_CAP - items.length);
      const folder = await this.page(service, folderId, items.length, asked);
      const page = folder?.items ?? [];
      const first = page[0] && (page[0].id || page[0].audiopath);
      // A provider that ignores the offset answers its first page for ever.
      if (page.length === 0 || (items.length > 0 && first !== undefined && first === firstOfLastPage)) {
        return { items, truncated: false };
      }
      firstOfLastPage = first;
      items.push(...page);
      const total = folder && folder.totalKnown !== false ? folder.totalitems : 0;
      // With a real total the list ends where the total says; without one, at a short page.
      if (total > 0 ? items.length >= total : page.length < asked) {
        return { items, truncated: false };
      }
      await this.pause(PAGE_PAUSE_MS);
    }
    this.log.warn('folder longer than is kept', { service: service.key, folderId, kept: items.length });
    return { items, truncated: true };
  }

  /** One page, or a refusal when the service takes longer than a page may. */
  private page(
    service: BrowsableService,
    folderId: string,
    offset: number,
    limit: number,
  ): Promise<ContentFolder | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the service took too long to answer')), this.pageTimeoutMs);
    });
    return Promise.race([service.browse(folderId, offset, limit), late]).finally(() => clearTimeout(timer));
  }

  // ── Answering ─────────────────────────────────────────────────────────────

  /** What is known of a service: its shelf, or what a first reading has brought in so far. */
  private entriesOf(service: string): readonly CollectionEntry[] {
    return this.shelves.get(service)?.entries ?? this.partial.get(service) ?? [];
  }


  /**
   * The row a service lists under this id, if it lists one.
   *
   * Answered from what is in memory or on disk; it never starts a reading. A caller that only
   * wants to know what a record is called should not set every service to work for it.
   */
  public async find(service: string, id: string): Promise<CollectionEntry | null> {
    await this.load();
    const entries = this.entriesOf(service);
    let byId = this.ids.get(entries);
    if (!byId) {
      byId = new Map();
      for (const entry of entries) {
        // The first one wins, as it does in the list.
        if (entry.id && !byId.has(entry.id)) {
          byId.set(entry.id, entry);
        }
      }
      this.ids.set(entries, byId);
    }
    return byId.get(id) ?? null;
  }

  /** One line per configured service: what was read of it, and when. */
  public status(): CollectionServiceStatus[] {
    return this.deps.services().map((service) => {
      const shelf = this.shelves.get(service.key);
      const counts = emptyCounts();
      for (const entry of this.entriesOf(service.key)) {
        counts[entry.kind] += 1;
      }
      return {
        service: service.key,
        name: service.title,
        readAt: shelf?.readAt ?? null,
        failed: this.refusedAt.has(service.key),
        truncated: shelf?.truncated ?? false,
        counts,
      };
    });
  }

  /** When the oldest shelf in use was read; null while any service is still unread. */
  public readAt(): number | null {
    const times = this.deps.services().map((service) => this.shelves.get(service.key)?.readAt ?? null);
    return times.length > 0 && times.every((time): time is number => time !== null)
      ? Math.min(...times)
      : null;
  }

  /** How many rows each kind has once the services are read as one. */
  public totals(): Record<CollectionKind, number> {
    const totals = emptyCounts();
    for (const kind of COLLECTION_KINDS) {
      totals[kind] = this.rows(kind).length;
    }
    return totals;
  }

  /**
   * The merged list of one kind, in order.
   *
   * `services` narrows it to those services *before* merging, so a row's first version is one
   * of them and a count is a count of what they hold. The order of the configured services
   * decides which version of a record comes first: the library, then each service as listed.
   */
  public rows(
    kind: CollectionKind,
    options: { services?: readonly string[]; sort?: CollectionSort } = {},
  ): CollectionRow[] {
    return this.view(kind, options).rows;
  }

  /**
   * The divider cards of that same list: each letter, where it starts and how many rows stand
   * behind it. Of the whole list, so a reader holding one page of it knows where W is.
   */
  public letters(
    kind: CollectionKind,
    options: { services?: readonly string[]; sort?: CollectionSort } = {},
  ): CollectionLetter[] {
    return this.view(kind, options).letters;
  }

  private view(
    kind: CollectionKind,
    options: { services?: readonly string[]; sort?: CollectionSort },
  ): CollectionView {
    const sort: CollectionSort =
      options.sort === 'added' ? 'added' : options.sort === 'artist' && (kind === 'album' || kind === 'track') ? 'artist' : 'name';
    const wanted = options.services?.length ? new Set(options.services) : null;
    const order = this.deps.services().map((service) => service.key).filter((key) => !wanted || wanted.has(key));
    const cacheKey = `${kind}|${sort}|${order.join(',')}`;
    const cached = this.views.get(cacheKey);
    if (cached) {
      return cached;
    }

    const rows: CollectionRow[] = [];
    const byKey = new Map<string, CollectionRow>();
    for (const service of order) {
      for (const entry of this.entriesOf(service)) {
        if (entry.kind !== kind) {
          continue;
        }
        const key = mergeKey(kind, entry);
        const existing = key ? byKey.get(key) : undefined;
        // Only across services. Two rows of one name within a service are two things to that
        // service — two pressings, a single and its album — and it listed them as two.
        if (existing && !existing.versions.some((version) => version.service === service)) {
          existing.versions.push({ service, entry });
          continue;
        }
        const row: CollectionRow = { kind, versions: [{ service, entry }] };
        rows.push(row);
        if (key && !existing) {
          byKey.set(key, row);
        }
      }
    }

    const keyed = rows.map((row) => {
      const first = row.versions[0]!.entry;
      const name = sortKey(first.name);
      const artist = sortKey(first.artist);
      return { row, primary: sort === 'artist' ? artist : name, secondary: sort === 'artist' ? name : artist };
    });
    if (sort === 'added') {
      const added = new Map(keyed.map((entry) => [entry, addedOf(entry.row)]));
      keyed.sort((a, b) => {
        const at = added.get(a) ?? null;
        const bt = added.get(b) ?? null;
        if (at !== null && bt !== null && at !== bt) {
          return bt - at;
        }
        if ((at === null) !== (bt === null)) {
          return at === null ? 1 : -1;
        }
        if (!a.primary !== !b.primary) {
          return a.primary ? -1 : 1;
        }
        return compareSortKeys(a.primary, b.primary) || compareSortKeys(a.secondary, b.secondary);
      });
      // A list in order of time has no alphabet to divide it by.
      const view: CollectionView = { rows: keyed.map((entry) => entry.row), letters: [] };
      this.views.set(cacheKey, view);
      return view;
    }
    keyed.sort((a, b) => {
      // A row with nothing to sort on goes last rather than first: an album without an artist
      // at the head of "by artist" reads as a broken list.
      if (!a.primary !== !b.primary) {
        return a.primary ? -1 : 1;
      }
      return compareSortKeys(a.primary, b.primary) || compareSortKeys(a.secondary, b.secondary);
    });
    const view: CollectionView = {
      rows: keyed.map((entry) => entry.row),
      letters: letterRuns(keyed.map((entry) => entry.primary)),
    };
    this.views.set(cacheKey, view);
    return view;
  }
}
