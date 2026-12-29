import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { BrowsableService } from '@/ports/ContentTypes';
import type { ContentPort } from '@/ports/ContentPort';
import type { EnginePort } from '@/ports/EnginePort';
import { buildBaseUrl } from '@/shared/streamUrl';
import { resolveCoverHost } from '@/shared/utils/net';
import { SsdpAdvertiser, UpnpMediaServer, MEDIA_SERVER_PATHS } from '@sonn-audio/node-upnp';
import {
  MediaContentProvider,
  type ServiceDef,
} from '@/adapters/mediaserver/mediaContentProvider';
import { MediaServerCatalogue } from '@/adapters/mediaserver/catalogue';
import { upnpIdentity } from '@/adapters/mediaserver/upnpIdentity';
import type { CollectionIndex } from '@/adapters/content/collectionIndex';
import type { DiscoverIndex } from '@/adapters/content/discoverIndex';
import type { MediaServerService } from '@/adapters/mediaserver/objectId';
import type { OutsideTracks } from '@/application/playback/outsideTracks';
import { audiopathOfTrack, TrackStreamHandler } from '@/adapters/mediaserver/trackStreamHandler';
import type { OutsideListeners } from '@/application/playback/outsideListeners';

/** Base path under the shared HTTP server that this MediaServer serves. */
const DLNA_BASE = '/dlna';

// The source protocolInfo advertised in ConnectionManager GetProtocolInfo: the
// explicit PN-tagged MP3 profile we actually serve (matching the <res>
// protocolInfo and the track's contentFeatures header) so a strict sink
// recognises the profile, plus the audio/mpeg wildcard as a fallback.
const SOURCE_PROTOCOL_INFO = [
  'http-get:*:audio/mpeg:DLNA.ORG_PN=MP3;DLNA.ORG_OP=00;DLNA.ORG_CI=0;' +
    'DLNA.ORG_FLAGS=8D500000000000000000000000000000',
  'http-get:*:audio/mpeg:*',
].join(',');

/**
 * DLNA/UPnP MediaServer adapter — a thin wrapper over the module's
 * {@link UpnpMediaServer}, which owns the whole UPnP server protocol (device.xml,
 * SCPD, ContentDirectory/ConnectionManager SOAP, GENA). This adapter owns the app
 * concerns: the enabled gate, the config-derived identity (friendlyName/udn/
 * baseUrl), the catalogue it opens on and the services behind it, and the zone-less track stream handler that serves the actual MP3
 * bytes at `/dlna/track/<id>.mp3` (the module never serves audio).
 *
 * It plugs into the main gateway via matches()/handle() on `/dlna/*`.
 */
export class MediaServer {
  private readonly log = createLogger('MediaServer');
  private readonly server: UpnpMediaServer;
  private readonly track: TrackStreamHandler;
  private started = false;

  constructor(
    private readonly config: ConfigPort,
    contentManager: ContentManager,
    private readonly content: ContentPort,
    engine: EnginePort,
    private readonly httpPort: number,
    // Shared SSDP advertiser (one UDP socket on :1900 for all our UPnP devices).
    private readonly ssdp: SsdpAdvertiser,
    collection: CollectionIndex,
    discover: DiscoverIndex,
    listeners?: OutsideListeners,
    tracks?: OutsideTracks,
  ) {
    const provider = new MediaContentProvider(
      contentManager,
      () => this.buildServiceDefs(),
      () => this.baseUrl(),
      new MediaServerCatalogue(collection, discover, () =>
        this.browsable().map((service) => ({
          key: service.key,
          exceedsLibrary: service.capabilities.catalogueExceedsLibrary,
        })),
      ),
      (name) => this.iconUrl(name),
      () => this.friendlyName(),
    );
    this.server = new UpnpMediaServer({
      udn: this.udn(),
      friendlyName: () => this.friendlyName(),
      identity: upnpIdentity('Sonn', 'Sonn audio server'),
      baseUrl: () => `${this.baseUrl()}${DLNA_BASE}`,
      provider,
      sourceProtocolInfo: SOURCE_PROTOCOL_INFO,
      // The text properties globalSearch matches against; advertised in
      // GetSearchCapabilities so control points offer a search box.
      searchCapabilities: 'dc:title,upnp:artist,upnp:album',
      logger: this.log,
    });
    this.track = new TrackStreamHandler(engine, content, listeners, tracks);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  public isEnabled(): boolean {
    return this.config.getConfig().content.mediaServer?.enabled === true;
  }

  public async start(): Promise<void> {
    if (this.started || !this.isEnabled()) {
      return;
    }
    this.started = true;
    // Register the MediaServer as a device on the shared SSDP advertiser (the
    // advertiser itself is started/stopped by the composition root).
    this.ssdp.addDevice({
      udn: this.server.udn,
      ...this.server.deviceTypeAndServices(),
      location: () => `${this.baseUrl()}${DLNA_BASE}/${MEDIA_SERVER_PATHS.device}`,
    });
    this.log.info('media server advertised', {
      friendlyName: this.friendlyName(),
      location: `${this.baseUrl()}${DLNA_BASE}/${MEDIA_SERVER_PATHS.device}`,
    });
  }

  public async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.ssdp.removeDevice(this.server.udn);
  }

