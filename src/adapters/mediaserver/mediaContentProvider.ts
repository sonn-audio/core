import { createLogger } from '@/shared/logging/logger';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { ContentFolder, ContentFolderItem, ContentItemMetadata } from '@/ports/ContentTypes';
import { resolveItemKind, type ContentItemKind } from '@/domain/media/contentKind';
import { audioOutputSettings, mp3BitrateToBps } from '@/ports/types/audioFormat';
import type { ContentProvider, BrowseResult, DidlContainer, DidlItem } from '@sonn-audio/node-upnp';
import { ROOT_OBJECT_ID, parseSearchCriteria } from '@sonn-audio/node-upnp';
import {
  CATALOGUE_KEY,
  type CatalogueFolder,
  type MediaServerCatalogue,
} from '@/adapters/mediaserver/catalogue';
import {
  decodeObjectId,
  encodeContainerId,
  encodeItemId,
  type MediaServerService,
} from '@/adapters/mediaserver/objectId';

/**
 * A service the MediaServer surfaces, under Sources.
 *
 * `key` is the stable id used in the object id's service segment: `library`/`radio`
 * for the built-ins, or a streaming account's service-native name (`applemusic`,
 * or `applemusic:p0gngd` when that service has several). `browse(folderId, offset,
 * limit)` maps the service to a ContentManager call; `rootFolderId` is the native
 * id handed in for the service's own top level.
 *
 * The catalogue is built from config (see MediaServer.buildServiceDefs) rather than
 * a static list, because a service is per account: two Apple Music logins are two
 * entries here.
 */
export type ServiceDef = {
  key: string;
  service: MediaServerService;
  title: string;
  rootFolderId: string;
  /** Optional absolute icon URL shown as the service's root tile. */
  iconUrl?: string;
  /** `globalSearch` source for this service (`local`, `applemusic`, …), or null when it can't search. */
  searchSource: string | null;
  browse: (folderId: string, offset: number, limit: number) => Promise<ContentFolder | null>;
};

// protocolInfo for our MP3 stream. The DLNA.ORG_PN=MP3 profile name is
// load-bearing: strict sinks (B&O) validate the 4th field and refuse to adopt an
// item's DIDL as now-playing metadata when no recognized profile is present.
// OP=00 (no byte-range seek) stays consistent with our `Accept-Ranges: none`
// chunked stream. This must also match the ConnectionManager source protocolInfo.
export const AUDIO_DLNA_FEATURES =
  'DLNA.ORG_PN=MP3;DLNA.ORG_OP=00;DLNA.ORG_CI=0;' +
  'DLNA.ORG_FLAGS=8D500000000000000000000000000000';
export const AUDIO_PROTOCOL_INFO = `http-get:*:audio/mpeg:${AUDIO_DLNA_FEATURES}`;

/** How many described containers to remember for BrowseMetadata. */
const CONTAINER_META_MAX = 2000;

/**
 * UPnP class per neutral item kind. Everything used to be announced as a plain
 * storage folder, so controllers could not render albums as albums, group by artist,
 * or offer play-all on a playlist — the distinction existed in the provider data and
 * was thrown away here.
 */
const CONTAINER_CLASS: Record<ContentItemKind, string> = {
  album: 'object.container.album.musicAlbum',
  artist: 'object.container.person.musicArtist',
  playlist: 'object.container.playlistContainer',
  show: 'object.container.album.musicAlbum',
  // A browse section ('Albums', 'Genres & Moods') is not itself a genre container:
  // claiming musicGenre makes controllers file navigation roots under genres.
  category: 'object.container.storageFolder',
  folder: 'object.container.storageFolder',
  // Playable kinds never reach the container path; mapped for exhaustiveness.
  track: 'object.container.storageFolder',
  radio: 'object.container.storageFolder',
  episode: 'object.container.storageFolder',
};

// The engine transcodes MP3 at the configured output settings, so we advertise
// honest res descriptors. A strict renderer keys on size + audio attributes to
// accept the item as now-playing metadata.
const MP3_BITRATE_BPS = mp3BitrateToBps(audioOutputSettings.mp3Bitrate);
const MP3_SAMPLE_RATE = audioOutputSettings.sampleRate;
const MP3_CHANNELS = audioOutputSettings.channels;
// DLNA res@bitrate is BYTES/sec (not bits).
const MP3_BITRATE_BYTES = Math.round(MP3_BITRATE_BPS / 8);

