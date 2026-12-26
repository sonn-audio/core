import type {
  BrowsableService,
  ContentFolder,
  ContentFolderItem,
  ContentItemMetadata,
} from '@/ports/ContentTypes';
import type { QueueItem } from '@/ports/types/queueTypes';
import type { PlaybackSourceResolveArgs, StreamResolution } from '@/ports/types/StreamResolution';
import type { BridgeRegistry } from '@/domain/zones/bridgeIdentity';

export type BuildQueueOptions = {
  maxItems?: number;
};

export interface ContentPort {
  getDefaultSpotifyAccountId(): string | null;
  /** Bridge registry for service-native ⇄ Loxone audiopath translation. */
  getBridgeRegistry(): BridgeRegistry;
  resolveMetadata(audiopath: string): Promise<ContentItemMetadata | null>;
  resolvePlaybackSource(args: PlaybackSourceResolveArgs): Promise<StreamResolution>;
  /**
   * The url a station audiopath plays from right now, or null when its service gives none. Only
   * for a path that names the station by id: its url expires, so it is asked for at each start.
   */
  resolveStationStream(audiopath: string): Promise<string | null>;
  /** Re-read every content service's configuration (accounts, tokens, cookies). */
  configureProviders(): void;
  /** Which service owns this audiopath — `applemusic`, `ytmusic`, … — or null. */
  providerForAudiopath(audiopath: string | null | undefined): string | null;
  /**
   * The browsable top-level services, each bound so a caller can browse it directly.
   *
   * `providers` is a configured allowlist of provider *types*; empty or absent means no
   * restriction, so an accidentally-empty list cannot hide everything. Answered per call, since
   * a service appears the moment an account is configured and no restart follows.
   */
  listBrowsableServices(providers?: string[] | null): BrowsableService[];
  /**
   * A search of one service. `source` is a service's `searchSource` and what is asked of it,
   * `<searchSource>:artist#3,album#5`; the lists come back under `artists`, `albums`, `tracks`.
   */
  globalSearch(
    source: string,
    query: string,
  ): Promise<{ result: Record<string, ContentFolderItem[]>; user: string; providerId: string }>;
  getMediaFolder(folderId: string, offset: number, limit: number): Promise<ContentFolder | null>;
  /** Describe a container by id: a folder never names itself when browsed. */
  resolveFolder(service: string, user: string, folderId: string): Promise<ContentFolderItem | null>;
  getServiceTrack(
    service: string,
    user: string,
    trackId: string,
  ): Promise<ContentFolderItem | null>;
  getServiceFolder(
    service: string,
    user: string,
    folderId: string,
    offset: number,
    limit: number,
  ): Promise<ContentFolder | null>;
  buildQueueForUri(
    uri: string,
    zoneName: string,
    station?: string,
    rawAudiopath?: string,
    options?: BuildQueueOptions,
  ): Promise<QueueItem[]>;
}
