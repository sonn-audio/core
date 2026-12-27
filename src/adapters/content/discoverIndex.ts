/**
 * Discover: what the services put forward, read as one page of shelves.
 *
 * The collection is what is the listener's own. This is the other half of a streaming service:
 * its new releases, the lists it made for this account, the records it thinks belong beside the
 * ones already played. Each service has a front for that, and a house with two services had two
 * fronts, each behind its own door. Here they are one page.
 *
 * Nothing is recommended by this server. A shelf is a shelf because a service said so, in one
 * of two ways:
 *
 * - its root sends **sections** — a feed, already cut into shelves with names of their own;
 * - its root lists **folders that are not its collection** — "New Releases", "Popular
 *   Playlists" — and what such a folder holds is sleeves.
 *
 * Two shelves that carry the same name in two services are one shelf, its sleeves taken in
 * turn. Nothing else is matched: a name a service wrote in the account's own language is not
 * guessed to mean what another service calls something else.
 *
 * Only a service whose catalogue is larger than the listener's library is asked. The local
 * library and a Subsonic server have nothing to put forward that is not already theirs, and
 * radio's lists *are* the collection.
 *
 * Read when asked and kept for half an hour: a front changes by the day, not by the visit. An
 * old front is served while it is read again; a service that will not answer keeps the front it
 * had.
 */
import { findCollectionRoots } from '@/adapters/content/collectionRoots';
import { collectionKindOf, foldName, mergeKey } from '@/domain/media/collection';
import { isContainerKind, resolveItemKind } from '@/domain/media/contentKind';
import type {
  BrowsableService,
  ContentFolder,
  ContentFolderItem,
  ContentFolderSection,
} from '@/ports/ContentTypes';
import { createLogger } from '@/shared/logging/logger';

/** How many sleeves stand on one shelf. */
export const DISCOVER_SHELF_SIZE = 12;

/** Fewer than this is not a shelf: a folder holding two things is a folder. */
const SHELF_MIN = 4;

/** A root is a handful of folders; this is all of them in one page. */
const ROOT_PAGE = 50;

/** How many of a root's folders are looked into. A root with more is not a front, it is a tree. */
const FOLDERS_MAX = 12;

/** A front older than this is read again the next time it is asked for. */
const FRONT_MAX_AGE_MS = 30 * 60 * 1000;

/** A service that would not answer is left alone this long before it is asked again. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

/** How long one listing may take before the service counts as not answering. */
const PAGE_TIMEOUT_MS = 15_000;

/**
 * A folder of what the listener added lately: the collection in another order, not something the
 * service puts forward. The collection answers that across every service (`sort=added`).
 */
const RECENTLY_ADDED = /^recently added$/i;

/** One shelf as one service has it. */
type FrontShelf = {
  /** Unique within its service. */
  id: string;
  name: string;
  /** The folder the shelf is the beginning of, when it is one; a section has none. */
  folder?: ContentFolderItem;
  items: ContentFolderItem[];
};

/** One service's front, as it was last read. */
type Front = {
  readAt: number;
  /** Whether the service cut its own front into shelves, as opposed to listing folders. */
  feed: boolean;
  shelves: FrontShelf[];
};

/** One sleeve on a shelf: the same record in every service that put it there, first one first. */
export type DiscoverRow = {
  versions: Array<{ service: string; item: ContentFolderItem }>;
};

export type DiscoverShelf = {
  /** Stable for as long as the shelf carries this name. */
  id: string;
  name: string;
  /** The services it is from, in the order their sleeves were taken. */
  services: string[];
  /** The folder holding all of it — only when the shelf is one folder of one service. */
  folder?: { service: string; item: ContentFolderItem };
  rows: DiscoverRow[];
};

export type DiscoverServiceStatus = {
  service: string;
  name: string;
  /** When its front was read, or null when it has not been read yet. */
  readAt: number | null;
  /** The last attempt to read it did not get an answer; what is served is the front before. */
  failed: boolean;
};

export type DiscoverIndexDeps = {
  /** The services as they are configured now; asked every time, since that changes at runtime. */
  services: () => BrowsableService[];
  now?: () => number;
  /** How long one listing may take; for tests. */
  pageTimeoutMs?: number;
};

function idOf(item: ContentFolderItem): string {
  return (item.id ?? '').trim() || (item.audiopath ?? '').trim();
}

/** What can stand on a shelf: a record, a list, an artist, a station. Not a folder, not a song. */
function sleeves(items: readonly ContentFolderItem[] | undefined): ContentFolderItem[] {
  const out: ContentFolderItem[] = [];
  for (const item of items ?? []) {
    const kind = collectionKindOf(resolveItemKind(item));
    const name = (item.name ?? '').trim() || (item.title ?? '').trim();
    if (kind && kind !== 'track' && name && idOf(item)) {
      out.push(item);
    }
    if (out.length === DISCOVER_SHELF_SIZE) {
      break;
    }
  }
  return out;
}

