import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { SourceRoute, SourceRoutes } from '@/adapters/content/providers/ownServer/sourceIds';

/** Fetches what a route stands for from the source, credentials and all. */
export type SourceFetch = (options: { range: string | undefined; signal: AbortSignal }) => Promise<Response>;

/** Answer a request for a track or cover with what the source sends, ranges included. */
export async function passThrough(
  req: IncomingMessage,
  res: ServerResponse,
  routes: SourceRoutes,
  fetcherFor: (route: SourceRoute) => SourceFetch | null,
  warn: (message: string, details: Record<string, unknown>) => void,
): Promise<void> {
  const route = routes.parse((req.url ?? '').split('?')[0] ?? '');
  const fetchSource = route ? fetcherFor(route) : null;
  if (!route || !fetchSource) {
    res.writeHead(404).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }

  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const isCover = route.kind === 'cover';
  const range = !isCover && typeof req.headers.range === 'string' ? req.headers.range : undefined;
  let upstream: Response;
  try {
    upstream = await fetchSource({ range, signal: abort.signal });
  } catch (error) {
    if (!abort.signal.aborted) {
      warn('fetch failed', { serviceId: route.serviceId, kind: route.kind, message: messageOf(error) });
      res.writeHead(isCover ? 404 : 502).end();
    }
    return;
  }

  const headers: Record<string, string> = {};
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name);
    // fetch has already undone any compression, so a compressed length would be wrong.
    if (value && !(name === 'content-length' && upstream.headers.get('content-encoding'))) {
      headers[name] = value;
    }
  }
  headers['cache-control'] = isCover && upstream.ok ? 'public, max-age=86400' : 'no-cache';
  res.writeHead(upstream.status, headers);
  if (req.method === 'HEAD' || !upstream.body) {
    abort.abort();
    res.end();
    return;
  }
  try {
    await pipeline(Readable.fromWeb(upstream.body as WebReadableStream), res);
  } catch (error) {
    // The headers are out, so the broken connection itself is what tells the reader.
    if (!abort.signal.aborted) {
      warn('read broke off', { serviceId: route.serviceId, message: messageOf(error) });
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
