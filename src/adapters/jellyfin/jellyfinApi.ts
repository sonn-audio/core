import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import { dataDir } from '@/shared/paths';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentPort } from '@/ports/ContentPort';
import type { EnginePort } from '@/ports/EnginePort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { OutsideTracks } from '@/application/playback/outsideTracks';
import { plainAddress, type OutsideClient, type OutsideListeners } from '@/application/playback/outsideListeners';
import { JellyfinAccounts, type Account } from '@/adapters/jellyfin/jellyfinAccounts';
import { HttpFault, JellyfinLibrary, guidOf, numberOf, page, type Json } from '@/adapters/jellyfin/jellyfinLibrary';
import { SubsonicStreamHandler } from '@/adapters/subsonic/subsonicStreamHandler';
import { SubsonicError } from '@/adapters/subsonic/subsonicResponse';
import { decodeEntityId } from '@/adapters/subsonic/subsonicIds';

/** Where this answers; part of the address a user types into the app. */
export const JELLYFIN_ACCESS_PATH = '/jellyfin';
/** The Jellyfin whose API this follows. Apps refuse a server they find too old. */
const SERVER_VERSION = '10.10.7';
const MAX_BODY_BYTES = 256 * 1024;
const COVER_TIMEOUT_MS = 15_000;

type Request = {
  method: string;
  /** The path under {@link JELLYFIN_ACCESS_PATH}: as asked, and in lower case to compare with. */
  path: string[];
  route: string[];
  /** By name in lower case: every app has its own way of writing them. */
  query: Map<string, string>;
  req: IncomingMessage;
  res: ServerResponse;
};

/**
 * As much of a Jellyfin server as a music app needs: sign in, browse, search and play, with
 * favourites and what was played kept per account.
 *
 * The audio, the ids and the catalogue are those of the Subsonic API; only the form differs. Off
 * until switched on, and then for the same accounts.
 */
export class JellyfinApi {
  private readonly log = createLogger('Jellyfin', 'Api');
  private readonly library: JellyfinLibrary;
  private readonly stream: SubsonicStreamHandler;
  private readonly accounts: JellyfinAccounts;
  private readonly serverId: string;

  constructor(
    private readonly config: ConfigPort,
    private readonly contentManager: ContentManager,
    private readonly content: ContentPort,
    engine: EnginePort,
    private readonly listeners?: OutsideListeners,
    tracks?: OutsideTracks,
    accounts?: JellyfinAccounts,
  ) {
    this.serverId = guidOf(`sonn:${config.getConfig().system?.audioserver?.macId ?? ''}`);
    this.accounts = accounts ?? new JellyfinAccounts(config, dataDir('jellyfin-access.json'));
    this.library = new JellyfinLibrary(config, contentManager, content, this.accounts, this.serverId);
    this.stream = new SubsonicStreamHandler(engine, content, tracks);
  }

  public matches(pathname: string): boolean {
    return (
      this.config.getConfig().content.jellyfinAccess?.enabled === true &&
      (pathname === JELLYFIN_ACCESS_PATH || pathname.startsWith(`${JELLYFIN_ACCESS_PATH}/`))
    );
  }

