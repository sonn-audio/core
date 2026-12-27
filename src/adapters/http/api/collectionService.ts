/**
 * The public API's view of the collection index.
 *
 * The index keeps what the services said; this says it in the API's words — the same item shape
 * `/browse` and `/search` answer with, so a row from here opens and plays like any other.
 */
import { addedOf, type CollectionIndex, type CollectionRow, type CollectionSort } from '@/adapters/content/collectionIndex';
import type { CollectionEntry } from '@/adapters/content/collectionStore';
import { toApiBrowseItem } from '@/adapters/http/api/browseProjection';
import { COLLECTION_KINDS, type CollectionKind } from '@/domain/media/collection';
import type {
  ApiBrowseItem,
  ApiCollection,
  ApiCollectionItem,
  ApiCollectionPage,
  ApiCollectionState,
} from '@/domain/zones/apiTypes';

function toIso(time: number | null): string | null {
  return time === null ? null : new Date(time).toISOString();
}

function toApiItem(service: string, entry: CollectionEntry): ApiBrowseItem {
  return toApiBrowseItem(
    {
      id: entry.id,
      name: entry.name,
      audiopath: entry.audiopath,
      coverurl: entry.coverurl,
      animatedCoverUrl: entry.animatedCoverUrl,
      artist: entry.artist,
      album: entry.album,
      duration: entry.duration,
      kind: entry.kind,
    },
    service,
  );
}

function toApiCollectionItem(row: CollectionRow): ApiCollectionItem {
  const versions = row.versions.map(({ service, entry }) => toApiItem(service, entry));
  const first = versions[0]!;
  const added = addedOf(row);
  return {
    ...first,
    ...(versions.length > 1 ? { versions: versions.map((version) => ({ service: version.service, id: version.id })) } : {}),
    ...(added !== null ? { addedAt: new Date(added).toISOString() } : {}),
  };
}

export class CollectionService {
  public constructor(private readonly index: CollectionIndex) {}

  private state(): ApiCollectionState {
    return this.index.building ? 'building' : 'ready';
  }

  /** What `collection.changed` carries. */
  public snapshot(): { state: ApiCollectionState; updatedAt: string | null } {
    return { state: this.state(), updatedAt: toIso(this.index.readAt()) };
  }

  public async describe(): Promise<ApiCollection> {
    await this.index.ensure();
    const totals = this.index.totals();
    return {
      ...this.snapshot(),
      kinds: COLLECTION_KINDS.map((kind) => ({ kind, total: totals[kind] })),
      services: this.index.status().map((status) => ({
        service: status.service,
        name: status.name,
        updatedAt: toIso(status.readAt),
        kinds: status.counts,
        ...(status.failed ? { failed: true as const } : {}),
        ...(status.truncated ? { truncated: true as const } : {}),
      })),
    };
  }

  public async list(request: {
    kind: CollectionKind;
    services: string[];
    sort: CollectionSort;
    start: number;
    limit: number;
  }): Promise<ApiCollectionPage> {
    await this.index.ensure();
    const view = { services: request.services, sort: request.sort };
    const rows = this.index.rows(request.kind, view);
    return {
      kind: request.kind,
      items: rows.slice(request.start, request.start + request.limit).map(toApiCollectionItem),
      start: request.start,
      total: rows.length,
      letters: this.index.letters(request.kind, view),
      state: this.state(),
    };
  }

  /**
   * The row a service lists under this folder id, in the words it has in the list.
   *
   * So a record opened from the collection is the record that was pressed: the same name, the
   * same sleeve, the same artist — and a playlist keeps the picture the service made for it.
   */
  public async find(service: string, folderId: string): Promise<ApiBrowseItem | null> {
    const entry = await this.index.find(service, folderId);
    return entry ? toApiItem(service, entry) : null;
  }

  public async refresh(): Promise<void> {
    await this.index.refresh();
  }

  /** A list of the house was made, changed or thrown away: its shelf says so without waiting. */
  public listsChanged(): void {
    void this.index.rereadLists('library');
  }
}
