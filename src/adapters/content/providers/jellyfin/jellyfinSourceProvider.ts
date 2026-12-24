import { coverOf, ticksToSeconds, type JellyfinItem, type QueryResult } from '@sonn-audio/node-jellyfin';
import type { ContentFolder, ContentFolderItem, ContentServiceAccount, PlaylistEntry } from '@/ports/ContentTypes';
import type { StreamingServiceConfig } from '@/domain/config/types';
import type { ContentProvider, ProviderSearchCategories, ProviderSearchResult } from '@/adapters/content/ContentProvider';
import { knownPage, slicedPage } from '@/adapters/content/folderPage';
import { catalogPlace } from '@/adapters/content/providers/catalogPlace';
import { DEFAULT_MIN_SEARCH_LIMIT } from '@/adapters/content/utils/searchLimits';
import { JellyfinSourceClient } from '@/adapters/content/providers/jellyfin/jellyfinSourceClient';
import {
  SourceRoutes,
  encodeSourceId,
  parseSourceRef,
  type SourceRefKind,
} from '@/adapters/content/providers/ownServer/sourceIds';

const SERVICE = 'jellyfin';
const ROUTES = new SourceRoutes(SERVICE);
const DEFAULT_PAGE = 50;

const SECTIONS = [
  { id: 'newest', name: 'Recently Added' },
  { id: 'playlists', name: 'Playlists' },
  { id: 'favorites', name: 'Favourites' },
  { id: 'albums', name: 'Albums' },
  { id: 'artists', name: 'Artists' },
  // Jellyfin makes no album of files that lie loose in a library, so this is where those are.
  { id: 'tracks', name: 'Tracks' },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];
type Page = { start: number; limit: number };

type JellyfinSourceProviderOptions = {
  providerId: string;
  /** What goes in front of an audiopath: `jellyfin`, or `jellyfin:<slug>` with several accounts. */
  serviceNativePrefix: string;
  label: string;
  bridge: StreamingServiceConfig;
  coverHost: string;
};

/** The music on a Jellyfin server as a source to browse and play from. */
export class JellyfinSourceProvider implements ContentProvider {
  public readonly providerId: string;
  public readonly displayLabel: string;
  private readonly prefix: string;
  private readonly serviceId: string;
  private readonly coverHost: string;
  private readonly source: JellyfinSourceClient;

  constructor(options: JellyfinSourceProviderOptions) {
    this.providerId = options.providerId;
    this.displayLabel = options.label || 'Jellyfin';
    this.prefix = options.serviceNativePrefix;
    this.serviceId = options.bridge.id;
    this.coverHost = options.coverHost;
    this.source = new JellyfinSourceClient(options.bridge);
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
    const found = await this.fetchSection('playlists', { start: Math.max(0, offset || 0), limit: limit || DEFAULT_PAGE });
    return found.Items.map((playlist) => {
      const uri = this.uri('playlist', playlist.Id);
      return {
        id: uri,
        name: playlist.Name,
        tracks: playlist.ChildCount ?? 0,
        audiopath: uri,
        coverurl: this.cover(playlist),
      };
    });
  }

  public async getFolder(folderId: string, offset: number, limit: number): Promise<ContentFolder | null> {
    const page = { start: Math.max(0, offset || 0), limit: limit > 0 ? limit : DEFAULT_PAGE };
    const ref = parseSourceRef(folderId);
    if (ref) {
      return this.openContainer(folderId, ref, page);
    }
    const node = (folderId.split(':').pop() ?? '').trim().toLowerCase();
    if (!node || node === 'root' || node === 'start') {
      const items = SECTIONS.map(({ id, name }): ContentFolderItem => ({ id, name, kind: 'folder', type: 1, items: 0 }));
      return slicedPage({ id: 'root', name: this.displayLabel, service: SERVICE, start: page.start }, items, page.limit);
    }
    const section = SECTIONS.find(({ id }) => id === node);
    if (!section) {
      return null;
    }
    const found = await this.fetchSection(section.id, page);
    return knownPage(
      { id: section.id, name: section.name, service: SERVICE, start: page.start, items: this.mapItems(found.Items) },
      found.TotalRecordCount,
    );
  }

  public async getTrack(trackId: string): Promise<ContentFolderItem | null> {
    const ref = parseSourceRef(trackId);
    if (ref?.kind !== 'track') {
      return null;
    }
    const track = await this.source.ask((client) => client.item(ref.id));
    return track?.Type === 'Audio' ? this.mapTrack(track) : null;
  }

