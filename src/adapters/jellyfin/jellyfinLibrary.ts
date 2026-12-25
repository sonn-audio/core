import { createHash } from 'node:crypto';
import { decodeAudiopath, detectServiceFromAudiopath } from '@/domain/zones/audiopath';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentPort } from '@/ports/ContentPort';
import type { BrowsableService, ContentFolder, ContentFolderItem } from '@/ports/ContentTypes';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { Account, JellyfinAccounts } from '@/adapters/jellyfin/jellyfinAccounts';
import { SubsonicCatalog, type Id3Roots } from '@/adapters/subsonic/subsonicCatalog';
import {
  decodeEntityId,
  encodeContainerId,
  encodeSongId,
  type SubsonicContainerKind,
} from '@/adapters/subsonic/subsonicIds';

const TICKS_PER_SECOND = 10_000_000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
/** How many rows something in any order is drawn from: enough to vary, few enough to ask for. */
const SHUFFLED_FROM = 100;
const MIX_FROM = 50;
const MIX_ENOUGH = 20;

export type Json = Record<string, unknown>;
export type Page = { Items: Json[]; TotalRecordCount: number; StartIndex: number };
type Row = { service: BrowsableService; item: ContentFolderItem };
type Rows = { rows: Row[]; total: number };
export type Kind = 'MusicAlbum' | 'MusicArtist' | 'Playlist' | 'Audio';

/** An answer that is not the one asked for, with its HTTP status. */
export class HttpFault extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const ROOT_OF: Record<Kind, keyof Id3Roots> = {
  MusicAlbum: 'albums',
  MusicArtist: 'artists',
  Playlist: 'playlists',
  Audio: 'songs',
};

const CONTAINER_OF: Record<Exclude<Kind, 'Audio'>, SubsonicContainerKind> = {
  MusicAlbum: 'album',
  MusicArtist: 'artist',
  Playlist: 'playlist',
};

/**
 * What this server has to browse, in the shape a Jellyfin app reads.
 *
 * Every service is a library, and an id says all there is to know about its item, so nothing is
 * looked up or kept. The rows come from the same catalogue the Subsonic API uses, with the same ids.
 */
export class JellyfinLibrary {
  private readonly catalog: SubsonicCatalog;

  constructor(
    config: ConfigPort,
    private readonly contentManager: ContentManager,
    private readonly content: ContentPort,
    private readonly accounts: JellyfinAccounts,
    private readonly serverId: string,
  ) {
    this.catalog = new SubsonicCatalog(config, contentManager, () => config.getConfig().content.jellyfinAccess);
  }

  // ── Listing ───────────────────────────────────────────────────────────────

  /** Every service is a library of its own. */
  private views(): Json[] {
    return this.catalog.services().map((service) => ({
      Id: viewId(service),
      Name: service.title,
      ServerId: this.serverId,
      Type: 'CollectionFolder',
      CollectionType: 'music',
      IsFolder: true,
      ImageTags: {},
    }));
  }

  /** Without the services that hold no albums, artists, playlists or songs, such as radio. */
  public async filledViews(): Promise<Json[]> {
    const filled = await Promise.all(
      this.catalog.services().map(async (service) =>
        Object.values(await this.catalog.id3Roots(service)).some((folders) => folders.length) ? viewId(service) : null),
    );
    return this.views().filter((view) => filled.includes(view.Id as string));
  }

  private servicesFor(parentId: string | undefined): BrowsableService[] {
    const services = this.catalog.services();
    return parentId ? services.filter((service) => viewId(service) === parentId) : services;
  }

