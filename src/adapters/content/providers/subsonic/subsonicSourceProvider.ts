import type { ContentFolder, ContentFolderItem, ContentServiceAccount, PlaylistEntry } from '@/ports/ContentTypes';
import type { StreamingServiceConfig } from '@/domain/config/types';
import type { ContentProvider, ProviderSearchCategories, ProviderSearchResult } from '@/adapters/content/ContentProvider';
import { estimatedPage, slicedPage } from '@/adapters/content/folderPage';
import { catalogPlace } from '@/adapters/content/providers/catalogPlace';
import { DEFAULT_MIN_SEARCH_LIMIT } from '@/adapters/content/utils/searchLimits';
import {
  SubsonicSourceClient,
  type SubsonicAlbum,
  type SubsonicArtist,
  type SubsonicPlaylist,
  type SubsonicSong,
} from '@/adapters/content/providers/subsonic/subsonicSourceClient';
import {
  SourceRoutes,
  encodeSourceId,
  parseSourceRef,
  type SourceRefKind,
} from '@/adapters/content/providers/ownServer/sourceIds';

const SERVICE = 'subsonic';
const ROUTES = new SourceRoutes(SERVICE);
const DEFAULT_PAGE = 50;
/** The most albums a server hands out in one call. */
const MAX_ALBUM_PAGE = 500;
/** The artist list only comes whole; paging through it must not fetch it again for every page. */
const ARTISTS_TTL_MS = 60_000;

