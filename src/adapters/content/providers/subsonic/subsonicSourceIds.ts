import { DEFAULT_HTTP_PORT } from '@/shared/urlProxy';

/**
 * A server's own id, in a form that is safe inside an audiopath.
 *
 * A Subsonic id is any string the server likes: it may hold the `:` and `/` an audiopath is cut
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

export const SOURCE_ROUTE_PREFIX = '/subsonic-source/';

function sourceUrl(host: string, serviceId: string, kind: 'track' | 'cover', id: string): string {
  return `http://${host}:${DEFAULT_HTTP_PORT}${SOURCE_ROUTE_PREFIX}${encodeURIComponent(serviceId)}/${kind}/${encodeSourceId(id)}`;
}

/**
 * Where a cover is fetched: from this server, never from the source itself.
 *
 * A cover address goes out to every app and renderer in the house, and the source's own would
 * carry the account's credentials along with it.
 */
export function coverUrlFor(host: string, serviceId: string, coverId: string): string {
  return sourceUrl(host, serviceId, 'cover', coverId);
}

export function trackUrlFor(host: string, serviceId: string, trackId: string): string {
  return sourceUrl(host, serviceId, 'track', trackId);
}

export function parseSourceRoute(
  pathname: string,
): { serviceId: string; kind: 'track' | 'cover'; id: string } | null {
  const match = /^\/subsonic-source\/([^/]+)\/(track|cover)\/(id-[A-Za-z0-9_-]+)$/.exec(pathname);
  const id = match ? decodeSourceId(match[3]!) : null;
  if (!match || !id) {
    return null;
  }
  try {
    return { serviceId: decodeURIComponent(match[1]!), kind: match[2] as 'track' | 'cover', id };
  } catch {
    return null;
  }
}