  public async items(query: Map<string, string>, account: Account, only?: Kind): Promise<Page> {
    const start = numberOf(query.get('startindex'), 0);
    const limit = Math.min(MAX_LIMIT, numberOf(query.get('limit'), DEFAULT_LIMIT));

    const ids = listOf(query.get('ids'));
    if (ids.length) {
      const found = await Promise.all(ids.map((id) => this.itemById(id).catch(() => null)));
      return page(found.filter((item) => item !== null), 0);
    }
    const parentId = query.get('parentid') || undefined;
    const artistId = listOf(query.get('albumartistids') ?? query.get('artistids'))[0];
    const kinds = only ? [only] : listOf(query.get('includeitemtypes')).filter(isKind);
    const filters = listOf(query.get('filters')).map((filter) => filter.toLowerCase());
    const sortBy = (query.get('sortby') ?? '').toLowerCase();
    const term = (query.get('searchterm') ?? '').trim();
    const albumId = listOf(query.get('albumids'))[0];

    // No service says which genre its music is.
    if (query.has('genreids')) {
      return page([], start);
    }
    const favorites = query.get('isfavorite') === 'true' || filters.some((filter) => filter.startsWith('isfavorite'));
    const played = filters.includes('isplayed') || /^(?:dateplayed|playcount)/.test(sortBy);
    if (favorites || played) {
      const by = sortBy.startsWith('playcount') ? 'count' : 'at';
      const marked = favorites ? this.accounts.favorites(account) : this.accounts.played(account, by);
      // An artist's own favourites are not told apart: what an artist made is not known from an id.
      return artistId ? page([], start) : this.listed(marked, kinds, parentId, start, limit);
    }

    if (artistId) {
      return this.artistItems(artistId, kinds[0] ?? 'MusicAlbum', start, limit);
    }
    const container = decodeEntityId(albumId ?? parentId ?? '');
    if (container && container.kind !== 'song') {
      return this.children(albumId ?? parentId ?? '', start, limit);
    }
    const services = this.servicesFor(parentId);
    if (parentId && !services.length) {
      throw new HttpFault(404, 'no such library');
    }
    if (!kinds.length) {
      return parentId ? page([], start) : page(this.views(), 0);
    }
    const parts = await Promise.all(
      kinds.map((kind) =>
        term
          ? this.searched(services, kind, term, start, limit)
          : sortBy.startsWith('random')
            ? this.shuffled(services, kind, limit)
            : this.collection(services, kind, start, limit)),
    );
    return {
      Items: parts.flatMap((part) => part.Items),
      TotalRecordCount: parts.reduce((sum, part) => sum + part.TotalRecordCount, 0),
      StartIndex: start,
    };
  }

  private async collection(services: BrowsableService[], kind: Kind, start: number, limit: number): Promise<Page> {
    const roots = await Promise.all(
      services.map(async (service) =>
        (await this.catalog.id3Roots(service))[ROOT_OF[kind]].map((folderId) => ({ service, folderId }))),
    );
    // One more than asked for tells whether there is a next page.
    const rows = await this.catalog.window(roots.flat(), start, limit + 1);
    return page(rows.slice(0, limit).map((row) => this.item(row, kind)), start, start + rows.length);
  }

  /** Some of a collection in any order, drawn from its first rows. */
  private async shuffled(services: BrowsableService[], kind: Kind, limit: number): Promise<Page> {
    const all = await this.collection(services, kind, 0, Math.max(limit, SHUFFLED_FROM));
    return page(shuffle(all.Items).slice(0, limit), 0);
  }

  /** Items kept by id, of the kinds and the library asked for. */
  private async listed(ids: string[], kinds: Kind[], parentId: string | undefined, start: number, limit: number): Promise<Page> {
    const wanted = ids.filter((id) => {
      const ref = decodeEntityId(id);
      const kind = ref && kindOf(ref.kind);
      if (!ref || !kind || (kinds.length && !kinds.includes(kind))) {
        return false;
      }
      const service = ref.kind === 'song' ? this.offeredBy(ref.audiopath) : this.catalog.serviceByKey(ref.service);
      return service !== undefined && (!parentId || viewId(service) === parentId);
    });
    const found = await Promise.all(wanted.slice(start, start + limit).map((id) => this.itemById(id).catch(() => null)));
    return page(found.filter((item) => item !== null), start, wanted.length);
  }