export class DiscoverIndex {
  private readonly log = createLogger('Content', 'Discover');
  private readonly fronts = new Map<string, Front>();
  /** When a service last refused to be read, by service key. */
  private readonly refusedAt = new Map<string, number>();
  /** The readings in progress, so two askers share one. */
  private readonly reading = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly pageTimeoutMs: number;

  public constructor(private readonly deps: DiscoverIndexDeps) {
    this.now = deps.now ?? Date.now;
    this.pageTimeoutMs = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS;
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** The services that have a catalogue to put anything forward from. */
  private catalogues(): BrowsableService[] {
    return this.deps.services().filter((service) => service.capabilities.catalogueExceedsLibrary);
  }

  /**
   * Makes sure every service has a front, and renews the old ones.
   *
   * Waits only for a service that has never been read: there is nothing to answer with until it
   * has. A front past its age is read again behind the answer it is still good enough for.
   */
  public async ensure(): Promise<void> {
    const waiting: Array<Promise<void>> = [];
    const configured = new Set<string>();
    for (const service of this.catalogues()) {
      configured.add(service.key);
      const front = this.fronts.get(service.key);
      const refused = this.refusedAt.get(service.key);
      if (refused !== undefined && this.now() - refused < RETRY_AFTER_MS) {
        continue;
      }
      if (front && this.now() - front.readAt < FRONT_MAX_AGE_MS) {
        continue;
      }
      const reading = this.read(service);
      if (!front) {
        waiting.push(reading);
      }
    }
    for (const key of [...this.fronts.keys()]) {
      if (!configured.has(key)) {
        this.fronts.delete(key);
        this.refusedAt.delete(key);
      }
    }
    await Promise.all(waiting);
  }

  /** Resolves when the readings in progress, if any, have finished. For tests and for shutdown. */
  public async settled(): Promise<void> {
    await Promise.all([...this.reading.values()]);
  }

  private read(service: BrowsableService): Promise<void> {
    let reading = this.reading.get(service.key);
    if (!reading) {
      reading = this.readFront(service)
        .then((front) => {
          this.fronts.set(service.key, front);
          this.refusedAt.delete(service.key);
        })
        .catch((error: unknown) => {
          // The front it had stays: a service that is down for an hour still had new releases.
          this.refusedAt.set(service.key, this.now());
          this.log.warn('front not read', {
            service: service.key,
            message: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.reading.delete(service.key);
        });
      this.reading.set(service.key, reading);
    }
    return reading;
  }

  /**
   * One service's front: the shelves its root sends, then the folders its root lists.
   *
   * Throws when the root does not answer, so the caller keeps the front it had. A folder that
   * does not answer is only that folder missing: the rest of the front is still a front.
   */
  private async readFront(service: BrowsableService): Promise<Front> {
    const root = await this.page(service, service.rootFolderId, ROOT_PAGE);
    if (!root) {
      throw new Error('the service did not list its root');
    }
    const shelves: FrontShelf[] = [];
    const cut = (sections: readonly ContentFolderSection[] | undefined, within: string): number => {
      let count = 0;
      for (const section of sections ?? []) {
        const name = (section.name ?? '').trim();
        if (name) {
          shelves.push({ id: `${within}/${section.id}`, name, items: sleeves(section.items) });
          count += 1;
        }
      }
      return count;
    };
    const feed = cut(root.sections, 'feed') > 0;

    const own = findCollectionRoots(root.items);
    const collected = new Set([own.albums, own.artists, own.playlists, own.songs]);
    const folders = root.items
      .filter((item) => isContainerKind(resolveItemKind(item)) && idOf(item) && !collected.has(idOf(item)))
      .filter((item) => !RECENTLY_ADDED.test(((item.name ?? '').trim() || (item.title ?? '').trim())))
      .slice(0, FOLDERS_MAX);
    for (const item of folders) {
      const id = idOf(item);
      const folder = await this.page(service, id, DISCOVER_SHELF_SIZE).catch((error: unknown) => {
        this.log.debug('folder not read', {
          service: service.key,
          folderId: id,
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (!folder) {
        continue;
      }
      // A folder that is itself a page of shelves gives its shelves, not a shelf.
      if (cut(folder.sections, id) > 0) {
        continue;
      }
      const name = (item.name ?? '').trim() || (item.title ?? '').trim();
      if (name) {
        shelves.push({ id, name, folder: item, items: sleeves(folder.items) });
      }
    }
    return {
      readAt: this.now(),
      feed,
      shelves: shelves.filter((shelf) => shelf.items.length >= SHELF_MIN),
    };
  }

  /** One listing, or a refusal when the service takes longer than a listing may. */
  private page(service: BrowsableService, folderId: string, limit: number): Promise<ContentFolder | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the service took too long to answer')), this.pageTimeoutMs);
    });
    return Promise.race([service.browse(folderId, 0, limit), late]).finally(() => clearTimeout(timer));
  }

  // ── Answering ─────────────────────────────────────────────────────────────

  /** One line per service that has a catalogue: whether its front was read, and when. */
  public status(): DiscoverServiceStatus[] {
    return this.catalogues().map((service) => ({
      service: service.key,
      name: service.title,
      readAt: this.fronts.get(service.key)?.readAt ?? null,
      failed: this.refusedAt.has(service.key),
    }));
  }

  /** When the oldest front in use was read; null when there is none. */
  public readAt(): number | null {
    const times = this.catalogues()
      .map((service) => this.fronts.get(service.key)?.readAt)
      .filter((time): time is number => time !== undefined);
    return times.length > 0 ? Math.min(...times) : null;
  }

  /**
   * The page: every service's shelves in one order.
   *
   * The services take turns, one shelf each, so the page is not one service's front with
   * another's appended. A service that cut its own front into shelves goes first in each turn:
   * that is the one that knows the listener, and a page should open on what was made for them
   * rather than on what is popular with everyone.
   *
   * `services` narrows it to those services *before* anything is merged, so a shelf narrowed to
   * one service is that service's folder and can be opened as such.
   *
   * A sleeve stands on the page once. A record a service lists under "New Releases" and again
   * under what it recommends is shown where it comes first, and a shelf left with fewer than
   * four by that is not shown.
   */
  public shelves(options: { services?: readonly string[] } = {}): DiscoverShelf[] {
    const wanted = options.services?.length ? new Set(options.services) : null;
    const asked = this.catalogues()
      .filter((service) => !wanted || wanted.has(service.key))
      .map((service) => ({ key: service.key, front: this.fronts.get(service.key) }))
      .filter((entry): entry is { key: string; front: Front } => entry.front !== undefined);
    const order = [...asked.filter((entry) => entry.front.feed), ...asked.filter((entry) => !entry.front.feed)];

    type Gathering = { id: string; name: string; parts: Array<{ service: string; shelf: FrontShelf }> };
    const gathered: Gathering[] = [];
    const byName = new Map<string, Gathering>();
    const turns = Math.max(0, ...order.map((entry) => entry.front.shelves.length));
    for (let turn = 0; turn < turns; turn += 1) {
      for (const { key, front } of order) {
        const shelf = front.shelves[turn];
        if (!shelf) {
          continue;
        }
        const name = foldName(shelf.name);
        const existing = name ? byName.get(name) : undefined;
        // Only across services: two shelves of one name within a service are two shelves to it.
        if (existing && !existing.parts.some((part) => part.service === key)) {
          existing.parts.push({ service: key, shelf });
          continue;
        }
        const gathering: Gathering = {
          id: existing || !name ? `${key}:${shelf.id}` : name,
          name: shelf.name,
          parts: [{ service: key, shelf }],
        };
        gathered.push(gathering);
        if (name && !existing) {
          byName.set(name, gathering);
        }
      }
    }

    const shown = new Set<string>();
    const out: DiscoverShelf[] = [];
    for (const gathering of gathered) {
      const rows: DiscoverRow[] = [];
      const byRecord = new Map<string, DiscoverRow>();
      const taken: string[] = [];
      const longest = Math.max(...gathering.parts.map((part) => part.shelf.items.length));
      for (let index = 0; index < longest && rows.length < DISCOVER_SHELF_SIZE; index += 1) {
        for (const { service, shelf } of gathering.parts) {
          const item = shelf.items[index];
          if (!item || rows.length >= DISCOVER_SHELF_SIZE) {
            continue;
          }
          const identity = `${service}|${idOf(item)}`;
          if (shown.has(identity)) {
            continue;
          }
          const kind = collectionKindOf(resolveItemKind(item));
          const record = kind
            ? mergeKey(kind, {
                name: (item.name ?? '').trim() || (item.title ?? '').trim(),
                artist: (item.artist ?? '').trim(),
                album: (item.album ?? '').trim(),
              })
            : null;
          const same = record ? byRecord.get(record) : undefined;
          // The same record new in two services is one sleeve that can be opened in either.
          if (same && !same.versions.some((version) => version.service === service)) {
            same.versions.push({ service, item });
            taken.push(identity);
            continue;
          }
          const row: DiscoverRow = { versions: [{ service, item }] };
          rows.push(row);
          taken.push(identity);
          if (record && !same) {
            byRecord.set(record, row);
          }
        }
      }
      if (rows.length < SHELF_MIN) {
        continue;
      }
      for (const identity of taken) {
        shown.add(identity);
      }
      const services = gathering.parts
        .map((part) => part.service)
        .filter((service) => rows.some((row) => row.versions.some((version) => version.service === service)));
      const only = gathering.parts.length === 1 ? gathering.parts[0]! : undefined;
      out.push({
        id: gathering.id,
        name: gathering.name,
        services,
        ...(only?.shelf.folder ? { folder: { service: only.service, item: only.shelf.folder } } : {}),
        rows,
      });
    }
    return out;
  }
}