  public async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = pathname.slice(JELLYFIN_ACCESS_PATH.length).split('/').filter(Boolean).map(decodeSegment);
    const query = new Map<string, string>();
    for (const [key, value] of new URL(req.url ?? '/', 'http://x').searchParams) {
      query.set(key.toLowerCase(), value);
    }
    try {
      await this.dispatch({ method, path, route: path.map((part) => part.toLowerCase()), query, req, res });
    } catch (error) {
      const status = error instanceof HttpFault ? error.status : error instanceof SubsonicError ? 503 : 500;
      const message = error instanceof Error ? error.message : String(error);
      // The path only: an address can carry the token.
      const asked = { method, path: `/${path.join('/')}`.slice(0, 160), status, message };
      if (status === 500) {
        this.log.warn('request failed', asked);
      } else {
        this.log.debug('not answered', asked);
      }
      if (!res.headersSent) {
        sendJson(res, { Message: status === 500 ? 'Something went wrong' : message }, status);
      } else {
        res.destroy();
      }
    }
  }

  private async dispatch(asked: Request): Promise<void> {
    const { method, path, route, query, req, res } = asked;
    if (await this.beforeSignIn(asked)) {
      return;
    }
    const token = tokenOf(req, query);
    const account = await this.accounts.accountFor(token);
    if (!account) {
      throw new HttpFault(401, 'not signed in');
    }
    const [first, second, third] = route;

    if (first === 'sessions' && method === 'POST') {
      if (second === 'logout') {
        this.accounts.signOut(token);
      } else if (second === 'playing') {
        await this.notePlaying(asked, account, third);
      }
      return sendEmpty(res);
    }
    if (route.join('/') === 'system/endpoint') {
      return sendJson(res, { IsLocal: true, IsInNetwork: true });
    }
    if (first === 'users' && route.length === 2) {
      return sendJson(res, this.user(account));
    }

    // `/Users/<id>/Items/…` is the older spelling of `/Items/…`.
    const older = first === 'users' ? 2 : 0;
    const [what, , part] = route.slice(older);
    const id = path[older + 1] ?? '';
    const depth = route.length - older;
    const send = (body: Json | Json[] | { Items: Json[] }): void => {
      this.addUse(body, account);
      sendJson(res, body);
    };

    if (what === 'favoriteitems' || what === 'userfavoriteitems') {
      const known = decodeEntityId(id);
      if (!known) {
        throw new HttpFault(404, 'no such item');
      }
      if (known.kind === 'song') {
        this.library.ownerOf(known.audiopath);
      }
      this.accounts.setFavorite(account, id, method !== 'DELETE');
      return sendJson(res, this.userData(id, account));
    }
    if (what === 'playlists' && part === 'users') {
      return sendJson(res, path[3] ? { UserId: account.userId, CanEdit: false } : []);
    }
    if (what === 'items' && part === 'playbackinfo') {
      const item = await this.library.itemById(id);
      return sendJson(res, { MediaSources: item.MediaSources ?? [], PlaySessionId: randomBytes(16).toString('hex') });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      throw new HttpFault(404, 'not known here');
    }

    const limit = numberOf(query.get('limit'), 50);
    switch (what) {
      case 'views':
      case 'userviews':
        return send(page(await this.library.filledViews(), 0));
      case 'genres':
      case 'musicgenres':
        return send(page([], 0));
      case 'artists':
        if (depth === 1 || route[older + 1] === 'albumartists') {
          return send(await this.library.items(query, account, 'MusicArtist'));
        }
        break;
      case 'playlists':
        if (part === 'items') {
          query.set('parentid', id);
          return send(await this.library.items(query, account, 'Audio'));
        }
        break;
      case 'audio':
        if (/^(?:stream|universal)(?:\.\w+)?$/.test(part ?? '')) {
          return this.play(asked, account, id, false);
        }
        break;
      case 'items':
        if (depth === 1) {
          return send(await this.library.items(query, account));
        }
        if (depth === 2 && route[older + 1] === 'latest') {
          return send((await this.library.items(query, account, 'MusicAlbum')).Items);
        }
        if (depth === 2) {
          return send(await this.library.itemById(id));
        }
        if (part === 'file' || part === 'download') {
          return this.play(asked, account, id, part === 'download');
        }
        break;
    }
    if (part === 'instantmix') {
      return send(await this.library.mix(id, limit));
    }
    if (part === 'similar') {
      return send(decodeEntityId(id)?.kind === 'album' ? await this.library.similarAlbums(id, limit) : page([], 0));
    }
    throw new HttpFault(404, 'not known here');
  }

  /** What an app asks before it has an account, pictures included. True when this was one. */
  private async beforeSignIn({ method, path, route, req, res }: Request): Promise<boolean> {
    switch (route.join('/')) {
      case 'system/info/public':
        sendJson(res, {
          Id: this.serverId,
          ServerName: this.config.getConfig().system?.audioserver?.name || 'Sonn',
          Version: SERVER_VERSION,
          ProductName: 'Jellyfin Server',
          OperatingSystem: '',
          StartupWizardCompleted: true,
        });
        return true;
      case 'system/ping':
        sendJson(res, 'Jellyfin Server');
        return true;
      case 'users/public':
        sendJson(res, []);
        return true;
      case 'quickconnect/enabled':
        sendJson(res, false);
        return true;
      case 'branding/configuration':
        sendJson(res, {});
        return true;
      case 'users/authenticatebyname':
        if (method !== 'POST') {
          return false;
        }
        await this.signIn(req, res);
        return true;
    }
    if (route[0] === 'items' && route[2] === 'images') {
      // Jellyfin hands pictures to whoever knows the id, and apps count on that.
      await this.sendCover(res, path[1] ?? '');
      return true;
    }
    return false;
  }

  // ── Accounts ──────────────────────────────────────────────────────────────

  private async signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const name = typeof body.Username === 'string' ? body.Username.trim() : '';
    const password = typeof body.Pw === 'string' ? body.Pw : '';
    const { client } = appOf(req);
    const signedIn = name && password ? await this.accounts.signIn(name, password, client) : null;
    if (!signedIn) {
      throw new HttpFault(401, 'Wrong user name or password');
    }
    const { token, account } = signedIn;
    sendJson(res, {
      User: this.user(account),
      SessionInfo: {
        Id: guidOf(token),
        UserId: account.userId,
        UserName: account.name,
        Client: client,
        LastActivityDate: new Date().toISOString(),
        IsActive: true,
        SupportsMediaControl: false,
        SupportsRemoteControl: false,
        HasCustomDeviceName: false,
        ServerId: this.serverId,
      },
      AccessToken: token,
      ServerId: this.serverId,
    });
  }

  private user({ userId, name }: Account): Json {
    return {
      Id: userId,
      Name: name,
      ServerId: this.serverId,
      HasPassword: true,
      HasConfiguredPassword: true,
      HasConfiguredEasyPassword: false,
      EnableAutoLogin: false,
      // Apps read these two whole or not at all, so every field Jellyfin always sends is here.
      Configuration: {
        PlayDefaultAudioTrack: true, DisplayMissingEpisodes: false, SubtitleMode: 'Default',
        DisplayCollectionsView: false, EnableLocalPassword: false, HidePlayedInLatest: false,
        RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true,
        GroupedFolders: [], OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [],
      },
      Policy: {
        IsAdministrator: false, IsHidden: true, IsDisabled: false, EnableUserPreferenceAccess: false,
        EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false, EnableRemoteAccess: true,
        EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
        EnableAudioPlaybackTranscoding: false, EnableVideoPlaybackTranscoding: false,
        EnablePlaybackRemuxing: false, EnableContentDeletion: false, EnableContentDownloading: true,
        EnableSyncTranscoding: false, EnableMediaConversion: false, EnableAllDevices: true,
        EnableAllChannels: false, EnableAllFolders: true, InvalidLoginAttemptCount: 0,
        EnablePublicSharing: false, RemoteClientBitrateLimit: 0, SyncPlayAccess: 'None',
        AuthenticationProviderId: 'sonn', PasswordResetProviderId: 'sonn',
      },
    };
  }

  /** Put on every item what this account did with it. */
  private addUse(body: Json | Json[] | { Items: Json[] }, account: Account): void {
    const items = Array.isArray(body) ? body : Array.isArray(body.Items) ? (body.Items as Json[]) : [body as Json];
    for (const item of items) {
      item.UserData = this.userData(String(item.Id), account);
    }
  }

  private userData(id: string, account: Account): Json {
    const { favorite, playCount, playedAt } = this.accounts.useOf(account, id);
    return {
      PlaybackPositionTicks: 0,
      PlayCount: playCount,
      IsFavorite: favorite,
      Played: playCount > 0,
      ...(playedAt ? { LastPlayedDate: new Date(playedAt).toISOString() } : {}),
      Key: id,
      ItemId: id,
    };
  }

  // ── Playing ───────────────────────────────────────────────────────────────

  private async play({ req, res }: Request, account: Account, id: string, download: boolean): Promise<void> {
    const ref = decodeEntityId(id);
    if (ref?.kind !== 'song') {
      throw new HttpFault(404, 'not a track');
    }
    const { audiopath } = ref;
    this.library.ownerOf(audiopath);
    const served = await this.stream.serve(req, res, audiopath, {
      download,
      estimateLength: true,
      listen: download
        ? undefined
        : (delivery) => {
            const heard = this.listeners?.begin(
              clientOf(req, account),
              { audiopath, provider: this.content.providerForAudiopath(audiopath) },
              delivery,
            );
            void this.describe(audiopath).then((track) => heard?.describe(track));
            return heard?.end;
          },
    });
    if (!served) {
      throw new HttpFault(404, 'This track cannot be played');
    }
  }

  /** The app says what it plays: once when it starts, then every so often, and when it stops. */
  private async notePlaying({ req }: Request, account: Account, moment: string | undefined): Promise<void> {
    const { ItemId: id } = await readJsonBody(req);
    const ref = typeof id === 'string' && moment !== 'stopped' ? decodeEntityId(id) : null;
    if (ref?.kind !== 'song') {
      return;
    }
    const { audiopath } = ref;
    this.library.ownerOf(audiopath);
    if (moment === undefined) {
      this.accounts.notePlayed(account, id as string);
    }
    const track = await this.describe(audiopath);
    this.listeners?.report(clientOf(req, account), {
      audiopath,
      provider: this.content.providerForAudiopath(audiopath),
      ...track,
    });
  }

  private async describe(
    audiopath: string,
  ): Promise<{ title?: string; artist?: string; album?: string; coverurl?: string; duration?: number }> {
    const meta = await this.contentManager.resolveMetadata(audiopath).catch(() => null);
    return meta
      ? { title: meta.title, artist: meta.artist, album: meta.album, coverurl: meta.coverurl, duration: meta.duration }
      : {};
  }

  private async sendCover(res: ServerResponse, id: string): Promise<void> {
    const url = await this.library.coverUrl(id);
    const upstream = url ? await fetch(url, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) }).catch(() => null) : null;
    if (!upstream?.ok) {
      throw new HttpFault(404, 'no picture');
    }
    const picture = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') ?? 'image/jpeg',
      'Content-Length': picture.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(picture);
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function authorizationOf(req: IncomingMessage): string {
  return String(req.headers.authorization ?? req.headers['x-emby-authorization'] ?? '');
}