  /** Songs that go with an item, itself first when it is a song. */
  public async mix(id: string, limit: number): Promise<Page> {
    const ref = decodeEntityId(id);
    if (!ref) {
      throw new HttpFault(404, 'no such item');
    }
    if (ref.kind !== 'song') {
      const songs = ref.kind === 'artist' ? await this.artistItems(id, 'Audio', 0, MAX_LIMIT) : await this.children(id, 0, MAX_LIMIT);
      return page(shuffle(songs.Items).slice(0, limit), 0);
    }
    const service = this.ownerOf(ref.audiopath);
    const seed = await this.itemById(id);
    const meta = await this.contentManager.resolveMetadata(ref.audiopath);
    const { artistId, albumId } = meta?.place ?? {};
    // From near to far, and no further than it takes: the artist, the album, and else anything.
    const near: Array<() => Promise<Page>> = [
      ...(artistId ? [() => this.artistItems(encodeContainerId('artist', service.key, artistId), 'Audio', 0, MIX_FROM)] : []),
      ...(albumId ? [() => this.children(encodeContainerId('album', service.key, albumId), 0, MIX_FROM)] : []),
      ...(meta?.artist ? [() => this.searched([service], 'Audio', meta.artist, 0, MIX_FROM)] : []),
      () => this.shuffled([service], 'Audio', MIX_FROM),
    ];
    const songs = new Map<unknown, Json>();
    for (const find of near) {
      if (songs.size < Math.min(limit, MIX_ENOUGH)) {
        const found = await find().catch(() => page([], 0));
        found.Items.forEach((song) => songs.set(song.Id, song));
      }
    }
    songs.delete(id);
    return page([seed, ...shuffle([...songs.values()])].slice(0, limit), 0);
  }

  /** Other albums of the artist of an album. */
  public async similarAlbums(id: string, limit: number): Promise<Page> {
    const { service } = this.container(id);
    const artist = (await this.itemById(id)).AlbumArtist;
    if (typeof artist !== 'string' || !artist) {
      return page([], 0);
    }
    const found = await this.searched([service], 'MusicAlbum', artist, 0, limit + 1);
    return page(found.Items.filter((album) => album.Id !== id && album.AlbumArtist === artist).slice(0, limit), 0);
  }

  private async searched(services: BrowsableService[], kind: Kind, term: string, start: number, limit: number): Promise<Page> {
    if (kind === 'Playlist') {
      return page([], start);
    }
    const upTo = Math.min(200, start + limit);
    const found = await Promise.all(
      services.map(async (service) => {
        const result = await this.catalog.search(service, term, { artist: upTo, album: upTo, song: upTo });
        const bucket = { MusicAlbum: 'album', MusicArtist: 'artist', Audio: 'track' }[kind];
        return Object.entries(result)
          .filter(([name]) => name.toLowerCase().replace(/s$/, '') === bucket)
          .flatMap(([, items]) => items.map((item) => ({ service, item })));
      }),
    );
    const rows = found.flat();
    return page(rows.slice(start, start + limit).map((row) => this.item(row, kind)), start, rows.length);
  }

  private async children(id: string, start: number, limit: number): Promise<Page> {
    const { service, folderId, kind } = this.container(id);
    const rows = await this.childRows(service, folderId, start, limit);
    if (kind === 'artist') {
      return page(rows.rows.filter(({ item }) => !this.catalog.isTrack(item)).map((row) => this.item(row, 'MusicAlbum')), start, rows.total);
    }
    const tracks = rows.rows.filter(({ item }) => this.catalog.isTrack(item));
    const inAlbum = kind === 'album' ? id : undefined;
    return page(
      tracks.map((row, index) => {
        const track = this.item(row, 'Audio');
        return {
          ...track,
          ...(inAlbum ? { AlbumId: inAlbum, ParentId: inAlbum } : { PlaylistItemId: `${start + index}` }),
          ...(inAlbum && track.IndexNumber === undefined ? { IndexNumber: start + index + 1 } : {}),
        };
      }),
      start,
      rows.total,
    );
  }

  private async artistItems(id: string, kind: Kind, start: number, limit: number): Promise<Page> {
    const { service, folderId } = this.container(id);
    const { items } = await this.catalog.collectChildren(service, folderId);
    const listed = items.filter((item) => !this.catalog.isTrack(item));
    const albums = listed.length ? listed : albumsOf(items, folderId);
    if (kind === 'MusicAlbum') {
      return page(albums.slice(start, start + limit).map((item) => this.item({ service, item }, kind)), start, albums.length);
    }
    if (kind !== 'Audio') {
      return page([], start);
    }
    const tracks: Row[] = items.filter((item) => this.catalog.isTrack(item)).map((item) => ({ service, item }));
    for (const album of listed) {
      if (tracks.length >= start + limit) {
        break;
      }
      const { rows } = await this.childRows(service, album.id, 0, MAX_LIMIT);
      tracks.push(...rows.filter(({ item }) => this.catalog.isTrack(item)));
    }
    return page(tracks.slice(start, start + limit).map((row) => this.item(row, kind)), start, tracks.length);
  }

