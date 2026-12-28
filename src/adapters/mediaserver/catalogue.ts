/**
 * The house's catalogue as a media server lists it: the same front the app has.
 *
 * A controller used to open on a list of services, and finding an album began with remembering
 * which of them had it. It opens on the music now: what the services put forward, then every kind
 * as one list across them. The services themselves stand behind it, under Sources.
 */
import type { CollectionIndex } from '@/adapters/content/collectionIndex';
import type { CollectionEntry } from '@/adapters/content/collectionStore';
import type { DiscoverIndex } from '@/adapters/content/discoverIndex';
import { COLLECTION_KINDS, isCollectionKind, type CollectionKind } from '@/domain/media/collection';
import type { ContentFolderItem } from '@/ports/ContentTypes';

/** The service segment of the catalogue's own object ids; no service is called this. */
export const CATALOGUE_KEY = 'catalogue';

const TITLES: Record<CollectionKind, string> = {
  album: 'Albums',
  artist: 'Artists',
  playlist: 'Playlists',
  track: 'Songs',
  radio: 'Stations',
};

const SHELF = 'discover/';

/** A folder of the catalogue. `icon` names its tile. */
export type CatalogueFolder = { folderId: string; title: string; icon: string; childCount?: number };

/** What stands in one: folders of its own, or things that belong to a service. */
export type CatalogueRow =
  | { folder: CatalogueFolder }
  | { service: string; item: ContentFolderItem };

export type CatalogueService = { key: string; exceedsLibrary: boolean };

function toItem(entry: CollectionEntry): ContentFolderItem {
  return {
    id: entry.id || entry.audiopath,
    name: entry.name,
    title: entry.name,
    type: entry.kind === 'track' || entry.kind === 'radio' ? 2 : 1,
    kind: entry.kind,
    audiopath: entry.audiopath,
    artist: entry.artist,
    album: entry.album,
    coverurl: entry.coverurl,
    duration: entry.duration,
  };
}

export class MediaServerCatalogue {
  public constructor(
    private readonly collection: CollectionIndex,
    private readonly discover: DiscoverIndex,
    /** The services this media server may show. */
    private readonly services: () => CatalogueService[],
  ) {}

  /** The front. A kind nothing is known of is left out, unless it is still being read. */
  public async front(): Promise<CatalogueFolder[]> {
    await this.collection.ensure();
    const services = this.services();
    const folders: CatalogueFolder[] = [];
    if (services.some((service) => service.exceedsLibrary)) {
      // Read behind this answer, so that it is there when it is opened.
      void this.discover.ensure().catch(() => undefined);
      folders.push(this.discoverFolder());
    }
    for (const kind of COLLECTION_KINDS) {
      const count = this.rowsOf(kind).length;
      if (count > 0 || (services.length > 0 && this.collection.building)) {
        folders.push(this.kindFolder(kind, count));
      }
    }
    if (services.length > 0) {
      folders.push(this.sourcesFolder(services.length));
    }
    return folders;
  }

  /** One folder of the catalogue by its id, or null when there is none of that name. */
  public async describe(folderId: string): Promise<CatalogueFolder | null> {
    if (folderId === 'sources') {
      return this.sourcesFolder(this.services().length);
    }
    if (folderId === 'discover') {
      return this.discoverFolder();
    }
    if (isCollectionKind(folderId)) {
      await this.collection.ensure();
      return this.kindFolder(folderId, this.rowsOf(folderId).length);
    }
    const shelf = await this.shelf(folderId);
    return shelf && { folderId, title: shelf.name, icon: 'discover', childCount: shelf.rows.length };
  }

  /** Everything in a folder, in order; null for one that is not listed here (Sources is the caller's). */
  public async rows(folderId: string): Promise<CatalogueRow[] | null> {
    if (isCollectionKind(folderId)) {
      await this.collection.ensure();
      return this.rowsOf(folderId);
    }
    if (folderId === 'discover') {
      await this.discover.ensure();
      return this.shelves().map((shelf) =>
        // A shelf that is one folder of one service is that folder, with all of it inside.
        shelf.folder ?? {
          folder: { folderId: `${SHELF}${shelf.id}`, title: shelf.name, icon: 'discover', childCount: shelf.rows.length },
        },
      );
    }
    const shelf = await this.shelf(folderId);
    return shelf && shelf.rows.map((row) => row.versions[0]!);
  }

  private rowsOf(kind: CollectionKind): CatalogueRow[] {
    const services = this.services().map((service) => service.key);
    // To the index no services means all of them; here it means there is nothing to show.
    if (services.length === 0) {
      return [];
    }
    return this.collection
      .rows(kind, { services })
      .map(({ versions }) => versions[0]!)
      // A song or a station without an address cannot be played, and is no folder either.
      .filter(({ entry }) => entry.audiopath || (kind !== 'track' && kind !== 'radio'))
      .map(({ service, entry }) => ({ service, item: toItem(entry) }));
  }

  private shelves(): ReturnType<DiscoverIndex['shelves']> {
    const services = this.services().map((service) => service.key);
    return services.length > 0 ? this.discover.shelves({ services }) : [];
  }

  private async shelf(folderId: string): Promise<ReturnType<DiscoverIndex['shelves']>[number] | null> {
    if (!folderId.startsWith(SHELF)) {
      return null;
    }
    await this.discover.ensure();
    return this.shelves().find((shelf) => shelf.id === folderId.slice(SHELF.length)) ?? null;
  }

  private kindFolder(kind: CollectionKind, childCount: number): CatalogueFolder {
    return { folderId: kind, title: TITLES[kind], icon: kind, childCount };
  }

  private discoverFolder(): CatalogueFolder {
    return { folderId: 'discover', title: 'Discover', icon: 'discover' };
  }

  private sourcesFolder(childCount: number): CatalogueFolder {
    return { folderId: 'sources', title: 'Sources', icon: 'sources', childCount };
  }
}