  public async search(
    query: string,
    limits: Record<string, number>,
    maxLimit: number,
  ): Promise<ProviderSearchResult> {
    const asked = Object.keys(limits).length > 0;
    const find = async (
      kind: SourceRefKind,
      list: 'tracks' | 'albums' | 'artists' | 'playlists',
    ): Promise<ContentFolderItem[] | undefined> => {
      const limit = Math.min(asked ? limits[kind] ?? 0 : DEFAULT_MIN_SEARCH_LIMIT, maxLimit);
      if (limit <= 0) {
        return undefined;
      }
      const found = await this.source.ask((client) => client[list]({ search: query, limit }));
      return this.mapItems(found.Items);
    };
    const [tracks, albums, artists, playlists] = await Promise.all([
      find('track', 'tracks'),
      find('album', 'albums'),
      find('artist', 'artists'),
      find('playlist', 'playlists'),
    ]);
    const result: ProviderSearchCategories = {
      ...(tracks ? { tracks } : {}),
      ...(albums ? { albums } : {}),
      ...(artists ? { artists } : {}),
      ...(playlists ? { playlists } : {}),
    };
    return { result, providerId: this.providerId, user: this.accountId };
  }

  public dispose(): void {
    // Nothing is kept between calls.
  }

  private fetchSection(section: SectionId, page: Page): Promise<QueryResult<JellyfinItem>> {
    return this.source.ask((client) => {
      switch (section) {
        case 'newest':
          return client.albums({ ...page, sortBy: 'DateCreated', descending: true });
        case 'favorites':
          return client.tracks({ ...page, favorites: true });
        default:
          return client[section](page);
      }
    });
  }

  private async openContainer(
    folderId: string,
    ref: { kind: SourceRefKind; id: string },
    page: Page,
  ): Promise<ContentFolder | null> {
    if (ref.kind === 'track') {
      return null;
    }
    const [container, children] = await this.source.ask((client) =>
      Promise.all([
        client.item(ref.id),
        ref.kind === 'album'
          ? client.albumTracks(ref.id, page)
          : ref.kind === 'artist'
            ? client.artistAlbums(ref.id, page)
            : client.playlistItems(ref.id, page),
      ]),
    );
    if (!container || !children) {
      return null;
    }
    const coverurl = this.cover(container);
    const artist = ref.kind === 'album' ? artistOf(container) : '';
    return {
      ...knownPage(
        {
          id: folderId,
          name: container.Name,
          service: SERVICE,
          start: page.start,
          items: this.mapItems(children.Items),
        },
        children.TotalRecordCount,
      ),
      ...(coverurl ? { coverurl } : {}),
      ...(artist ? { artist } : {}),
    };
  }

  private uri(kind: SourceRefKind, id: string): string {
    return `${this.prefix}:${kind}:${encodeSourceId(id)}`;
  }

  /** The tag goes along, so a picture that was replaced gets a new address. */
  private cover(item: JellyfinItem): string {
    const cover = coverOf(item);
    return cover ? ROUTES.coverUrl(this.coverHost, this.serviceId, `${cover.itemId}/${cover.tag}`) : '';
  }

  /** Items as rows. What is not music, such as a film in a playlist, is left out. */
  private mapItems(items: JellyfinItem[]): ContentFolderItem[] {
    return items.flatMap((item) => {
      switch (item.Type) {
        case 'Audio':
          return [this.mapTrack(item)];
        case 'MusicAlbum':
          return [{ ...this.row('album', item), artist: artistOf(item), items: item.ChildCount, ...this.placeOf(item) }];
        case 'MusicArtist':
          return [{ ...this.row('artist', item), artist: item.Name }];
        case 'Playlist':
          return [{ ...this.row('playlist', item), owner: '', items: item.ChildCount }];
        default:
          return [];
      }
    });
  }

  private mapTrack(track: JellyfinItem): ContentFolderItem {
    const seconds = ticksToSeconds(track.RunTimeTicks);
    return {
      ...this.row('track', track),
      artist: track.Artists?.join(', ') || track.AlbumArtist || '',
      album: track.Album ?? '',
      duration: seconds === undefined ? undefined : Math.round(seconds),
      ...this.placeOf(track),
    };
  }

  private placeOf(item: JellyfinItem): ReturnType<typeof catalogPlace> {
    const artistId = (item.Type === 'Audio' ? item.ArtistItems : item.AlbumArtists)?.[0]?.Id;
    return catalogPlace({
      albumId: item.AlbumId ? this.uri('album', item.AlbumId) : null,
      artistId: artistId ? this.uri('artist', artistId) : null,
      ...(item.Type === 'Audio'
        ? { albumArtist: item.AlbumArtist, track: item.IndexNumber, disc: item.ParentIndexNumber }
        : {}),
    });
  }

  private row(kind: SourceRefKind, item: JellyfinItem): ContentFolderItem {
    const uri = this.uri(kind, item.Id);
    const cover = this.cover(item);
    return {
      id: uri,
      audiopath: uri,
      name: item.Name,
      title: item.Name,
      coverurl: cover,
      thumbnail: cover,
      hasCover: Boolean(cover),
      kind,
      tag: kind,
      provider: SERVICE,
    };
  }
}

function artistOf(album: JellyfinItem): string {
  return album.AlbumArtist || album.AlbumArtists?.map(({ Name }) => Name).join(', ') || '';
}
