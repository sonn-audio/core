import { createHash, randomBytes } from 'node:crypto';
import type { StreamingServiceConfig } from '@/domain/config/types';
import { SUBSONIC_SERVER_TYPE } from '@/adapters/subsonic/subsonicResponse';
import {
  ProviderUnavailableError,
  unavailableReasonFor,
  type ProviderUnavailableReason,
} from '@/adapters/content/providerUnavailable';

/** The API level asked for; every server still in use speaks it. */
const API_VERSION = '1.16.1';
const CLIENT_NAME = 'sonn';
const REQUEST_TIMEOUT_MS = 15_000;

const ERROR_WRONG_CREDENTIALS = 40;
const ERROR_TOKEN_AUTH_UNSUPPORTED = 41;
const ERROR_NOT_AUTHORIZED = 50;
const ERROR_NOT_FOUND = 70;

export type SubsonicParams = Record<string, string | number | undefined>;

export type SubsonicSong = {
  id: string;
  title?: string;
  album?: string;
  albumId?: string;
  artist?: string;
  artistId?: string;
  displayArtist?: string;
  displayAlbumArtist?: string;
  track?: number;
  discNumber?: number;
  coverArt?: string;
  duration?: number;
  suffix?: string;
  samplingRate?: number;
  bitDepth?: number;
  channelCount?: number;
};

export type SubsonicAlbum = {
  id: string;
  name?: string;
  title?: string;
  artist?: string;
  artistId?: string;
  displayArtist?: string;
  coverArt?: string;
  songCount?: number;
  /** When the album came into the server's library, as an ISO date. */
  created?: string;
  song?: SubsonicSong[];
};

export type SubsonicArtist = {
  id: string;
  name?: string;
  coverArt?: string;
  albumCount?: number;
  album?: SubsonicAlbum[];
};

export type SubsonicPlaylist = {
  id: string;
  name?: string;
  owner?: string;
  coverArt?: string;
  songCount?: number;
  entry?: SubsonicSong[];
};

type Envelope = {
  status?: string;
  type?: string;
  error?: { code?: number; message?: string };
  [key: string]: unknown;
};

/** A fault the server itself answered with, as opposed to not answering. */
class SubsonicFault extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = 'SubsonicFault';
  }
}

/**
 * The address a server is reached at, without a trailing slash; null when it is not one.
 *
 * A bare `nas:4533` is taken as http, which is what these servers speak on a home network. A
 * path is kept, for a server behind a reverse proxy.
 */
export function normalizeSubsonicUrl(value: string | undefined | null): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
      return null;
    }
    // Pasting the API's own address is an easy slip; `/rest` is added again below.
    const path = url.pathname.replace(/\/+$/, '').replace(/\/rest$/i, '');
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return null;
  }
}

/** One account on a Subsonic server (Navidrome, Gonic, Airsonic, …). */
export class SubsonicSourceClient {
  private readonly baseUrl: string | null;
  private readonly username: string;
  private readonly password: string;
  private readonly apiKey: string;
  /** Set once the server said it cannot check a salted token (accounts kept in LDAP, say). */
  private plainPassword = false;

  constructor(
    config: Pick<StreamingServiceConfig, 'subsonicUrl' | 'subsonicUsername' | 'subsonicPassword' | 'apiKey'>,
  ) {
    this.baseUrl = normalizeSubsonicUrl(config.subsonicUrl);
    this.username = config.subsonicUsername?.trim() ?? '';
    this.password = config.subsonicPassword ?? '';
    this.apiKey = config.apiKey?.trim() ?? '';
  }

  /** What the server calls itself, or an empty string: older ones do not say. */
  public async ping(): Promise<{ type: string }> {
    const body = await this.request('ping');
    return { type: typeof body.type === 'string' ? body.type : '' };
  }

  /**
   * One API call, answered with the element of the response that carries the result.
   *
   * Null when the server does not have what was asked for. A server that is away or turns the
   * account down throws, so it is never mistaken for an empty library.
   */
  public async get<T>(method: string, element: string, params: SubsonicParams = {}): Promise<T | null> {
    try {
      const body = await this.request(method, params);
      return (body[element] as T | undefined) ?? null;
    } catch (error) {
      if (error instanceof SubsonicFault && error.code === ERROR_NOT_FOUND) {
        return null;
      }
      throw error instanceof SubsonicFault ? unavailable(error) : error;
    }
  }

  /** A binary call (`stream`, `getCoverArt`). The caller owns the body and the abort. */
  public async fetchBinary(
    method: string,
    params: SubsonicParams,
    options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const response = await this.send(method, params, options);
    // A fault comes back as a normal 200 with a document in it, which must not pass as audio.
    const type = response.headers.get('content-type') ?? '';
    if (response.ok && /json|xml|text\/html/i.test(type)) {
      const fault = parseFault(await response.text());
      if (fault?.code === ERROR_TOKEN_AUTH_UNSUPPORTED && this.allowPlainPassword()) {
        return this.fetchBinary(method, params, options);
      }
      throw unavailable(fault ?? new SubsonicFault(0, 'not a media response'));
    }
    return response;
  }

