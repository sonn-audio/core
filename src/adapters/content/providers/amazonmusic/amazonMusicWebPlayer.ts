import { randomUUID } from 'node:crypto';
import type { AmazonRegion } from './amazonMusicRegions';

/**
 * Community playlists, as Amazon's web player finds them.
 *
 * The signed app API searches the catalogue only: it has no document type for playlists other
 * people made public. The web player does search them, on a service of its own that answers an
 * anonymous visitor — so nothing of the account is sent here, only the query. It describes a page
 * to draw rather than data, so the readers below pick the few fields that matter out of it and
 * hand them on under the names the mapper already knows.
 */

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
/** Short: a search waits for this, and the catalogue results are worth more than these. */
const SEARCH_TIMEOUT_MS = 4_000;
const PLAYLIST_TIMEOUT_MS = 15_000;
const SESSION_TTL_MS = 30 * 60_000;
const USER_HASH = JSON.stringify({ level: 'LIBRARY_MEMBER' });

type Raw = Record<string, any>;

export type CommunityPlaylist = { playlistId: string; title?: string; curatedBy?: string; image?: string };
export type CommunityTrack = {
  asin: string;
  title?: string;
  artistName?: string;
  albumName?: string;
  image?: string;
  duration?: number;
};

const text = (value: any): string | undefined => {
  const found = typeof value === 'string' ? value : value?.observer?.defaultValue?.text || value?.text;
  return typeof found === 'string' && found.trim() ? found.trim() : undefined;
};

/** `06:53` or `1:02:03` in seconds. */
function seconds(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+(:\d{1,2}){1,2}$/.test(value.trim())) return undefined;
  return value.trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

function pageOf(response: Raw): Raw {
  const page = response?.methods?.[0]?.template;
  // Errors come as HTTP 200 with a dialog to show; an empty result is a page without widgets.
  if (!page || String(page.interface ?? '').endsWith('.DialogTemplate') || !Array.isArray(page.widgets)) {
    throw new Error(`amazon web player answered no page (${text(page?.header) ?? 'unknown'})`);
  }
  return page;
}

const itemsOf = (page: Raw): Raw[] =>
  page.widgets.flatMap((widget: any) => (Array.isArray(widget?.items) ? widget.items : []));

