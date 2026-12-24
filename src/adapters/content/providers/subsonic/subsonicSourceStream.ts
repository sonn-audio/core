import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StreamProvider } from '@/adapters/content/StreamProvider';
import type { StreamingServiceConfig } from '@/domain/config/types';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { StreamProxyRoute } from '@/shared/streamProxyRoute';
import { slugFromBridgeId } from '@/domain/media/serviceIdentity';
import { parseTrackAudiopath } from '@/domain/zones/audiopath';
import { createLogger } from '@/shared/logging/logger';
import { COVER_ART_NOW_PLAYING_SIZE } from '@/shared/coverArt';
import { buildProxyUrl, resolveProxyHost } from '@/shared/urlProxy';
import { ProviderUnavailableError } from '@/adapters/content/providerUnavailable';
import { findBridgeForProviderKey } from '@/adapters/content/providers/bridgeLookup';
import { SubsonicSourceClient, type SubsonicSong } from '@/adapters/content/providers/subsonic/subsonicSourceClient';
import { SourceRoutes, decodeSourceId } from '@/adapters/content/providers/ownServer/sourceIds';
import { passThrough } from '@/adapters/content/providers/ownServer/passThrough';

type OutputErrorHandler = (zoneId: number, reason?: string) => void;
type UrlSource = Extract<PlaybackSource, { kind: 'url' }>;

const LOSSLESS_SUFFIXES: ReadonlySet<string> = new Set(['flac', 'wav', 'aif', 'aiff', 'ape', 'wv']);
const LOSSY_SUFFIXES: ReadonlySet<string> = new Set(['mp3', 'ogg', 'oga']);

/**
 * The format of a file, when the server said enough to be sure of it.
 *
 * Only for file types whose tagged rate is what the decoder puts out. An `m4a` is AAC or ALAC, and
 * HE-AAC and DSD decode to another rate than they are tagged with: for those the engine finds out.
 */
export function nativeFormatOf(song: SubsonicSong): UrlSource['nativeFormat'] {
  const suffix = (song.suffix ?? '').toLowerCase();
  const { samplingRate: sampleRate, channelCount: channels, bitDepth } = song;
  if (!sampleRate || !channels) {
    return undefined;
  }
  if (LOSSY_SUFFIXES.has(suffix)) {
    return { sampleRate, channels, lossless: false };
  }
  if (LOSSLESS_SUFFIXES.has(suffix) && (bitDepth === 16 || bitDepth === 24 || bitDepth === 32)) {
    return { sampleRate, channels, bitDepth, lossless: true };
  }
  return undefined;
}

/** Plays the tracks of the configured Subsonic servers, and serves their covers. */
export class SubsonicSourceStream implements StreamProvider {
  public readonly provider = 'subsonic';
  private readonly log = createLogger('Content', 'SubsonicSource');
  private readonly routes = new SourceRoutes(this.provider);
  private readonly servicesByKey = new Map<string, StreamingServiceConfig>();
  private readonly servicesById = new Map<string, StreamingServiceConfig>();
  private readonly clients = new Map<string, SubsonicSourceClient>();

  constructor(
    private readonly notifyOutputError: OutputErrorHandler,
    private readonly configPort: ConfigPort,
  ) {}

  public configure(): void {
    this.servicesByKey.clear();
    this.servicesById.clear();
    this.clients.clear();
    const services = (this.configPort.getConfig().content?.streamingServices ?? []).filter(
      (service) => service.enabled !== false && (service.provider || '').toLowerCase() === this.provider,
    );
    for (const service of services) {
      this.servicesById.set(service.id, service);
      this.servicesByKey.set(`${this.provider}:${slugFromBridgeId(service.id, this.provider)}`, service);
      if (services.length === 1) {
        this.servicesByKey.set(this.provider, service);
      }
      this.clients.set(service.id, new SubsonicSourceClient(service));
    }
  }

  public isProvider(providerId: string): boolean {
    return Boolean(providerId) && this.findService(providerId) !== null;
  }

  public async startStreamForAudiopath(
    zoneId: number | undefined,
    audiopath: string,
    options?: { suppressErrors?: boolean },
  ): Promise<{ playbackSource: PlaybackSource | null }> {
    const fail = (reason: string): { playbackSource: null } => {
      this.log.warn('subsonic track cannot be played', { zoneId, audiopath, reason });
      if (zoneId != null && options?.suppressErrors !== true) {
        this.notifyOutputError(zoneId, reason);
      }
      return { playbackSource: null };
    };

    const parsed = parseTrackAudiopath(audiopath);
    const service = parsed?.kind === 'track' ? this.findService(parsed.providerKey) : null;
    const client = service ? this.clients.get(service.id) : undefined;
    const trackId = parsed ? decodeSourceId(parsed.id) : null;
    if (!service || !client || !trackId) {
      return fail('subsonic invalid request');
    }

    let song: SubsonicSong | null;
    try {
      song = await client.get<SubsonicSong>('getSong', 'song', { id: trackId });
    } catch (error) {
      const refused = error instanceof ProviderUnavailableError && error.reason === 'auth';
      return fail(refused ? 'subsonic sign-in refused' : 'subsonic server unavailable');
    }
    if (!song) {
      return fail('subsonic track not found');
    }

    // Two steps, both on this machine. Our own route adds the credentials, so they are in no
    // process list and no log; the shared audio proxy in front of it picks a broken read up again.
    const trackUrl = this.routes.trackUrl(resolveProxyHost(), service.id, trackId);
    const nativeFormat = nativeFormatOf(song);
    return {
      playbackSource: {
        kind: 'url',
        url: buildProxyUrl(trackUrl) ?? trackUrl,
        realTime: false,
        lowLatency: false,
        restartOnFailure: true,
        ...(nativeFormat ? { nativeFormat } : {}),
        ...(song.duration ? { knownDurationSec: song.duration } : {}),
      },
    };
  }

  public getProxyRoute(): StreamProxyRoute {
    return {
      matches: (pathname) => this.routes.matches(pathname),
      // Covers are shown by apps and renderers around the house. The audio is for our own engine.
      servesLan: (pathname) => this.routes.parse(pathname)?.kind === 'cover',
      handle: (req, res) => this.serve(req, res),
    };
  }

  private findService(providerKey: string): StreamingServiceConfig | null {
    return findBridgeForProviderKey(providerKey, this.servicesByKey, this.servicesById);
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await passThrough(req, res, this.routes, (route) => {
      const client = this.clients.get(route.serviceId);
      return client
        ? ({ range, signal }) =>
            route.kind === 'cover'
              ? client.fetchBinary('getCoverArt', { id: route.id, size: COVER_ART_NOW_PLAYING_SIZE }, { signal })
              : // The file as it is: the engine does whatever converting is needed, once.
                client.fetchBinary(
                  'stream',
                  { id: route.id, format: 'raw' },
                  { signal, headers: range ? { Range: range } : {} },
                )
        : null;
    }, (message, details) => this.log.warn(`subsonic ${message}`, details));
  }
}