/**
 * The MediaServer's content backend. Answers UPnP Browse over the existing content
 * layer by mapping ContentManager results onto the module's neutral DIDL shapes —
 * the module (`UpnpMediaServer`) owns all the SOAP/DIDL serialisation. Object ids
 * are opaque strings round-tripped through {@link ../objectId}: containers carry a
 * service key + folderId, items carry a base64url audiopath, so browse→play needs
 * no second lookup.
 */
export class MediaContentProvider implements ContentProvider {
  private readonly log = createLogger('MediaServer', 'CDS');

  constructor(
    private readonly contentManager: ContentManager,
    // The catalogue of top-level services, built from config by the MediaServer
    // (library + radio + one entry per configured streaming bridge). Called per
    // request so config changes take effect without a restart.
    private readonly serviceDefs: () => ServiceDef[],
    // Absolute origin (http://ip:port) the renderer can reach for res/cover URLs.
    private readonly baseUrl: () => string,
    /** The one list across the services that the root opens on. */
    private readonly catalogue: MediaServerCatalogue,
    /** Absolute URL of a tile by its name, or undefined when there is none. */
    private readonly iconUrl: (name: string) => string | undefined,
    /** What the server is called, for the root itself. */
    private readonly serverName: () => string,
  ) {}

  /**
   * Containers we have already described, keyed by their object id.
   *
   * A fast path, not the answer: controllers issue BrowseMetadata constantly, and
   * they always browse the parent first, so reusing what we knew when we listed the
   * container avoids a provider round-trip per call. On a miss — a deep link, or an
   * eviction — {@link browseMetadata} asks the content layer to describe the
   * container, and falls back to the service tile only when even that comes up
   * empty.
   */
  private readonly containerMeta = new Map<string, DidlContainer>();

  private rememberContainer(container: DidlContainer): DidlContainer {
    if (this.containerMeta.size >= CONTAINER_META_MAX) {
      const oldest = this.containerMeta.keys().next().value;
      if (oldest !== undefined) {
        this.containerMeta.delete(oldest);
      }
    }
    this.containerMeta.set(container.id, container);
    return container;
  }

  public async browse(objectId: string, startingIndex: number, requestedCount: number): Promise<BrowseResult> {
    const ref = decodeObjectId(objectId);
    if (!ref) {
      return { objects: [], total: 0 };
    }
    if (ref.kind === 'root') {
      const front = await this.catalogue.front();
      return page(front.map((folder) => this.catalogueContainer(folder, ROOT_OBJECT_ID)), startingIndex, requestedCount);
    }
    if (ref.kind === 'item') {
      return { objects: [], total: 0 };
    }
    if (ref.service === CATALOGUE_KEY) {
      return this.browseCatalogue(ref.folderId, startingIndex, requestedCount);
    }
    return this.browseContainer(ref.service, ref.folderId, startingIndex, requestedCount);
  }

  private async browseCatalogue(folderId: string, startingIndex: number, requestedCount: number): Promise<BrowseResult> {
    if (folderId === 'sources') {
      return page(this.serviceDefs().map((def) => this.serviceContainer(def)), startingIndex, requestedCount);
    }
    const parentId = encodeContainerId(CATALOGUE_KEY, folderId);
    // Paged before it is described: a house can have thousands of songs, and is asked for thirty.
    const { objects, total } = page((await this.catalogue.rows(folderId)) ?? [], startingIndex, requestedCount);
    return {
      objects: objects.map((row) =>
        'folder' in row ? this.catalogueContainer(row.folder, parentId) : this.renderItem(row.item, row.service, parentId),
      ),
      total,
    };
  }