export function readCommunityPlaylists(response: Raw): CommunityPlaylist[] {
  return itemsOf(pageOf(response)).flatMap((item) => {
    const playlistId = /^\/user-playlists\/([^/?#]+)/.exec(item?.primaryLink?.deeplink ?? '')?.[1];
    if (!playlistId) return [];
    return [
      { playlistId, title: text(item.primaryText), curatedBy: text(item.secondaryText), image: text(item.image) },
    ];
  });
}

export function readCommunityPlaylist(response: Raw): { title?: string; image?: string; tracks: CommunityTrack[] } {
  const page = pageOf(response);
  return {
    title: text(page.headerText),
    image: text(page.headerImage),
    tracks: itemsOf(page).flatMap((item) => {
      const asin = /[?&]trackAsin=([A-Z0-9]{10})/i.exec(item?.primaryLink?.deeplink ?? '')?.[1];
      if (!asin) return [];
      return [
        {
          asin,
          title: text(item.primaryText),
          artistName: text(item.secondaryText1),
          albumName: text(item.secondaryText2),
          image: text(item.image),
          duration: seconds(item.secondaryText3),
        },
      ];
    }),
  };
}

export class AmazonMusicWebPlayer {
  private session: { at: number; config: Promise<Raw> } | null = null;

  constructor(private readonly region: AmazonRegion) {}

  public async searchPlaylists(query: string): Promise<CommunityPlaylist[]> {
    return this.request(
      'searchCommunityPlaylists',
      { keyword: query },
      `/search/${encodeURIComponent(query)}/communityPlaylists`,
      readCommunityPlaylists,
      SEARCH_TIMEOUT_MS,
    );
  }

  public async playlist(id: string): Promise<ReturnType<typeof readCommunityPlaylist>> {
    return this.request(
      'showLibraryPlaylist',
      { id },
      `/user-playlists/${encodeURIComponent(id)}`,
      readCommunityPlaylist,
      PLAYLIST_TIMEOUT_MS,
    );
  }

  /** The storefront of the account: the same playlist lists other track ids in another one. */
  private get origin(): string {
    return `https://music.amazon.${this.region.tld}`;
  }

  private async request<T>(
    endpoint: string,
    body: Raw,
    page: string,
    read: (response: Raw) => T,
    timeoutMs: number,
  ): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    const reused = this.session !== null && Date.now() - this.session.at < SESSION_TTL_MS;
    try {
      return read(await this.post(endpoint, body, page, signal));
    } catch (err) {
      this.session = null;
      // Amazon does not say when a session has ended, so one that was kept gets a second chance.
      if (!reused || signal.aborted) throw err;
      return read(await this.post(endpoint, body, page, signal));
    }
  }

  private async post(endpoint: string, body: Raw, page: string, signal: AbortSignal): Promise<Raw> {
    const config = await this.config();
    const host = String(config.siteRegion || this.region.continent).toLowerCase();
    if (!/^[a-z]{2}$/.test(host)) throw new Error('amazon web player session names no region');
    return this.fetchJson(
      `https://${host}.mesk.skill.music.a2z.com/api/${endpoint}`,
      JSON.stringify({ ...body, userHash: USER_HASH, headers: JSON.stringify(this.playerHeaders(config, page)) }),
      signal,
    );
  }

  private config(): Promise<Raw> {
    if (!this.session || Date.now() - this.session.at >= SESSION_TTL_MS) {
      // Only a POST that asks for the token gets the CSRF block every later call is checked on.
      const config = this.fetchJson(
        `${this.origin}/config.json?skipToken=false&clientApplication=skyfire`,
        undefined,
        AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      );
      this.session = { at: Date.now(), config };
    }
    return this.session.config;
  }

  private async fetchJson(url: string, body: string | undefined, signal: AbortSignal): Promise<Raw> {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        Origin: this.origin,
        Referer: `${this.origin}/`,
        'Content-Type': 'text/plain;charset=UTF-8',
      },
      body,
      signal,
    });
    if (!res.ok) throw new Error(`amazon web player rejected the request (${res.status})`);
    return (await res.json()) as Raw;
  }

  /** What the player sends as headers, which this service reads from the body instead. */
  private playerHeaders(config: Raw, page: string): Record<string, string> {
    return {
      'x-amzn-authentication': JSON.stringify({
        interface: 'ClientAuthenticationInterface.v1_0.ClientTokenElement',
        accessToken: config.accessToken ?? '',
      }),
      'x-amzn-csrf': JSON.stringify({
        interface: 'CSRFInterface.v1_0.CSRFHeaderElement',
        token: config.csrf?.token ?? '',
        timestamp: String(config.csrf?.ts ?? ''),
        rndNonce: String(config.csrf?.rnd ?? ''),
      }),
      'x-amzn-device-model': 'WEBPLAYER',
      'x-amzn-device-family': 'WebPlayer',
      'x-amzn-device-width': '1920',
      'x-amzn-device-height': '1080',
      'x-amzn-device-id': String(config.deviceId ?? ''),
      'x-amzn-device-language': this.region.locale,
      'x-amzn-device-time-zone': 'UTC',
      'x-amzn-session-id': String(config.sessionId ?? ''),
      'x-amzn-request-id': randomUUID(),
      'x-amzn-timestamp': String(Date.now()),
      'x-amzn-application-version': String(config.version ?? ''),
      'x-amzn-os-version': '1.0',
      'x-amzn-user-agent': USER_AGENT,
      'x-amzn-music-domain': `music.amazon.${this.region.tld}`,
      'x-amzn-page-url': `${this.origin}${page}`,
    };
  }
}
