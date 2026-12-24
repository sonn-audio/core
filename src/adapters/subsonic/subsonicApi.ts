import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import { decodeAudiopath, detectServiceFromAudiopath } from '@/domain/zones/audiopath';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { ContentPort } from '@/ports/ContentPort';
import type { EnginePort } from '@/ports/EnginePort';
import type { OutsideTracks } from '@/application/playback/outsideTracks';
import type { BrowsableService, ContentFolderItem } from '@/ports/ContentTypes';
import { SubsonicCatalog, type Id3Roots, type ServiceFolder } from '@/adapters/subsonic/subsonicCatalog';
import { SubsonicStreamHandler } from '@/adapters/subsonic/subsonicStreamHandler';
import { SubsonicAuthenticator } from '@/adapters/subsonic/subsonicAuthenticator';
import {
  plainAddress,
  type OutsideClient,
  type OutsideListeners,
} from '@/application/playback/outsideListeners';
import {
  decodeEntityId,
  encodeContainerId,
  musicFolderId,
  type SubsonicRef,
} from '@/adapters/subsonic/subsonicIds';
import {
  SubsonicError,
  SubsonicErrorCode,
  resolveFormat,
  sendSubsonic,
  sendSubsonicError,
  type SubsonicNode,
  type SubsonicRequestFormat,
} from '@/adapters/subsonic/subsonicResponse';

/** Base path of the Subsonic REST surface. */
const BASE = '/rest';

/** `getAlbumList` types that select on something we do not know: stars, genres and years. */
const UNANSWERABLE_ALBUM_FILTERS: ReadonlySet<string> = new Set(['starred', 'byGenre', 'byYear']);

/** Which part of a list a client asks for. */
type ListWindow = { offset: number; count: number };

/** Max body we read from a POSTing client before giving up. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Subsonic API server.
 *
 * Exposes the whole content layer — local library, radio and every enabled
 * streaming bridge — through the Subsonic REST protocol, so any Subsonic client
 * (Symfonium, DSub, play:Sub, Amperfy, Feishin, …) can browse and play it.
 *
 * Both Subsonic browse models are served, because clients are split between them:
 * the folder model maps directly onto the content layer's paged folder walk, and
 * the ID3 model is built over each service's *collection* (saved albums, followed
 * artists) since a streaming catalogue has no enumerable artist or album set. See
 * {@link SubsonicCatalog} for that mapping.
 *
 * Three protocol realities shape the implementation:
 *   - `getMusicDirectory` has no paging, so a directory is materialised in one
 *     go up to a configurable cap (`content.subsonic.directoryLimit`).
 *   - annotations (star/rating/play counts) have no storage here yet; those
 *     endpoints accept and acknowledge without persisting, which keeps clients
 *     working instead of showing errors on every tap.
 *   - every request carries credentials (there is no session), which is why
 *     {@link SubsonicAuthenticator} caches verifications rather than asking the
 *     Miniserver again for each one.
 */
export class SubsonicApi {
  private readonly log = createLogger('Subsonic');
  private readonly catalog: SubsonicCatalog;
  private readonly stream: SubsonicStreamHandler;
  private readonly auth: SubsonicAuthenticator;

  constructor(
    private readonly config: ConfigPort,
    private readonly contentManager: ContentManager,
    private readonly content: ContentPort,
    engine: EnginePort,
    /** Where a stream that plays outside the zones is reported; see OutsideListeners. */
    private readonly listeners?: OutsideListeners,
    tracks?: OutsideTracks,
  ) {
    this.catalog = new SubsonicCatalog(config, contentManager);
    this.stream = new SubsonicStreamHandler(engine, content, tracks);
    this.auth = new SubsonicAuthenticator(config);
  }

  public isEnabled(): boolean {
    return this.config.getConfig().content.subsonic?.enabled === true;
  }

  public matches(pathname: string): boolean {
    return pathname === BASE || pathname.startsWith(`${BASE}/`);
  }

  public async handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const params = await this.readParams(req);
    const fmt = resolveFormat(params);

    // The whole surface is gated so enabling the role is a deliberate act.
    if (!this.isEnabled()) {
      sendSubsonicError(res, fmt, SubsonicErrorCode.NotAuthorized, 'Subsonic API is disabled');
      return;
    }