  // ── HTTP dispatch ───────────────────────────────────────────────────────────

  public matches(pathname: string): boolean {
    return pathname.startsWith(`${DLNA_BASE}/`);
  }

  public async handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    // The whole surface is gated on the enabled flag to avoid exposing content unexpectedly.
    if (!this.isEnabled()) {
      this.notFound(res);
      return;
    }
    // Track streaming stays app-side (the module doesn't serve audio bytes).
    if (this.track.matches(pathname)) {
      await this.track.handle(req, res, pathname);
      return;
    }
    // Everything else is UPnP protocol: strip the /dlna/ prefix and delegate the
    // sub-path (device.xml, cds/control, …) to the module's server.
    const sub = pathname.slice(`${DLNA_BASE}/`.length);
    await this.server.handle(req, res, sub);
  }

  // ── Config-derived values ────────────────────────────────────────────────────

  /**
   * The services that stand under Sources: the shared browsable-services list (library + radio +
   * one entry per enabled streaming bridge), each with the tile controllers show.
   */
  private buildServiceDefs(): ServiceDef[] {
    return this.browsable().map((service) => ({
      key: service.key,
      service: service.provider as MediaServerService,
      title: service.title,
      rootFolderId: service.rootFolderId,
      iconUrl: this.iconUrl(service.provider),
      searchSource: service.searchSource,
      browse: service.browse,
    }));
  }

  private browsable(): BrowsableService[] {
    return this.content.listBrowsableServices(this.config.getConfig().content.mediaServer?.providers);
  }

  /**
   * The tile of a service or of a folder of the catalogue.
   *
   * With a version in the address: some controllers (B&O) keep a tile by its address, and go on
   * showing the old picture when only the file behind it changed.
   */
  private iconUrl(name: string): string | undefined {
    return TILES.has(name) ? `${this.baseUrl()}/dlna-icons/${name}.png?v=${ICON_VERSION}` : undefined;
  }

  private friendlyName(): string {
    const cfg = this.config.getConfig();
    return (
      cfg.content.mediaServer?.friendlyName?.trim() ||
      cfg.system.audioserver.name?.trim() ||
      'Sonn Audio'
    );
  }

  private udn(): string {
    // Derive a stable UDN from the audioserver uuid so controllers keep one entry
    // across restarts. Fall back to a fixed namespace if uuid is unset.
    const uuid = this.config.getConfig().system.audioserver.uuid?.trim();
    const base = uuid && uuid.length >= 8 ? uuid : 'sonn-audio-mediaserver-0000';
    return `uuid:${base}`;
  }

  /** What a track of ours is, by the address a controller was given for it. Null for anything else. */
  public audiopathOf(url: string): string | null {
    const tracks = `${this.baseUrl()}/dlna/track/`;
    return url.startsWith(tracks) ? audiopathOfTrack(url.slice(tracks.length)) : null;
  }

  private baseUrl(): string {
    const host = resolveCoverHost(this.config.getConfig().system.audioserver.ip);
    return buildBaseUrl({ host, port: this.httpPort });
  }

  private notFound(res: ServerResponse): void {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not-found');
  }
}

// The tiles under public/dlna-icons, flat RGB PNGs: the app's own marks, white on
// black. Raise ICON_VERSION when they change.
const ICON_VERSION = '3';

const TILES = new Set([
  'discover', 'album', 'artist', 'playlist', 'track', 'radio', 'sources',
  'library', 'spotify', 'applemusic', 'deezer', 'tidal', 'amazonmusic', 'ytmusic', 'youtube',
  'soundcloud', 'subsonic', 'jellyfin', 'musicassistant',
]);