  public async browseMetadata(objectId: string): Promise<DidlContainer | DidlItem | null> {
    const ref = decodeObjectId(objectId);
    if (!ref) {
      return null;
    }
    if (ref.kind === 'root') {
      return {
        id: ROOT_OBJECT_ID,
        parentId: '-1',
        title: this.serverName(),
        upnpClass: 'object.container.storageFolder',
        childCount: (await this.catalogue.front()).length,
      };
    }
    if (ref.kind === 'container' && ref.service === CATALOGUE_KEY) {
      const folder = await this.catalogue.describe(ref.folderId);
      const parentId = ref.folderId.includes('/') ? encodeContainerId(CATALOGUE_KEY, 'discover') : ROOT_OBJECT_ID;
      return folder && this.catalogueContainer(folder, parentId);
    }
    if (ref.kind === 'container') {
      const known = this.containerMeta.get(objectId);
      if (known) {
        return known;
      }
      // Not listed this session — a deep link, or evicted. Ask the content layer to
      // describe the container; browsing it would only answer 'Album'.
      const def = this.findService(ref.service);
      const described = await this.describeContainer(ref.service, ref.folderId);
      if (described) {
        const kind = resolveItemKind(described);
        return {
          id: objectId,
          parentId: encodeContainerId(ref.service, def?.rootFolderId ?? 'root'),
          title: described.name || def?.title || ref.service,
          upnpClass: CONTAINER_CLASS[kind] ?? CONTAINER_CLASS.folder,
          artist: described.artist || undefined,
          albumArtUri: coverFor(described, this.baseUrl()) ?? undefined,
        };
      }
      return {
        id: objectId,
        parentId: ROOT_OBJECT_ID,
        title: def?.title ?? ref.service,
        upnpClass: 'object.container.storageFolder',
      };
    }
    // Item metadata: reconstruct the full track DIDL from the harvested-metadata
    // cache (populated during the preceding browse), so a controller's pre-play
    // BrowseMetadata gets title/artist/album/cover to show as now-playing.
    let meta: ContentItemMetadata | null = null;
    try {
      meta = await this.contentManager.resolveMetadata(ref.audiopath);
    } catch (error) {
      this.log.debug('metadata resolve failed for BrowseMetadata', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const item: ContentFolderItem = {
      id: objectId,
      name: meta?.title || 'Track',
      title: meta?.title || 'Track',
      type: 2,
      audiopath: ref.audiopath,
      artist: meta?.artist,
      album: meta?.album,
      coverurl: meta?.coverurl,
      duration: meta?.duration,
    };
    return this.trackItem(item, '-1');
  }

  /**
   * UPnP Search over the content layer. Extracts the free-text term from the
   * SearchCriteria, then runs the app's `globalSearch` against each searchable
   * service — all of them when searching the root (`ContainerID=0`), or just the
   * one when a specific service container is given — and maps the hits onto DIDL.
   *
   * Tracks become playable items (same `/dlna/track/<id>` res as browse); albums/
   * artists/playlists become browsable containers that route back into the service.
   */
  public async search(
    containerId: string,
    searchCriteria: string,
    startingIndex: number,
    requestedCount: number,
  ): Promise<BrowseResult> {
    const parsed = parseSearchCriteria(searchCriteria);
    // No usable free-text term (empty criteria, or the `*` wildcard): we do NOT
    // dump the whole catalogue as a "search" — return nothing.
    if (parsed.terms.length === 0) {
      return { objects: [], total: 0 };
    }
    const query = parsed.terms.join(' ');

    // Which services to search: a specific service container restricts to that
    // service; the root (or anything else) searches every searchable service.
    const searchable = this.serviceDefs().filter((def) => def.searchSource);
    const ref = decodeObjectId(containerId);
    const targets =
      ref?.kind === 'container' && ref.service !== CATALOGUE_KEY
        ? searchable.filter((def) => def.key === ref.service)
        : searchable;
    if (targets.length === 0) {
      return { objects: [], total: 0 };
    }

    const limit = requestedCount > 0 ? requestedCount : 200;
    const offset = startingIndex > 0 ? startingIndex : 0;
    const perService = Math.max(1, Math.min(limit, 50));

    const settled = await Promise.allSettled(
      targets.map((def) => this.searchService(def, query, perService)),
    );

    const objects: Array<DidlContainer | DidlItem> = [];
    settled.forEach((outcome, i) => {
      const def = targets[i]!;
      if (outcome.status !== 'fulfilled') {
        this.log.debug('search failed for service', {
          service: def.key,
          message:
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
        return;
      }
      const parentId = encodeContainerId(def.key, def.rootFolderId);
      for (const [category, items] of Object.entries(outcome.value)) {
        for (const item of items) {
          const obj = this.searchHitToObject(item, def.key, parentId, category, parsed.classFilter);
          if (obj) {
            objects.push(obj);
          }
        }
      }
    });

    const total = objects.length;
    return { objects: objects.slice(offset, offset + limit), total };
  }

  private async searchService(
    def: ServiceDef,
    query: string,
    perCategory: number,
  ): Promise<Record<string, ContentFolderItem[]>> {
    // The source syntax carries per-category limits (same as the Subsonic adapter).
    const filters = [`track#${perCategory}`, `album#${perCategory}`, `artist#${perCategory}`].join(',');
    const { result } = await this.contentManager.globalSearch(`${def.searchSource}:${filters}`, query);
    // Some services put a `_totals` record of counts next to their lists.
    return Object.fromEntries(Object.entries(result ?? {}).filter(([, items]) => Array.isArray(items)));
  }

  private searchHitToObject(
    item: ContentFolderItem,
    serviceKey: string,
    parentId: string,
    category: string,
    classFilter: 'item' | 'container' | null,
  ): DidlContainer | DidlItem | null {
    const isTrack = category === 'track' || isTrackItem(item);
    if (isTrack) {
      if (classFilter === 'container') {
        return null;
      }
      return this.trackItem(item, parentId);
    }
    if (classFilter === 'item') {
      return null;
    }
    // A search category ('album'/'artist') is a reliable hint for providers that
    // don't tag their hits.
    const hint = category === 'album' || category === 'artist' ? category : undefined;
    return this.folderContainer(item, serviceKey, parentId, hint);
  }

  /** What this container is, for a BrowseMetadata that arrives without a listing. */
  private async describeContainer(
    serviceKey: string,
    folderId: string,
  ): Promise<ContentFolderItem | null> {
    const def = this.findService(serviceKey);
    try {
      return await this.contentManager.resolveFolder(
        def?.service ?? serviceKey,
        serviceKey,
        folderId,
      );
    } catch (error) {
      this.log.debug('container describe failed', {
        serviceKey,
        folderId,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private findService(key: string): ServiceDef | undefined {
    return this.serviceDefs().find((def) => def.key === key);
  }

  private async browseContainer(
    serviceKey: string,
    folderId: string,
    startingIndex: number,
    requestedCount: number,
  ): Promise<BrowseResult> {
    const def = this.findService(serviceKey);
    if (!def) {
      return { objects: [], total: 0 };
    }
    // RequestedCount 0 means "all" in UPnP; cap to a sane page for heavy providers.
    const limit = requestedCount > 0 ? requestedCount : 200;
    const offset = startingIndex > 0 ? startingIndex : 0;

    let folder: ContentFolder | null = null;
    try {
      folder = await def.browse(folderId, offset, limit);
    } catch (error) {
      this.log.warn('browse failed', {
        service: serviceKey,
        folderId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (!folder) {
      return { objects: [], total: 0 };
    }

    // Child containers inherit this service's key so a follow-up Browse routes to
    // the same provider/bridge.
    const parentId = encodeContainerId(serviceKey, folderId);
    const objects: Array<DidlContainer | DidlItem> = [];
    for (const item of folder.items ?? []) {
      objects.push(this.renderItem(item, serviceKey, parentId));
    }
    const total =
      typeof folder.totalitems === 'number' && folder.totalitems > 0
        ? folder.totalitems
        : offset + objects.length;
    return { objects, total };
  }

  private renderItem(
    item: ContentFolderItem,
    serviceKey: string,
    parentId: string,
  ): DidlContainer | DidlItem {
    if (isTrackItem(item)) {
      return this.trackItem(item, parentId);
    }
    return this.folderContainer(item, serviceKey, parentId);
  }

  /** A folder of the catalogue itself. */
  private catalogueContainer(folder: CatalogueFolder, parentId: string): DidlContainer {
    return {
      id: encodeContainerId(CATALOGUE_KEY, folder.folderId),
      parentId,
      title: folder.title,
      upnpClass: 'object.container.storageFolder',
      childCount: folder.childCount,
      albumArtUri: this.iconUrl(folder.icon),
    };
  }

  /** A service's tile, under Sources. */
  private serviceContainer(def: ServiceDef): DidlContainer {
    return this.rememberContainer({
      id: encodeContainerId(def.key, def.rootFolderId),
      parentId: encodeContainerId(CATALOGUE_KEY, 'sources'),
      title: def.title,
      upnpClass: 'object.container.storageFolder',
      albumArtUri: def.iconUrl,
    });
  }

  /** A browsable folder/playlist/album belonging to `serviceKey`. */
  private folderContainer(
    item: ContentFolderItem,
    serviceKey: string,
    parentId: string,
    /** Used when the caller knows the kind and the item carries no hint (search). */
    kindHint?: ContentItemKind,
  ): DidlContainer {
    // The child container id must be the value the content layer accepts back as a
    // folderId on the next Browse: the listing item's `id` (e.g. `library-local`),
    // NOT its audiopath — the audiopath is a play target, not a browse key.
    const folderId = item.id || item.audiopath || 'root';
    const kind = item.kind ?? (item.tag ? resolveItemKind(item) : (kindHint ?? resolveItemKind(item)));
    const artist = item.artist?.trim() || undefined;
    return this.rememberContainer({
      id: encodeContainerId(serviceKey, folderId),
      parentId,
      title: item.name || item.title || 'Folder',
      upnpClass: CONTAINER_CLASS[kind] ?? CONTAINER_CLASS.folder,
      childCount: typeof item.items === 'number' ? item.items : undefined,
      albumArtUri: coverFor(item, this.baseUrl()) ?? undefined,
      // Only meaningful where the container has a performer; a genre folder does not.
      artist: kind === 'album' || kind === 'artist' ? artist : undefined,
    });
  }

  /** A playable track item; res URL points back at our stateless track endpoint. */
  private trackItem(item: ContentFolderItem, parentId: string): DidlItem {
    const audiopath = item.audiopath ?? '';
    const objectId = encodeItemId(audiopath);
    const base = this.baseUrl();
    const resUrl = `${base}/dlna/track/${encodeURIComponent(objectId)}.mp3`;
    const cover = coverFor(item, base);
    const duration = formatDuration(item.duration);
    const size = estimateSize(item.duration);
    return {
      id: objectId,
      parentId,
      title: item.name || item.title || 'Track',
      artist: item.artist || undefined,
      album: item.album || undefined,
      albumArtUri: cover ?? undefined,
      upnpClass: 'object.item.audioItem.musicTrack',
      resources: [
        {
          url: resUrl,
          protocolInfo: AUDIO_PROTOCOL_INFO,
          duration: duration ?? undefined,
          size: size ?? undefined,
          bitrate: MP3_BITRATE_BYTES,
          sampleFrequency: MP3_SAMPLE_RATE,
          nrAudioChannels: MP3_CHANNELS,
        },
      ],
    };
  }
}

/** One page of a list; a count of 0 asks for all of it, which is answered with a sane page. */
function page<T>(all: readonly T[], startingIndex: number, requestedCount: number): { objects: T[]; total: number } {
  const start = Math.max(0, startingIndex);
  return { objects: all.slice(start, start + (requestedCount > 0 ? requestedCount : 200)), total: all.length };
}

export function isTrackItem(item: ContentFolderItem): boolean {
  // Playable here means both: something this server can stream, and something a
  // control point should render as a track rather than browse into. An album
  // carries an audiopath too — "play the whole thing" — so the kind has to agree.
  //
  // A radio station is its own kind but is playable in exactly this sense: there is
  // nothing inside it to browse. Kept in step with `isContainerKind`, which excludes
  // the same set.
  const kind = resolveItemKind(item);
  return (kind === 'track' || kind === 'radio' || kind === 'episode') && !!item.audiopath;
}

function coverFor(item: ContentFolderItem, baseUrl: string): string | null {
  const raw = item.coverurl || item.thumbnail;
  if (!raw) {
    return null;
  }
  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }
  if (raw.startsWith('/')) {
    return `${baseUrl}${raw}`;
  }
  return null;
}

function formatDuration(seconds?: number): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  // DLNA res@duration wants H:MM:SS.mmm with an un-padded hour.
  return `${h}:${pad(m)}:${pad(s)}.000`;
}

/** Estimated byte size for a live transcode (bitrate × duration). */
function estimateSize(durationSeconds?: number): number | null {
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  return Math.round(MP3_BITRATE_BYTES * durationSeconds);
}