    // CORS preflight from browser-based clients.
    if ((req.method ?? 'GET').toUpperCase() === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    // Method names are conventionally suffixed `.view`; both forms are accepted.
    const method = pathname
      .slice(BASE.length)
      .replace(/^\//, '')
      .replace(/\.view$/i, '')
      .trim();

    try {
      await this.auth.authenticate(params);
      await this.dispatch(method, req, res, params, fmt);
    } catch (error) {
      if (error instanceof SubsonicError) {
        sendSubsonicError(res, fmt, error.code, error.message);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('request failed', { method, message });
      sendSubsonicError(res, fmt, SubsonicErrorCode.Generic, message);
    }
  }

  // ── Request plumbing ──────────────────────────────────────────────────────

  /** Collect parameters from the query string and, for POSTing clients, the body. */
  private async readParams(req: IncomingMessage): Promise<URLSearchParams> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const params = url.searchParams;
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      return params;
    }
    const contentType = String(req.headers['content-type'] ?? '');
    if (!contentType.includes('application/x-www-form-urlencoded')) {
      return params;
    }
    const body = await this.readBody(req);
    for (const [key, value] of new URLSearchParams(body)) {
      params.set(key, value);
    }
    return params;
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          req.destroy();
          resolve('');
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(''));
    });
  }

  // ── Dispatch ──────────────────────────────────────────────────────────────

  private async dispatch(
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
    params: URLSearchParams,
    fmt: SubsonicRequestFormat,
  ): Promise<void> {
    switch (method) {
      // ── System ──
      case 'ping':
        sendSubsonic(res, fmt);
        return;
      case 'getLicense':
        sendSubsonic(res, fmt, { license: { valid: true } });
        return;
      case 'getOpenSubsonicExtensions':
        sendSubsonic(res, fmt, { openSubsonicExtensions: [] });
        return;
      case 'getUser':
        sendSubsonic(res, fmt, { user: this.userNode(params) });
        return;

      // ── Folder browse model ──
      case 'getMusicFolders':
        sendSubsonic(res, fmt, { musicFolders: { musicFolder: this.musicFolderNodes() } });
        return;
      case 'getIndexes':
        sendSubsonic(res, fmt, { indexes: await this.buildIndexes(params) });
        return;
      case 'getMusicDirectory':
        sendSubsonic(res, fmt, { directory: await this.buildDirectory(params) });
        return;

      // ── ID3 browse model ──
      case 'getArtists':
        sendSubsonic(res, fmt, { artists: await this.buildArtists(params) });
        return;
      case 'getArtist':
        sendSubsonic(res, fmt, { artist: await this.buildArtist(params) });
        return;
      case 'getAlbum':
        sendSubsonic(res, fmt, { album: await this.buildAlbum(params) });
        return;
      case 'getSong':
        sendSubsonic(res, fmt, { song: await this.buildSong(params) });
        return;

      // ── Lists ──
      case 'getAlbumList':
        sendSubsonic(res, fmt, { albumList: { album: await this.buildAlbumList(params) } });
        return;
      case 'getAlbumList2':
        sendSubsonic(res, fmt, { albumList2: { album: await this.buildAlbumList(params) } });
        return;
      case 'getRandomSongs':
        sendSubsonic(res, fmt, { randomSongs: { song: await this.buildRandomSongs(params) } });
        return;

      // ── Search ──
      case 'search2':
        sendSubsonic(res, fmt, { searchResult2: await this.buildSearch(params) });
        return;
      case 'search3':
        sendSubsonic(res, fmt, { searchResult3: await this.buildSearch(params) });
        return;

      // ── Playlists ──
      case 'getPlaylists':
        sendSubsonic(res, fmt, { playlists: { playlist: await this.buildPlaylists(params) } });
        return;
      case 'getPlaylist':
        sendSubsonic(res, fmt, { playlist: await this.buildPlaylist(params) });
        return;

      // ── Media retrieval ──
      case 'stream':
      case 'download':
        await this.handleStream(req, res, params, fmt, method === 'download');
        return;
      case 'getCoverArt':
        await this.handleCoverArt(res, params, fmt);
        return;

      // ── Scanning ──
      case 'getScanStatus':
        sendSubsonic(res, fmt, { scanStatus: this.scanStatusNode() });
        return;
      case 'startScan':
        void this.startScan();
        sendSubsonic(res, fmt, { scanStatus: { scanning: true, count: 0 } });
        return;

      // ── Annotations: accepted, not persisted (no annotation store yet) ──
      case 'scrobble':
        this.noteScrobble(req, params);
        sendSubsonic(res, fmt);
        return;
      case 'star':
      case 'unstar':
      case 'setRating':
        this.log.debug('annotation accepted without persisting', { method });
        sendSubsonic(res, fmt);
        return;

      // ── Endpoints with no data behind them; an empty result beats a fault ──
      case 'getStarred':
        sendSubsonic(res, fmt, { starred: {} });
        return;
      case 'getStarred2':
        sendSubsonic(res, fmt, { starred2: {} });
        return;
      case 'getGenres':
        sendSubsonic(res, fmt, { genres: {} });
        return;
      case 'getSongsByGenre':
        sendSubsonic(res, fmt, { songsByGenre: {} });
        return;
      case 'getNowPlaying':
        sendSubsonic(res, fmt, { nowPlaying: {} });
        return;
      case 'getArtistInfo':
        sendSubsonic(res, fmt, { artistInfo: {} });
        return;
      case 'getArtistInfo2':
        sendSubsonic(res, fmt, { artistInfo2: {} });
        return;
      case 'getAlbumInfo':
      case 'getAlbumInfo2':
        sendSubsonic(res, fmt, { albumInfo: {} });
        return;
      case 'getSimilarSongs':
        sendSubsonic(res, fmt, { similarSongs: {} });
        return;
      case 'getSimilarSongs2':
        sendSubsonic(res, fmt, { similarSongs2: {} });
        return;
      case 'getTopSongs':
        sendSubsonic(res, fmt, { topSongs: {} });
        return;
      case 'getLyrics':
        sendSubsonic(res, fmt, { lyrics: {} });
        return;
      case 'getVideos':
        sendSubsonic(res, fmt, { videos: {} });
        return;
      case 'getPodcasts':
        sendSubsonic(res, fmt, { podcasts: {} });
        return;
      case 'getBookmarks':
        sendSubsonic(res, fmt, { bookmarks: {} });
        return;
      case 'getInternetRadioStations':
        sendSubsonic(res, fmt, { internetRadioStations: {} });
        return;

      default:
        throw new SubsonicError(
          SubsonicErrorCode.NotFound,
          `Unsupported method: ${method || '(none)'}`,
        );
    }
  }

  // ── System nodes ──────────────────────────────────────────────────────────

  private userNode(params: URLSearchParams): SubsonicNode {
    return {
      username: params.get('u') ?? '',
      // Read-only: playback happens on the server, and there is no annotation or
      // playlist-mutation storage behind this API yet.
      scrobblingEnabled: false,
      adminRole: false,
      settingsRole: false,
      downloadRole: true,
      uploadRole: false,
      playlistRole: false,
      coverArtRole: true,
      commentRole: false,
      podcastRole: false,
      streamRole: true,
      jukeboxRole: false,
      shareRole: false,
    };
  }

  private scanStatusNode(): SubsonicNode {
    const status = this.contentScanStatus();
    return { scanning: status === 1, count: 0 };
  }

  private contentScanStatus(): number {
    try {
      return this.contentManager.getScanStatus();
    } catch {
      return 0;
    }
  }

  private async startScan(): Promise<void> {
    try {
      await this.contentManager.rescanLibrary();
      // A rescan can change which collection folders exist.
      this.catalog.invalidateProbes();
    } catch (error) {
      this.log.warn('rescan failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── Folder browse model ───────────────────────────────────────────────────

  private musicFolderNodes(): SubsonicNode[] {
    return this.catalog.services().map((service) => ({
      id: musicFolderId(service.key),
      name: service.title,
    }));
  }

  /**
   * `getIndexes` is the folder model's entry point: an alphabetical index of the
   * top-level entries in a music folder. Without `musicFolderId` a client expects
   * everything, so each service contributes its own top level.
   */
  private async buildIndexes(params: URLSearchParams): Promise<SubsonicNode> {
    const requested = this.catalog.serviceByMusicFolderId(params.get('musicFolderId'));
    const services = requested ? [requested] : this.catalog.services();

    const buckets = new Map<string, SubsonicNode[]>();
    const children: SubsonicNode[] = [];

    for (const service of services) {
      const { items } = await this.catalog.collectChildren(service, service.rootFolderId);
      for (const item of items) {
        if (this.catalog.isTrack(item)) {
          // Loose tracks at a service's top level are legal in the folder model.
          children.push(
            this.catalog.song(
              item,
              encodeContainerId('dir', service.key, service.rootFolderId),
              service,
            ),
          );
          continue;
        }
        const node = this.catalog.artist(item, service);
        const letter = indexLetter(String(node.name ?? ''));
        const bucket = buckets.get(letter);
        if (bucket) {
          bucket.push(node);
        } else {
          buckets.set(letter, [node]);
        }
      }
    }

    const index = [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, artist]) => ({ name, artist }));

    return {
      lastModified: 0,
      ignoredArticles: '',
      index,
      ...(children.length ? { child: children } : {}),
    };
  }

  private async buildDirectory(params: URLSearchParams): Promise<SubsonicNode> {
    const { ref, service } = this.requireContainer(params);
    const { items } = await this.catalog.collectChildren(service, ref.folderId);
    const selfId = encodeContainerId(ref.kind, service.key, ref.folderId);
    const isServiceRoot = ref.folderId === service.rootFolderId;

    return {
      id: selfId,
      parent: isServiceRoot ? undefined : encodeContainerId('dir', service.key, service.rootFolderId),
      name: isServiceRoot ? service.title : await this.folderTitle(service, ref.folderId),
      child: items.map((item) => this.catalog.child(item, service, selfId)),
    };
  }

  /**
   * A directory's own display name. The content layer names a folder in its
   * *listing* response, so ask for a single item and read the folder name off it.
   */
  private async folderTitle(service: BrowsableService, folderId: string): Promise<string> {
    const folder = await this.catalog.page(service, folderId, 0, 1);
    return folder?.name?.trim() || service.title;
  }

  // ── ID3 browse model ──────────────────────────────────────────────────────

  /**
   * ID3 artists. For each service this is its *collection* of artists (the
   * "Artists" folder), not its catalogue — see {@link SubsonicCatalog.id3Roots}.
   * A service without one contributes nothing here and stays folder-browsable.
   */
  private async buildArtists(params: URLSearchParams): Promise<SubsonicNode> {
    const requested = this.catalog.serviceByMusicFolderId(params.get('musicFolderId'));
    const services = requested ? [requested] : this.catalog.services();

    const buckets = new Map<string, SubsonicNode[]>();
    for (const { service, folderId } of await this.collectionOf(services, 'artists')) {
      const { items } = await this.catalog.collectChildren(service, folderId);
      for (const item of items) {
        if (this.catalog.isTrack(item)) {
          continue;
        }
        const node = this.catalog.artist(item, service);
        const letter = indexLetter(String(node.name ?? ''));
        const bucket = buckets.get(letter);
        if (bucket) {
          bucket.push(node);
        } else {
          buckets.set(letter, [node]);
        }
      }
    }

    const index = [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, artist]) => ({ name, artist }));
    return { ignoredArticles: '', index };
  }

  /** Every folder that holds this part of the given services' collections. */
  private async collectionOf(
    services: BrowsableService[],
    part: keyof Id3Roots,
  ): Promise<ServiceFolder[]> {
    const folders: ServiceFolder[] = [];
    for (const service of services) {
      const roots = await this.catalog.id3Roots(service);
      folders.push(...roots[part].map((folderId) => ({ service, folderId })));
    }
    return folders;
  }

  private async buildArtist(params: URLSearchParams): Promise<SubsonicNode> {
    const { ref, service } = this.requireContainer(params);
    const { items } = await this.catalog.collectChildren(service, ref.folderId);
    const name = await this.folderTitle(service, ref.folderId);

    // An artist folder normally lists albums, but some providers list tracks
    // directly. Present those as a single self-titled album so the client has
    // something to open rather than an empty artist.
    const containers = items.filter((item) => !this.catalog.isTrack(item));
    const selfTitled: ContentFolderItem = {
      id: ref.folderId,
      name,
      type: 1,
      items: items.length,
    };
    const albumItems = containers.length ? containers : items.length ? [selfTitled] : [];
    const selfId = encodeContainerId('artist', service.key, ref.folderId);
    const albums = albumItems.map((item) => ({
      ...this.catalog.album(item, service),
      artistId: selfId,
    }));

    return {
      id: selfId,
      name,
      albumCount: albums.length,
      album: albums,
    };
  }

  private async buildAlbum(params: URLSearchParams): Promise<SubsonicNode> {
    const { ref, service } = this.requireContainer(params);
    const { items } = await this.catalog.collectChildren(service, ref.folderId);
    const selfId = encodeContainerId('album', service.key, ref.folderId);
    const name = await this.folderTitle(service, ref.folderId);
    const listed = items
      .filter((item) => this.catalog.isTrack(item))
      // The album they were asked from, also where a track names another edition of it.
      .map((item): SubsonicNode => ({ ...this.catalog.song(item, selfId, service), albumId: selfId }));
    // The listing is in album order, so where a number is missing the place in it is the number.
    const numbered = listed.every((song) => song.track !== undefined);
    const songs: SubsonicNode[] = numbered
      ? listed
      : listed.map((song, index) => ({ ...song, track: index + 1, discNumber: undefined }));
    const artistId = songs[0]?.artistId;
    const duration = songs.reduce(
      (sum, song) => sum + (typeof song.duration === 'number' ? song.duration : 0),
      0,
    );

    return {
      id: selfId,
      name,
      album: name,
      artist: songs.length ? String(songs[0]?.artist ?? service.title) : service.title,
      // On a compilation no single one of them is the album's artist.
      artistId: songs.every((song) => song.artistId === artistId) ? artistId : undefined,
      coverArt: selfId,
      songCount: songs.length,
      duration,
      song: songs,
    };
  }

  private async buildSong(params: URLSearchParams): Promise<SubsonicNode> {
    const ref = this.requireSong(params, 'Not a song id');
    // Normally a harvest-cache hit from the browse that produced this id.
    const meta = await this.contentManager.resolveMetadata(ref.audiopath);
    return this.catalog.song(
      {
        id: '',
        name: meta?.title || 'Track',
        type: 2,
        audiopath: ref.audiopath,
        artist: meta?.artist,
        album: meta?.album,
        coverurl: meta?.coverurl,
        duration: meta?.duration,
        place: meta?.place,
      },
      '',
      this.serviceOf(ref.audiopath),
    );
  }

  // ── Lists ─────────────────────────────────────────────────────────────────

  /**
   * `getAlbumList`/`getAlbumList2` over each service's collection albums. The
   * `type` parameter's orderings (newest/frequent/recent/…) need play statistics
   * or release dates we do not have, so those return the collection in the
   * content layer's own order, paged by offset/size.
   *
   * A type that *selects* albums is another matter: answering with everything would
   * say that every album is a favourite, or of the genre asked for. We keep none of
   * that, so the honest answer is no albums.
   */
  private async buildAlbumList(params: URLSearchParams): Promise<SubsonicNode[]> {
    if (UNANSWERABLE_ALBUM_FILTERS.has((params.get('type') ?? '').trim())) {
      return [];
    }
    const requested = this.catalog.serviceByMusicFolderId(params.get('musicFolderId'));
    const services = requested ? [requested] : this.catalog.services();
    const size = clampInt(params.get('size'), 1, 500, 10);
    const offset = clampInt(params.get('offset'), 0, Number.MAX_SAFE_INTEGER, 0);

    const folders = await this.collectionOf(services, 'albums');
    const rows = await this.catalog.window(folders, offset, size);
    return rows
      .filter(({ item }) => !this.catalog.isTrack(item))
      .map(({ service, item }) => this.catalog.album(item, service));
  }

  /**
   * Random songs. Without a global track index across providers, this samples
   * the services that can enumerate albums and shuffles what it finds.
   */
  private async buildRandomSongs(params: URLSearchParams): Promise<SubsonicNode[]> {
    const requested = this.catalog.serviceByMusicFolderId(params.get('musicFolderId'));
    const services = requested ? [requested] : this.catalog.services();
    const size = clampInt(params.get('size'), 1, 500, 10);

    const folders = await this.collectionOf(services, 'albums');
    // Each folder gets its share, or the first one would fill the sample on its own.
    const share = Math.max(size, Math.ceil((size * 3) / Math.max(1, folders.length)));
    const songs: SubsonicNode[] = [];
    for (const { service, folderId: root } of folders) {
      const albums = await this.catalog.page(service, root, 0, 20);
      let taken = 0;
      for (const album of albums?.items ?? []) {
        if (taken >= share) {
          break;
        }
        const folderId = album.id || album.audiopath;
        if (!folderId || this.catalog.isTrack(album)) {
          continue;
        }
        const tracks = await this.catalog.page(service, folderId, 0, 20);
        const parentId = encodeContainerId('album', service.key, folderId);
        for (const item of tracks?.items ?? []) {
          if (this.catalog.isTrack(item)) {
            songs.push(this.catalog.song(item, parentId, service));
            taken += 1;
          }
        }
      }
    }
    return shuffle(songs).slice(0, size);
  }

  // ── Search ────────────────────────────────────────────────────────────────

  /**
   * search2/search3 across every searchable service, merged in turns: the best hit of each, then
   * the second of each. One after the other, the first service filled the page on its own.
   *
   * Clients rarely set `musicFolderId`, so the default really is "search everything the server
   * can reach" — which for a bridge means that provider's own search API.
   *
   * An empty query is not a search: OpenSubsonic has it list everything, and clients copy the
   * library that way, page by page. See {@link listCollection}.
   */
  private async buildSearch(params: URLSearchParams): Promise<SubsonicNode> {
    const window = (kind: 'artist' | 'album' | 'song'): ListWindow => ({
      count: clampInt(params.get(`${kind}Count`), 0, 500, 20),
      offset: clampInt(params.get(`${kind}Offset`), 0, Number.MAX_SAFE_INTEGER, 0),
    });
    const windows = { artist: window('artist'), album: window('album'), song: window('song') };
    const requested = this.catalog.serviceByMusicFolderId(params.get('musicFolderId'));
    const offered = requested ? [requested] : this.catalog.services();

    // Some clients send the empty query as a pair of quotes.
    const query = (params.get('query') ?? '').trim();
    if (!query.replace(/^"\s*"$/, '')) {
      return this.listCollection(offered, windows);
    }

    const services = offered.filter((service) => service.searchSource);
    const upTo = ({ offset, count }: ListWindow, max: number): number =>
      Math.min(max, offset + count);

    const results = await Promise.all(
      services.map(async (service) => ({
        service,
        result: await this.catalog.search(service, query, {
          artist: upTo(windows.artist, 200),
          album: upTo(windows.album, 200),
          song: upTo(windows.song, 500),
        }),
      })),
    );

    const found = results.map(({ service, result }) => {
      const artists: SubsonicNode[] = [];
      const albums: SubsonicNode[] = [];
      const songs: SubsonicNode[] = [];
      const parentId = encodeContainerId('dir', service.key, service.rootFolderId);
      for (const [category, items] of Object.entries(result)) {
        // Providers name their buckets in the plural (`tracks`/`albums`/
        // `artists`); the singular forms are tolerated for any that differ.
        const bucket = category.trim().toLowerCase().replace(/s$/, '');
        for (const item of items ?? []) {
          if (bucket === 'artist') {
            artists.push(this.catalog.artist(item, service));
          } else if (bucket === 'album') {
            albums.push(this.catalog.album(item, service));
          } else if (bucket === 'track' || bucket === 'song') {
            songs.push(this.catalog.song(item, parentId, service));
          } else if (this.catalog.isTrack(item)) {
            // playlist/station/episode buckets still hold playable items.
            songs.push(this.catalog.song(item, parentId, service));
          }
        }
      }
      return { artists, albums, songs };
    });

    // Every service was asked for as much as the page reaches, so a longer answer for a later page
    // leaves the order of the pages before it as it was.
    const page = (lists: SubsonicNode[][], { offset, count }: ListWindow): SubsonicNode[] =>
      inTurns(lists).slice(offset, offset + count);
    return {
      artist: page(found.map((of) => of.artists), windows.artist),
      album: page(found.map((of) => of.albums), windows.album),
      song: page(found.map((of) => of.songs), windows.song),
    };
  }

  /**
   * A page of everything in the collections: what search3 answers to an empty query.
   *
   * Songs come from the folder a service keeps its songs in ("Tracks", "Liked Songs"). One
   * without such a folder has its albums and artists listed and its songs found through them.
   */
  private async listCollection(
    services: BrowsableService[],
    windows: Record<'artist' | 'album' | 'song', ListWindow>,
  ): Promise<SubsonicNode> {
    const rows = async (part: keyof Id3Roots, { offset, count }: ListWindow) =>
      count > 0
        ? this.catalog.window(await this.collectionOf(services, part), offset, count)
        : [];
    const artists = await rows('artists', windows.artist);
    const albums = await rows('albums', windows.album);
    const songs = await rows('songs', windows.song);
    return {
      artist: artists
        .filter(({ item }) => !this.catalog.isTrack(item))
        .map(({ service, item }) => this.catalog.artist(item, service)),
      album: albums
        .filter(({ item }) => !this.catalog.isTrack(item))
        .map(({ service, item }) => this.catalog.album(item, service)),
      song: songs
        .filter(({ item }) => this.catalog.isTrack(item))
        .map(({ service, item }) =>
          this.catalog.song(
            item,
            encodeContainerId('dir', service.key, service.rootFolderId),
            service,
          ),
        ),
    };
  }

  // ── Playlists ─────────────────────────────────────────────────────────────

  /** Every service's playlist collection, flattened into one Subsonic list. */
  private async buildPlaylists(params: URLSearchParams): Promise<SubsonicNode[]> {
    const playlists: SubsonicNode[] = [];
    for (const { service, folderId: root } of await this.collectionOf(
      this.catalog.services(),
      'playlists',
    )) {
      const { items } = await this.catalog.collectChildren(service, root);
      for (const item of items) {
        if (this.catalog.isTrack(item)) {
          continue;
        }
        const folderId = item.id || item.audiopath;
        if (!folderId) {
          continue;
        }
        const name = item.name || item.title || 'Playlist';
        playlists.push({
          id: encodeContainerId('playlist', service.key, folderId),
          name: service.title === name ? name : `${name} (${service.title})`,
          owner: params.get('u') ?? '',
          public: false,
          songCount: typeof item.items === 'number' && item.items > 0 ? item.items : 0,
          duration: 0,
          coverArt: item.coverurl || item.thumbnail
            ? encodeContainerId('playlist', service.key, folderId)
            : undefined,
        });
      }
    }
    return playlists;
  }

  private async buildPlaylist(params: URLSearchParams): Promise<SubsonicNode> {
    const { ref, service } = this.requireContainer(params);
    const { items } = await this.catalog.collectChildren(service, ref.folderId);
    const selfId = encodeContainerId('playlist', service.key, ref.folderId);
    const songs = items
      .filter((item) => this.catalog.isTrack(item))
      .map((item) => this.catalog.song(item, selfId, service));
    const duration = songs.reduce(
      (sum, song) => sum + (typeof song.duration === 'number' ? song.duration : 0),
      0,
    );
    return {
      id: selfId,
      name: await this.folderTitle(service, ref.folderId),
      owner: params.get('u') ?? '',
      public: false,
      songCount: songs.length,
      duration,
      entry: songs,
    };
  }

  // ── Who is listening ──────────────────────────────────────────────────────

  private clientOf(req: IncomingMessage, params: URLSearchParams): OutsideClient {
    return {
      via: 'subsonic',
      client: (params.get('c') ?? '').trim() || 'Subsonic client',
      user: (params.get('u') ?? '').trim() || undefined,
      address: plainAddress(req.socket?.remoteAddress),
    };
  }

  /** What is known about a track; empty when the content layer cannot say. */
  private async describe(
    audiopath: string,
  ): Promise<{ title?: string; artist?: string; album?: string; coverurl?: string; duration?: number }> {
    try {
      const meta = await this.contentManager.resolveMetadata(audiopath);
      return {
        title: meta?.title,
        artist: meta?.artist,
        album: meta?.album,
        coverurl: meta?.coverurl,
        duration: meta?.duration,
      };
    } catch {
      return {};
    }
  }

  /**
   * `scrobble` with `submission=false` is a client saying "this is playing now". There is still
   * no store for the play counts a real submission asks for, so that half stays accepted and
   * dropped.
   */
  private noteScrobble(req: IncomingMessage, params: URLSearchParams): void {
    if (!this.listeners || (params.get('submission') ?? 'true').trim().toLowerCase() !== 'false') {
      this.log.debug('annotation accepted without persisting', { method: 'scrobble' });
      return;
    }
    const ref = decodeEntityId(params.get('id') ?? '');
    if (!ref || ref.kind !== 'song' || !this.isExposed(ref.audiopath)) {
      return;
    }
    const audiopath = ref.audiopath;
    const client = this.clientOf(req, params);
    void this.describe(audiopath).then((track) =>
      this.listeners?.report(client, {
        audiopath,
        provider: this.content.providerForAudiopath(audiopath),
        ...track,
      }),
    );
  }

  // ── Media retrieval ───────────────────────────────────────────────────────

  private async handleStream(
    req: IncomingMessage,
    res: ServerResponse,
    params: URLSearchParams,
    fmt: SubsonicRequestFormat,
    isDownload: boolean,
  ): Promise<void> {
    const ref = this.requireSong(params, 'Not a streamable id');
    const format = (params.get('format') ?? '').trim().toLowerCase();
    // `raw` asks for the file itself, whatever else the request says: clients send their
    // configured bitrate limit along with every stream.
    const maxBitRate = format === 'raw' ? 0 : clampInt(params.get('maxBitRate'), 0, 320, 0);
    // `download` means "give me the file as-is"; a requested non-raw format or a
    // bitrate cap means the client wants us to transcode.
    const transcodeOnly = !isDownload && format !== '' && format !== 'raw';

    const audiopath = ref.audiopath;
    const served = await this.stream.serve(req, res, audiopath, {
      maxBitRateKbps: isDownload ? 0 : maxBitRate,
      transcodeOnly,
      estimateLength: (params.get('estimateContentLength') ?? '').trim().toLowerCase() === 'true',
      download: isDownload,
      // A download is a copy for later, not someone listening.
      listen: isDownload
        ? undefined
        : (delivery) => {
            const heard = this.listeners?.begin(
              this.clientOf(req, params),
              { audiopath, provider: this.content.providerForAudiopath(audiopath) },
              delivery,
            );
            if (!heard) {
              return undefined;
            }
            void this.describe(audiopath).then((track) => heard.describe(track));
            return heard.end;
          },
    });
    if (!served) {
      this.log.debug('no playable source', { audiopath: ref.audiopath });
      sendSubsonicError(res, fmt, SubsonicErrorCode.NotFound, 'Song not found or not playable');
    }
  }

  /**
   * Cover art. Bridge covers live on the provider's CDN and library covers on our
   * own `/music` route, so both are fetched server-side and relayed — a client
   * authenticating against us should not have to reach a third-party host itself.
   */
  private async handleCoverArt(
    res: ServerResponse,
    params: URLSearchParams,
    fmt: SubsonicRequestFormat,
  ): Promise<void> {
    const ref = this.requireRef(params);
    let url: string | null = null;
    if (ref.kind === 'song') {
      this.requireExposed(ref.audiopath);
      url = await this.catalog.coverUrlForSong(ref.audiopath);
    } else {
      const service = this.catalog.serviceByKey(ref.service);
      if (service) {
        url = await this.catalog.coverUrlForContainer(service, ref.folderId);
      }
    }
    if (!url) {
      sendSubsonicError(res, fmt, SubsonicErrorCode.NotFound, 'Cover art not found');
      return;
    }

    try {
      const upstream = await fetch(url);
      if (!upstream.ok || !upstream.body) {
        sendSubsonicError(res, fmt, SubsonicErrorCode.NotFound, 'Cover art not available');
        return;
      }
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': upstream.headers.get('content-type') ?? 'image/jpeg',
        'Content-Length': buffer.length,
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(buffer);
    } catch (error) {
      this.log.debug('cover fetch failed', {
        url,
        message: error instanceof Error ? error.message : String(error),
      });
      sendSubsonicError(res, fmt, SubsonicErrorCode.NotFound, 'Cover art not available');
    }
  }

  // ── Shared parameter handling ─────────────────────────────────────────────

  private requireRef(params: URLSearchParams): SubsonicRef {
    const id = params.get('id');
    if (!id) {
      throw new SubsonicError(
        SubsonicErrorCode.MissingParameter,
        'Required parameter id is missing',
      );
    }
    const ref = decodeEntityId(id);
    if (!ref) {
      throw new SubsonicError(SubsonicErrorCode.NotFound, 'Unknown id');
    }
    return ref;
  }

  /** Resolve an id that must denote a song this API offers. */
  private requireSong(
    params: URLSearchParams,
    otherwise: string,
  ): Extract<SubsonicRef, { kind: 'song' }> {
    const ref = this.requireRef(params);
    if (ref.kind !== 'song') {
      throw new SubsonicError(SubsonicErrorCode.NotFound, otherwise);
    }
    this.requireExposed(ref.audiopath);
    return ref;
  }

  private requireExposed(audiopath: string): void {
    if (!this.isExposed(audiopath)) {
      throw new SubsonicError(SubsonicErrorCode.NotFound, 'Unknown or disabled service');
    }
  }

  /**
   * Whether a song belongs to a service this API offers.
   *
   * A song id is the audiopath itself, so a client can make one we never gave out. Without this
   * check the allowlist only hid a service from browsing. A plain web address is never ours to
   * play here: no listing gives one out as a song, and fetching it would let any account have
   * the server call whatever it can reach on the network.
   *
   * The owner is read the way playback does: the direct schemes first, then the prefix, then
   * the service the path names.
   */
  private isExposed(audiopath: string): boolean {
    return this.servicesFor(audiopath).length > 0;
  }

  /** The one service a song is of, or undefined when several accounts could have it. */
  private serviceOf(audiopath: string): BrowsableService | undefined {
    const candidates = this.servicesFor(audiopath);
    // `applemusic:p0gngd:track:…` names its account; a single-account service needs no name.
    return candidates.length === 1
      ? candidates[0]
      : candidates.find((service) => audiopath.startsWith(`${service.key}:`));
  }

  private servicesFor(audiopath: string): BrowsableService[] {
    const decoded = decodeAudiopath(audiopath);
    if (/^https?:/i.test(decoded)) {
      return [];
    }
    const prefix = audiopath.split(':')[0] ?? '';
    const owner = /^(library|alerts|alerts-loop):\/\//.test(decoded)
      ? 'library'
      : (this.content.providerForAudiopath(prefix) ?? detectServiceFromAudiopath(audiopath));
    return this.catalog.services().filter((service) => service.provider === owner);
  }

  /**
   * Resolve an id that must denote a container, plus its service.
   *
   * Clients legitimately cross-feed ids between endpoints (a directory id handed
   * to getAlbum, an album id to getMusicDirectory), so the tag is normalised
   * rather than rejected — all container tags address the same folder.
   */
  private requireContainer(params: URLSearchParams): {
    ref: Exclude<SubsonicRef, { kind: 'song' }>;
    service: BrowsableService;
  } {
    const ref = this.requireRef(params);
    if (ref.kind === 'song') {
      throw new SubsonicError(SubsonicErrorCode.NotFound, 'Not a browsable id');
    }
    const service = this.catalog.serviceByKey(ref.service);
    if (!service) {
      throw new SubsonicError(SubsonicErrorCode.NotFound, 'Unknown or disabled service');
    }
    return { ref, service };
  }
}

function clampInt(
  raw: string | null,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/** The alphabetical bucket a name belongs to in getIndexes/getArtists. */
function indexLetter(name: string): string {
  const first = name.trim().charAt(0).toUpperCase();
  if (!first) {
    return '#';
  }
  return /[A-Z]/.test(first) ? first : '#';
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** The first of every list, then the second of every list, and so on; an empty one is passed over. */
function inTurns<T>(lists: T[][]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const mixed: T[] = [];
  for (let turn = 0; turn < longest; turn += 1) {
    for (const list of lists) {
      if (turn < list.length) {
        mixed.push(list[turn]!);
      }
    }
  }
  return mixed;
}