  private async childRows(service: BrowsableService, folderId: string, start: number, limit: number): Promise<Rows> {
    const rows = await this.catalog.window([{ service, folderId }], start, limit + 1);
    return { rows: rows.slice(0, limit), total: start + rows.length };
  }

  // ── One item ──────────────────────────────────────────────────────────────

  public async itemById(id: string): Promise<Json> {
    const view = this.views().find((candidate) => candidate.Id === id);
    if (view) {
      return view;
    }
    const ref = decodeEntityId(id);
    if (ref?.kind === 'song') {
      const service = this.ownerOf(ref.audiopath);
      const meta = await this.contentManager.resolveMetadata(ref.audiopath);
      if (!meta) {
        throw new HttpFault(404, 'no such track');
      }
      return this.item({ service, item: { ...meta, id: '', name: meta.title, audiopath: ref.audiopath } }, 'Audio');
    }
    const { service, folderId, kind } = this.container(id);
    const folder = await this.folder(service, folderId);
    const type: Kind = kind === 'artist' ? 'MusicArtist' : kind === 'playlist' ? 'Playlist' : 'MusicAlbum';
    return this.item(
      {
        service,
        item: {
          id: folderId,
          name: folder.name,
          artist: folder.artist ?? folder.items[0]?.artist,
          coverurl: folder.coverurl ?? folder.items.find((item) => item.coverurl)?.coverurl,
          items: folder.totalitems,
        },
      },
      type,
    );
  }

  private item({ service, item }: Row, kind: Kind): Json & { Id: string } {
    const cover = item.coverurl || item.thumbnail;
    const artist = item.artist || item.place?.albumArtist || item.owner || '';
    const seconds = typeof item.duration === 'number' && item.duration > 0 ? item.duration : 0;
    const id = kind === 'Audio'
      ? encodeSongId(item.audiopath ?? '')
      : encodeContainerId(CONTAINER_OF[kind], service.key, item.id || item.audiopath || '');
    const artistId = item.place?.artistId ? encodeContainerId('artist', service.key, item.place.artistId) : null;
    const albumId = item.place?.albumId ? encodeContainerId('album', service.key, item.place.albumId) : null;
    const base = {
      Id: id,
      Name: item.name || item.title || '',
      SortName: item.name || item.title || '',
      ServerId: this.serverId,
      Type: kind,
      ImageTags: cover ? { Primary: guidOf(cover) } : {},
      BackdropImageTags: [],
      Genres: [],
      GenreItems: [],
    };
    // Apps open an artist by its id, so a name without one is only shown.
    const artists = artistId ? [{ Name: artist, Id: artistId }] : [];
    if (kind === 'Audio') {
      return {
        ...base,
        IsFolder: false,
        MediaType: 'Audio',
        RunTimeTicks: Math.round(seconds * TICKS_PER_SECOND),
        IndexNumber: item.place?.track,
        ParentIndexNumber: item.place?.disc,
        Album: item.album || undefined,
        AlbumId: albumId ?? undefined,
        AlbumArtist: item.place?.albumArtist || artist,
        AlbumArtists: artists,
        Artists: artist ? [artist] : [],
        ArtistItems: artists,
        MediaSources: [this.mediaSource(id, base.Name, seconds)],
      };
    }
    return {
      ...base,
      IsFolder: true,
      ChildCount: item.items || undefined,
      ...(kind === 'MusicAlbum'
        ? { AlbumArtist: artist, AlbumArtists: artists, Artists: artist ? [artist] : [], ArtistItems: artists }
        : {}),
    };
  }

  private mediaSource(id: string, name: string, seconds: number): Json {
    return {
      Id: id,
      Name: name,
      Protocol: 'File',
      Type: 'Default',
      RunTimeTicks: Math.round(seconds * TICKS_PER_SECOND),
      IsRemote: false, SupportsTranscoding: false, SupportsDirectStream: true, SupportsDirectPlay: true,
      IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
      SupportsProbing: false, ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false,
      GenPtsInput: false, MediaStreams: [], Formats: [], RequiredHttpHeaders: {},
    };
  }

