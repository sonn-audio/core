import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/*
 * Radio servers (Shoutcast, Icecast and their like) are known for replies that bend the
 * HTTP rules, such as a status line that ends in a bare `\n`. The global `fetch` (undici)
 * refuses those outright and has no switch to relax it; `node:http` has one,
 * `insecureHTTPParser`. So: ask with `fetch` as always, and only when it fails to parse
 * the reply, ask again through `node:http` with the lenient parser.
 *
 * The usual worry with lenient parsing is request smuggling, which matters for servers
 * that pass requests on to others. Here we only read a stream, so it does not apply.
 */

const MAX_REDIRECTS = 10;

export interface StreamFetchInit {
  headers?: Record<string, string>;
  redirect?: 'follow';
}

export async function fetchStream(target: string, init: StreamFetchInit = {}): Promise<Response> {
  try {
    return await fetch(target, { headers: init.headers, redirect: 'follow' });
  } catch (error) {
    if (!isParseError(error)) {
      throw error;
    }
    return lenientGet(target, init.headers ?? {});
  }
}

/** True when `fetch` failed because it could not parse the reply (llhttp's `HPE_*` codes). */
export function isParseError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('HPE_')) {
      return true;
    }
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && message.includes('does not match the HTTP/1.1 protocol')) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

async function lenientGet(target: string, headers: Record<string, string>): Promise<Response> {
  let url = new URL(target);
  for (let hop = 0; ; hop += 1) {
    const reply = await request(url, headers);
    const location = reply.headers.location;
    const status = reply.statusCode ?? 0;
    if (status >= 300 && status < 400 && typeof location === 'string' && hop < MAX_REDIRECTS) {
      reply.resume(); // a redirect's body is never read; let the socket go
      url = new URL(location, url);
      continue;
    }
    return toResponse(reply, url.href);
  }
}

function request(url: URL, headers: Record<string, string>): Promise<http.IncomingMessage> {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.get(url, { headers, insecureHTTPParser: true }, resolve);
    req.on('error', reject);
  });
}

function toResponse(reply: http.IncomingMessage, url: string): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(reply.headers)) {
    if (Array.isArray(value)) {
      for (const one of value) headers.append(name, one);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const raw = reply.statusCode ?? 502;
  // `Response` only takes 200 to 599, and no body with 204, 205 or 304.
  const status = raw >= 200 && raw <= 599 ? raw : 502;
  const bodyless = status === 204 || status === 205 || status === 304;
  if (bodyless) {
    reply.resume();
  }
  const body = bodyless ? null : (Readable.toWeb(reply) as unknown as ReadableStream<Uint8Array>);
  const response = new Response(body, { status, statusText: reply.statusMessage, headers });
  // The proxy resolves playlist entries against `response.url`; a built Response has none.
  Object.defineProperty(response, 'url', { value: url });
  return response;
}
