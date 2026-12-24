import { DEFAULT_HTTP_PORT } from '@/shared/urlProxy';

/**
 * An id of the listener's own music server, in a form that is safe inside an audiopath.
 *
 * Such an id is any string the server likes: it may hold the `:` and `/` an audiopath is cut
 * on, and Navidrome's are 22 base-62 characters, exactly the shape a bare Spotify id is recognised
 * by. Base64url takes care of the first and the `id-` in front of the second. It is not the `b64_`
 * form on purpose: that one is unwrapped along the way, and the raw id would be back.
 */
const PREFIX = 'id-';

export function encodeSourceId(id: string): string {
  return `${PREFIX}${Buffer.from(id, 'utf8').toString('base64url')}`;
}

export function decodeSourceId(encoded: string): string | null {
  const match = /^id-([A-Za-z0-9_-]+)$/.exec(encoded.trim());
  return match ? Buffer.from(match[1]!, 'base64url').toString('utf8') : null;
}

export type SourceRefKind = 'track' | 'album' | 'artist' | 'playlist';

/** Read `[<service>[:<account>]:]<kind>:<encoded id>`; the raw server id comes back. */
export function parseSourceRef(value: string): { kind: SourceRefKind; id: string } | null {
  const match = /(?:^|:)(?:library-)?(track|album|artist|playlist):(id-[A-Za-z0-9_-]+)$/i.exec(value.trim());
  const id = match ? decodeSourceId(match[2]!) : null;
  return match && id ? { kind: match[1]!.toLowerCase() as SourceRefKind, id } : null;
}

export type SourceRoute = { serviceId: string; kind: 'track' | 'cover'; id: string };

/**
 * The addresses on this server that lead to one kind of source, such as `/subsonic-source/…`.
 *
 * Covers and audio are fetched from here, never from the source itself: a cover address goes out
 * to every app and renderer in the house, which may not reach the source, and the source's own
 * address can carry the account's credentials along with it.
 */
export class SourceRoutes {
  private readonly prefix: string;

  constructor(service: string) {
    this.prefix = `/${service}-source/`;
  }

  public matches(pathname: string): boolean {
    return pathname.startsWith(this.prefix);
  }

  public coverUrl(host: string, serviceId: string, coverId: string): string {
    return this.url(host, serviceId, 'cover', coverId);
  }

  public trackUrl(host: string, serviceId: string, trackId: string): string {
    return this.url(host, serviceId, 'track', trackId);
  }

  public parse(pathname: string): SourceRoute | null {
    const match = this.matches(pathname)
      ? /^([^/]+)\/(track|cover)\/(id-[A-Za-z0-9_-]+)$/.exec(pathname.slice(this.prefix.length))
      : null;
    const id = match ? decodeSourceId(match[3]!) : null;
    if (!match || !id) {
      return null;
    }
    try {
      return { serviceId: decodeURIComponent(match[1]!), kind: match[2] as SourceRoute['kind'], id };
    } catch {
      return null;
    }
  }

  private url(host: string, serviceId: string, kind: SourceRoute['kind'], id: string): string {
    return `http://${host}:${DEFAULT_HTTP_PORT}${this.prefix}${encodeURIComponent(serviceId)}/${kind}/${encodeSourceId(id)}`;
  }
}