const SECTIONS = [
  { id: 'newest', name: 'Recently Added' },
  { id: 'frequent', name: 'Most Played' },
  { id: 'playlists', name: 'Playlists' },
  { id: 'starred', name: 'Favourites' },
  { id: 'albums', name: 'Albums' },
  { id: 'artists', name: 'Artists' },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

const ALBUM_LIST_TYPES: Partial<Record<SectionId, string>> = {
  albums: 'alphabeticalByName',
  newest: 'newest',
  frequent: 'frequent',
};

type SubsonicSourceProviderOptions = {
  providerId: string;
  /** What goes in front of an audiopath: `subsonic`, or `subsonic:<slug>` with several accounts. */
  serviceNativePrefix: string;
  label: string;
  bridge: StreamingServiceConfig;
  coverHost: string;
};

/** The library of a Subsonic server, such as Navidrome, as a source to browse and play from. */
export class SubsonicSourceProvider implements ContentProvider {
  public readonly providerId: string;
  public readonly displayLabel: string;
  private readonly prefix: string;
  private readonly serviceId: string;
  private readonly coverHost: string;
  private readonly client: SubsonicSourceClient;
  private artists: { at: number; list: Promise<SubsonicArtist[]> } | null = null;

  constructor(options: SubsonicSourceProviderOptions) {
    this.providerId = options.providerId;
    this.displayLabel = options.label || 'Subsonic';
    this.prefix = options.serviceNativePrefix;
    this.serviceId = options.bridge.id;
    this.coverHost = options.coverHost;
    this.client = new SubsonicSourceClient(options.bridge);
  }

  public get accountId(): string {
    return this.serviceId;
  }

  public getServiceAccount(): ContentServiceAccount {
    return { id: this.providerId, label: this.displayLabel, provider: SERVICE, fake: true };
  }

  public async fetchAccessToken(): Promise<string | null> {
    return null;
  }

  public async getPlaylists(offset: number, limit: number): Promise<PlaylistEntry[]> {
    const playlists = await this.fetchPlaylists();
    return playlists.slice(offset, offset + (limit || DEFAULT_PAGE)).map((playlist) => ({
      id: this.uri('playlist', playlist.id),
      name: playlist.name ?? 'Playlist',
      tracks: playlist.songCount ?? 0,
      audiopath: this.uri('playlist', playlist.id),
      coverurl: this.cover(playlist.coverArt),
    }));
  }

  public async getFolder(folderId: string, offset: number, limit: number): Promise<ContentFolder | null> {
    const start = Math.max(0, offset || 0);
    const count = limit > 0 ? limit : DEFAULT_PAGE;
    const ref = parseSourceRef(folderId);
    if (ref) {
      return this.openContainer(folderId, ref, start, count);
    }
    const node = (folderId.split(':').pop() ?? '').trim().toLowerCase();
    if (!node || node === 'root' || node === 'start') {
      const items = SECTIONS.map(({ id, name }): ContentFolderItem => ({ id, name, kind: 'folder', type: 1, items: 0 }));
      return slicedPage({ id: 'root', name: this.displayLabel, service: SERVICE, start }, items, count);
    }
    const section = SECTIONS.find(({ id }) => id === node);
    if (!section) {
      return null;
    }
    const base = { id: section.id, name: section.name, service: SERVICE, start };
    const listType = ALBUM_LIST_TYPES[section.id];
    if (listType) {
      const albums = await this.fetchAlbums(listType, start, count);
      return estimatedPage({ ...base, items: albums.map((album) => this.mapAlbum(album)) }, count);
    }
    if (section.id === 'artists') {
      const artists = await this.fetchArtists();
      return slicedPage(base, artists.map((artist) => this.mapArtist(artist)), count);
    }
    if (section.id === 'playlists') {
      const playlists = await this.fetchPlaylists();
      return slicedPage(base, playlists.map((playlist) => this.mapPlaylist(playlist)), count);
    }
    const starred = await this.client.get<{ song?: SubsonicSong[] }>('getStarred2', 'starred2');
    return slicedPage(base, (starred?.song ?? []).map((song) => this.mapSong(song)), count);
  }

  public async getTrack(trackId: string): Promise<ContentFolderItem | null> {
    const ref = parseSourceRef(trackId);
    if (ref?.kind !== 'track') {
      return null;
    }
    const song = await this.client.get<SubsonicSong>('getSong', 'song', { id: ref.id });
    return song ? this.mapSong(song) : null;
  }

  public async search(
    query: string,
    limits: Record<string, number>,
    maxLimit: number,
  ): Promise<ProviderSearchResult> {
    const asked = Object.keys(limits).length > 0;
    const countFor = (kind: SourceRefKind): number =>
      asked ? Math.min(limits[kind] ?? 0, maxLimit) : Math.min(DEFAULT_MIN_SEARCH_LIMIT, maxLimit);
    const counts = {
      track: countFor('track'),
      album: countFor('album'),
      artist: countFor('artist'),
      playlist: countFor('playlist'),
    };
    const [found, playlists] = await Promise.all([
      counts.track + counts.album + counts.artist > 0
        ? this.client.get<{ song?: SubsonicSong[]; album?: SubsonicAlbum[]; artist?: SubsonicArtist[] }>(
            'search3',
            'searchResult3',
            { query, songCount: counts.track, albumCount: counts.album, artistCount: counts.artist },
          )
        : null,
      // The API has no search for playlists; there are few enough to look through.
      counts.playlist > 0 ? this.fetchPlaylists() : [],
    ]);
    const needle = query.trim().toLowerCase();
    const result: ProviderSearchCategories = {};
    if (counts.track > 0) result.tracks = (found?.song ?? []).map((song) => this.mapSong(song));
    if (counts.album > 0) result.albums = (found?.album ?? []).map((album) => this.mapAlbum(album));
    if (counts.artist > 0) result.artists = (found?.artist ?? []).map((artist) => this.mapArtist(artist));
    if (counts.playlist > 0) {
      result.playlists = playlists
        .filter((playlist) => (playlist.name ?? '').toLowerCase().includes(needle))
        .slice(0, counts.playlist)
        .map((playlist) => this.mapPlaylist(playlist));
    }
    return { result, providerId: this.providerId, user: this.accountId };
  }

  public dispose(): void {
    this.artists = null;
  }

  private async openContainer(
    folderId: string,
    ref: { kind: SourceRefKind; id: string },
    start: number,
    count: number,
  ): Promise<ContentFolder | null> {
    const page = (name: string, items: ContentFolderItem[], coverArt?: string, artist?: string): ContentFolder => {
      const coverurl = this.cover(coverArt);
      return {
        ...slicedPage({ id: folderId, name, service: SERVICE, start }, items, count),
        ...(coverurl ? { coverurl } : {}),
        ...(artist ? { artist } : {}),
      };
    };
    if (ref.kind === 'album') {
      const album = await this.client.get<SubsonicAlbum>('getAlbum', 'album', { id: ref.id });
      return album
        ? page(albumName(album), (album.song ?? []).map((song) => this.mapSong(song)), album.coverArt, albumArtist(album))
        : null;
    }
    if (ref.kind === 'artist') {
      const artist = await this.client.get<SubsonicArtist>('getArtist', 'artist', { id: ref.id });
      return artist
        ? page(artist.name ?? 'Artist', (artist.album ?? []).map((album) => this.mapAlbum(album)), artist.coverArt)
        : null;
    }
    if (ref.kind === 'playlist') {
      const playlist = await this.client.get<SubsonicPlaylist>('getPlaylist', 'playlist', { id: ref.id });
      return playlist
        ? page(playlist.name ?? 'Playlist', (playlist.entry ?? []).map((song) => this.mapSong(song)), playlist.coverArt)
        : null;
    }
    return null;
  }

  private async fetchAlbums(type: string, offset: number, count: number): Promise<SubsonicAlbum[]> {
    const albums: SubsonicAlbum[] = [];
    while (albums.length < count) {
      const size = Math.min(count - albums.length, MAX_ALBUM_PAGE);
      const list = await this.client.get<{ album?: SubsonicAlbum[] }>('getAlbumList2', 'albumList2', {
        type,
        size,
        offset: offset + albums.length,
      });
      const got = list?.album ?? [];
      albums.push(...got);
      if (got.length < size) {
        break;
      }
    }
    return albums;
  }

  private fetchArtists(): Promise<SubsonicArtist[]> {
    if (this.artists && Date.now() - this.artists.at < ARTISTS_TTL_MS) {
      return this.artists.list;
    }
    const list = this.client
      .get<{ index?: Array<{ artist?: SubsonicArtist[] }> }>('getArtists', 'artists')
      .then((found) => (found?.index ?? []).flatMap((index) => index.artist ?? []));
    const entry = { at: Date.now(), list };
    this.artists = entry;
    // A failure is for whoever asked now, not for the next minute.
    list.catch(() => {
      if (this.artists === entry) {
        this.artists = null;
      }
    });
    return list;
  }

  private async fetchPlaylists(): Promise<SubsonicPlaylist[]> {
    const found = await this.client.get<{ playlist?: SubsonicPlaylist[] }>('getPlaylists', 'playlists');
    return found?.playlist ?? [];
  }

  private uri(kind: SourceRefKind, id: string): string {
    return `${this.prefix}:${kind}:${encodeSourceId(id)}`;
  }

  private cover(coverArt: string | undefined): string {
    return coverArt ? ROUTES.coverUrl(this.coverHost, this.serviceId, coverArt) : '';
  }

  private row(kind: SourceRefKind, id: string, name: string, coverArt: string | undefined): ContentFolderItem {
    const uri = this.uri(kind, id);
    const cover = this.cover(coverArt);
    return {
      id: uri,
      audiopath: uri,
      name,
      title: name,
      coverurl: cover,
      thumbnail: cover,
      hasCover: Boolean(cover),
      kind,
      tag: kind,
      provider: SERVICE,
    };
  }

  private mapSong(song: SubsonicSong): ContentFolderItem {
    return {
      ...this.row('track', song.id, song.title ?? 'Unknown', song.coverArt),
      artist: song.displayArtist || song.artist || '',
      album: song.album ?? '',
      duration: typeof song.duration === 'number' ? Math.round(song.duration) : undefined,
      ...catalogPlace({
        albumId: song.albumId ? this.uri('album', song.albumId) : null,
        artistId: song.artistId ? this.uri('artist', song.artistId) : null,
        albumArtist: song.displayAlbumArtist,
        track: song.track,
        disc: song.discNumber,
      }),
    };
  }

  private mapAlbum(album: SubsonicAlbum): ContentFolderItem {
    return {
      ...this.row('album', album.id, albumName(album), album.coverArt),
      artist: albumArtist(album),
      items: album.songCount,
      ...catalogPlace({ artistId: album.artistId ? this.uri('artist', album.artistId) : null }),
      ...addedAtOf(album.created),
    };
  }

  private mapArtist(artist: SubsonicArtist): ContentFolderItem {
    const name = artist.name ?? 'Unknown';
    return { ...this.row('artist', artist.id, name, artist.coverArt), artist: name, items: artist.albumCount };
  }

  private mapPlaylist(playlist: SubsonicPlaylist): ContentFolderItem {
    return {
      ...this.row('playlist', playlist.id, playlist.name ?? 'Playlist', playlist.coverArt),
      owner: playlist.owner ?? '',
      items: playlist.songCount,
    };
  }
}

/** When an album came into the server's library, from the `created` the server stamps it with. */
function addedAtOf(created: string | undefined): { addedAt?: number } {
  const time = typeof created === 'string' ? Date.parse(created) : NaN;
  return Number.isFinite(time) ? { addedAt: time } : {};
}

function albumName(album: SubsonicAlbum): string {
  return album.name ?? album.title ?? 'Unknown';
}

function albumArtist(album: SubsonicAlbum): string {
  return album.displayArtist || album.artist || '';
}
