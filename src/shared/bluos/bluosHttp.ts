/**
 * The HTTP exchange shared by the BluOS read and command clients: one GET to the player, bounded
 * in time and size, never redirected elsewhere. What may be requested is decided by each client;
 * this module only carries a request it is handed.
 */

export const BLUOS_DEFAULT_PORT = 11000;

/** How long a plain (not long-polling) request may take. */
export const BLUOS_DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** Replies are a few KB; refuse anything absurd rather than buffering it. */
export const BLUOS_MAX_REPLY_BYTES = 2 * 1024 * 1024;

/** A request a client will not send; nothing left the machine. */
export class BluOsRequestRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsRequestRefusedError';
  }
}

export class BluOsHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'BluOsHttpError';
  }
}

/** No answer at all: the connection was refused, reset or could not be made. */
export class BluOsNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsNetworkError';
  }
}

export class BluOsTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsTimeoutError';
  }
}

/** The caller cancelled the request; not a failure of the player. */
export class BluOsAbortedError extends Error {
  constructor() {
    super('request aborted');
    this.name = 'BluOsAbortedError';
  }
}

export type BluOsRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type BluOsHttpOptions = BluOsRequestOptions & {
  timeoutMs: number;
  fetchImpl: typeof fetch;
};

/** A host name or an IPv4 address. */
const HOST_NAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/i;
/** An IPv6 address: at least two colons, so that a host typed with its port is not taken for one. */
const IPV6_ADDRESS = /^[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*$/i;

/**
 * `http://host:port`, with an IPv6 address bracketed. Throws `RangeError` for anything but a bare
 * host name or address (a host typed with its port, a URL, a path) and for a port out of range.
 */
export function bluOsOrigin(rawHost: string, rawPort: number | undefined): string {
  const host = typeof rawHost === 'string' ? rawHost.trim().replace(/^\[(.*)\]$/, '$1') : '';
  const ipv6 = IPV6_ADDRESS.test(host);
  if (!ipv6 && !HOST_NAME.test(host)) {
    throw new RangeError('invalid BluOS host: a host name or an IP address, with the port given apart');
  }
  const port = rawPort ?? BLUOS_DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`invalid BluOS port: ${String(rawPort)}`);
  }
  const origin = `http://${ipv6 ? `[${host}]` : host}:${port}`;
  if (!URL.canParse(origin)) {
    throw new RangeError('invalid BluOS host: a host name or an IP address, with the port given apart');
  }
  return origin;
}

/** `path` with `params` as its query, as sent: `/Volume?level=30`. */
export function bluOsRequestTarget(path: string, params: Readonly<Record<string, string>>): string {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
}

export type BluOsTransportOptions = {
  host: string;
  port?: number;
  requestTimeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
};

/**
 * One player's address and how a request reaches it, for the read and the command client alike.
 * What may be sent is theirs to decide; this only sends it.
 */
export class BluOsTransport {
  public readonly origin: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BluOsTransportOptions) {
    this.origin = bluOsOrigin(options.host, options.port);
    this.requestTimeoutMs = options.requestTimeoutMs ?? BLUOS_DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** GET `target` (path and query) on the player; the body of its 200 reply. */
  public get(target: string, options: BluOsRequestOptions = {}): Promise<string> {
    return fetchBluOsText(new URL(target, this.origin), {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }
}

/** One GET; resolves with the body of a 200 reply, rejects with one of the errors above otherwise. */
export async function fetchBluOsText(url: URL, options: BluOsHttpOptions): Promise<string> {
  if (options.signal?.aborted) {
    throw new BluOsAbortedError();
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  try {
    const response = await options.fetchImpl(url, {
      method: 'GET',
      signal,
      // A request must stay a request to this player: a redirect elsewhere is not followed.
      redirect: 'error',
      headers: { Accept: 'text/xml, application/xml' },
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new BluOsHttpError(`${url.pathname} answered HTTP ${response.status}`, response.status);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > BLUOS_MAX_REPLY_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new BluOsHttpError(`${url.pathname} reply too large (${declared} bytes)`, response.status);
    }
    return await readBoundedText(response, url.pathname);
  } catch (err) {
    if (options.signal?.aborted) {
      throw new BluOsAbortedError();
    }
    if (timeout.signal.aborted) {
      throw new BluOsTimeoutError(`${url.pathname} timed out after ${options.timeoutMs} ms`);
    }
    if (err instanceof BluOsHttpError) {
      throw err;
    }
    // fetch's own error names no request, and its cause names the player's address: only the
    // path and the error code are kept.
    const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    throw new BluOsNetworkError(`${url.pathname} failed (${typeof code === 'string' ? code : 'network error'})`);
  } finally {
    clearTimeout(timer);
  }
}

/** The body as text, cancelled as soon as it passes the size limit (a chunked reply declares none). */
async function readBoundedText(response: Response, path: string): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BLUOS_MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BluOsHttpError(`${path} reply too large`, response.status);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
