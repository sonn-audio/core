/**
 * The public API's view of the discover index.
 *
 * The index keeps what the services put forward; this says it in the API's words — the same
 * item shape `/browse`, `/search` and the collection answer with, so a sleeve from here opens
 * and plays like any other.
 */
import type { DiscoverIndex, DiscoverRow } from '@/adapters/content/discoverIndex';
import { toApiBrowseItem } from '@/adapters/http/api/browseProjection';
import type { ApiCollectionItem, ApiDiscover } from '@/domain/zones/apiTypes';

function toApiDiscoverItem(row: DiscoverRow): ApiCollectionItem {
  const versions = row.versions.map(({ service, item }) => toApiBrowseItem(item, service));
  const first = versions[0]!;
  return versions.length > 1
    ? { ...first, versions: versions.map((version) => ({ service: version.service, id: version.id })) }
    : first;
}

export class DiscoverService {
  public constructor(private readonly index: DiscoverIndex) {}

  /**
   * The page of shelves, narrowed to `services` when any are named.
   *
   * Waits for a service that has never been read, which is the first asker after a start;
   * everyone after that is answered from what was read.
   */
  public async describe(request: { services: string[] }): Promise<ApiDiscover> {
    await this.index.ensure();
    const readAt = this.index.readAt();
    return {
      updatedAt: readAt === null ? null : new Date(readAt).toISOString(),
      shelves: this.index.shelves({ services: request.services }).map((shelf) => ({
        id: shelf.id,
        name: shelf.name,
        services: shelf.services,
        ...(shelf.folder ? { folder: toApiBrowseItem(shelf.folder.item, shelf.folder.service).id } : {}),
        items: shelf.rows.map(toApiDiscoverItem),
      })),
      services: this.index.status().map((status) => ({
        service: status.service,
        name: status.name,
        updatedAt: status.readAt === null ? null : new Date(status.readAt).toISOString(),
        ...(status.failed ? { failed: true as const } : {}),
      })),
    };
  }
}