  private container(id: string): { service: BrowsableService; folderId: string; kind: SubsonicContainerKind } {
    const ref = decodeEntityId(id);
    const service = ref && ref.kind !== 'song' ? this.catalog.serviceByKey(ref.service) : undefined;
    if (!ref || ref.kind === 'song' || !service) {
      throw new HttpFault(404, 'no such item');
    }
    return { service, folderId: ref.folderId, kind: ref.kind };
  }

  private async folder(service: BrowsableService, folderId: string): Promise<ContentFolder> {
    const folder = await this.catalog.page(service, folderId, 0, 50);
    if (!folder) {
      throw new HttpFault(404, 'no such item');
    }
    return folder;
  }

  /**
   * The service a track is of. An id is the audiopath itself, so an app can make one that was
   * never handed out; what no offered service owns, a plain web address above all, is refused.
   */
  public ownerOf(audiopath: string): BrowsableService {
    const service = this.offeredBy(audiopath);
    if (!service) {
      throw new HttpFault(404, 'no such track');
    }
    return service;
  }

  private offeredBy(audiopath: string): BrowsableService | undefined {
    const decoded = decodeAudiopath(audiopath);
    const prefix = audiopath.split(':')[0] ?? '';
    const owner = /^(library|alerts|alerts-loop):\/\//.test(decoded)
      ? 'library'
      : (this.content.providerForAudiopath(prefix) ?? detectServiceFromAudiopath(audiopath));
    const candidates = /^https?:/i.test(decoded)
      ? []
      : this.catalog.services().filter((service) => service.provider === owner);
    return candidates.find(({ key }) => audiopath.startsWith(`${key}:`)) ?? candidates[0];
  }

  /** The address of an item's picture; null when it has none. */
  public async coverUrl(id: string): Promise<string | null> {
    const ref = decodeEntityId(id);
    if (!ref) {
      return null;
    }
    if (ref.kind === 'song') {
      this.ownerOf(ref.audiopath);
      return this.catalog.coverUrlForSong(ref.audiopath);
    }
    const { service, folderId } = this.container(id);
    const folder = await this.folder(service, folderId);
    return folder.coverurl || folder.items.find((item) => item.coverurl)?.coverurl || null;
  }
}

/**
 * The albums of an artist whose folder holds tracks only, as the local library's does. Tracks that
 * do not name their album are kept together under the artist's own folder.
 */
function albumsOf(tracks: ContentFolderItem[], artistFolder: string): ContentFolderItem[] {
  const albums = new Map<string, ContentFolderItem>();
  for (const track of tracks) {
    const id = track.place?.albumId || artistFolder;
    if (!albums.has(id)) {
      albums.set(id, {
        id,
        name: track.album || track.artist || track.name,
        artist: track.place?.albumArtist || track.artist,
        coverurl: track.coverurl,
        place: track.place,
      } as ContentFolderItem);
    }
  }
  return [...albums.values()];
}

function viewId(service: BrowsableService): string {
  return guidOf(`library:${service.key}`);
}

export function page(Items: Json[], StartIndex: number, total = StartIndex + Items.length): Page {
  return { Items, TotalRecordCount: total, StartIndex };
}

function kindOf(kind: SubsonicContainerKind | 'song'): Kind | undefined {
  if (kind === 'song') {
    return 'Audio';
  }
  return (Object.keys(CONTAINER_OF) as Array<keyof typeof CONTAINER_OF>).find((name) => CONTAINER_OF[name] === kind);
}

function shuffle<T>(items: T[]): T[] {
  const mixed = [...items];
  for (let i = mixed.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [mixed[i], mixed[j]] = [mixed[j]!, mixed[i]!];
  }
  return mixed;
}

function isKind(value: string): value is Kind {
  return value in ROOT_OF;
}

function listOf(value: string | undefined): string[] {
  return (value ?? '').split(/[,|]/).map((part) => part.trim()).filter(Boolean);
}

export function numberOf(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** A value in the shape of Jellyfin's own ids, always the same for the same text. */
export function guidOf(text: string): string {
  return createHash('md5').update(text).digest('hex');
}