/** The token, from the header or from the address: a player cannot always send a header. */
function tokenOf(req: IncomingMessage, query: Map<string, string>): string | undefined {
  const inHeader = /\bToken="?([^",\s]+)"?/i.exec(authorizationOf(req))?.[1] ?? req.headers['x-emby-token'];
  return (typeof inHeader === 'string' && inHeader) || query.get('apikey') || query.get('api_key');
}

/** What the app calls itself. A player that fetches the audio sends no such header, only its agent. */
function appOf(req: IncomingMessage): { client: string } {
  const name = /\bClient="([^"]+)"/i.exec(authorizationOf(req))?.[1];
  return { client: name ? decodeSegment(name).slice(0, 60) : 'Jellyfin app' };
}

function clientOf(req: IncomingMessage, account: Account): OutsideClient {
  return {
    via: 'jellyfin',
    // The same for the app and for its player, or one phone would be listed as two.
    client: 'Jellyfin app',
    user: account.name,
    address: plainAddress(req.socket?.remoteAddress),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpFault(413, 'request too large');
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return body && typeof body === 'object' ? (body as Json) : {};
  } catch {
    throw new HttpFault(400, 'not valid JSON');
  }
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** No body at all: apps stumble over one where Jellyfin sends none. */
function sendEmpty(res: ServerResponse): void {
  res.writeHead(204).end();
}