  private async request(method: string, params: SubsonicParams = {}): Promise<Envelope> {
    const response = await this.send(method, params, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) {
      throw new ProviderUnavailableError('subsonic', unavailableReasonFor(response.status), response.status);
    }
    let body: Envelope | undefined;
    try {
      body = ((await response.json()) as { 'subsonic-response'?: Envelope })['subsonic-response'];
    } catch {
      body = undefined;
    }
    if (!body) {
      throw new ProviderUnavailableError('subsonic', 'error', response.status);
    }
    if (body.status !== 'ok') {
      const fault = new SubsonicFault(Number(body.error?.code ?? 0), body.error?.message ?? 'request refused');
      if (fault.code === ERROR_TOKEN_AUTH_UNSUPPORTED && this.allowPlainPassword()) {
        return this.request(method, params);
      }
      throw fault.code === ERROR_NOT_FOUND ? fault : unavailable(fault);
    }
    return body;
  }

  private async send(
    method: string,
    params: SubsonicParams,
    options: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<Response> {
    if (!this.baseUrl) {
      throw new ProviderUnavailableError('subsonic', 'error');
    }
    const query = new URLSearchParams({ v: API_VERSION, c: CLIENT_NAME, f: 'json', ...this.credentials() });
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        query.set(key, String(value));
      }
    }
    try {
      return await fetch(`${this.baseUrl}/rest/${method}.view?${query.toString()}`, options);
    } catch {
      // Never the cause: its message can hold the url, and the url holds the credentials.
      throw new ProviderUnavailableError('subsonic', 'unreachable');
    }
  }

  private credentials(): Record<string, string> {
    if (this.apiKey) {
      // The user name has to stay out of it: with a key, sending both is an error.
      return { apiKey: this.apiKey };
    }
    if (this.plainPassword) {
      return { u: this.username, p: `enc:${Buffer.from(this.password, 'utf8').toString('hex')}` };
    }
    const salt = randomBytes(8).toString('hex');
    const token = createHash('md5').update(this.password + salt, 'utf8').digest('hex');
    return { u: this.username, t: token, s: salt };
  }

  private allowPlainPassword(): boolean {
    if (this.plainPassword || this.apiKey) {
      return false;
    }
    this.plainPassword = true;
    return true;
  }
}

/**
 * Try an account before it is saved. Null when it works, otherwise what is wrong with it.
 *
 * Another sonn server is turned away: it offers its own sources over this same API, so two that
 * point at each other (or one at itself) would send every search and browse round in a circle.
 */
export async function checkSubsonicSource(
  config: ConstructorParameters<typeof SubsonicSourceClient>[0],
): Promise<{ error: string; message: string } | null> {
  if (!normalizeSubsonicUrl(config.subsonicUrl)) {
    return { error: 'invalid-subsonic-url', message: 'Enter the address of the server, such as http://nas:4533.' };
  }
  if (!config.apiKey?.trim() && !(config.subsonicUsername?.trim() && config.subsonicPassword)) {
    return { error: 'subsonic-credentials-required', message: 'Enter a user name and password, or an API key.' };
  }
  try {
    const { type } = await new SubsonicSourceClient(config).ping();
    if (type === SUBSONIC_SERVER_TYPE) {
      return { error: 'subsonic-source-is-sonn', message: 'This is a sonn server. It cannot be a source of another one.' };
    }
    return null;
  } catch (error) {
    const reason = error instanceof ProviderUnavailableError ? error.reason : 'error';
    if (reason === 'auth') {
      return { error: 'subsonic-login-failed', message: 'The server refused these credentials.' };
    }
    return reason === 'unreachable'
      ? { error: 'subsonic-unreachable', message: 'No answer from this address.' }
      : { error: 'subsonic-connection-failed', message: 'This address did not answer as a Subsonic server.' };
  }
}

function parseFault(text: string): SubsonicFault | null {
  try {
    const error = (JSON.parse(text) as { 'subsonic-response'?: Envelope })['subsonic-response']?.error;
    return error ? new SubsonicFault(Number(error.code ?? 0), error.message ?? 'request refused') : null;
  } catch {
    return null;
  }
}

function unavailable(fault: SubsonicFault): ProviderUnavailableError {
  // 41 to 44 are the other ways a server refuses the credentials themselves.
  const reason: ProviderUnavailableReason =
    fault.code >= ERROR_WRONG_CREDENTIALS && fault.code <= 44
      ? 'auth'
      : fault.code === ERROR_NOT_AUTHORIZED
        ? 'denied'
        : 'error';
  return new ProviderUnavailableError('subsonic', reason);
}
