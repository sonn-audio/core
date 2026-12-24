import type { IncomingMessage, ServerResponse } from 'node:http';
import { audioStreamOf, ticksToSeconds, type JellyfinItem } from '@sonn-audio/node-jellyfin';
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
import { JellyfinSourceClient } from '@/adapters/content/providers/jellyfin/jellyfinSourceClient';
import { SourceRoutes, decodeSourceId } from '@/adapters/content/providers/ownServer/sourceIds';
import { passThrough } from '@/adapters/content/providers/ownServer/passThrough';

type OutputErrorHandler = (zoneId: number, reason?: string) => void;
type UrlSource = Extract<PlaybackSource, { kind: 'url' }>;

const LOSSLESS_CODECS = /^(?:flac|alac|ape|wavpack|pcm_.+)$/;
const LOSSY_CODECS = /^(?:mp3|vorbis)$/;

/**
 * The format of a file, when the server said enough to be sure of it.
 *
 * Only for codecs whose tagged rate is what the decoder puts out. HE-AAC, Opus and DSD decode to
 * another rate than they may be tagged with: for those the engine finds out.
 */
export function nativeFormatOf(track: JellyfinItem): UrlSource['nativeFormat'] {
  const { Codec, SampleRate: sampleRate, Channels: channels, BitDepth: bitDepth } = audioStreamOf(track) ?? {};
  const codec = (Codec ?? '').toLowerCase();
  if (!sampleRate || !channels) {
    return undefined;
  }
  if (LOSSY_CODECS.test(codec)) {
    return { sampleRate, channels, lossless: false };
  }
  if (LOSSLESS_CODECS.test(codec) && (bitDepth === 16 || bitDepth === 24 || bitDepth === 32)) {
    return { sampleRate, channels, bitDepth, lossless: true };
  }
  return undefined;
}

/** Plays the tracks of the configured Jellyfin servers, and serves their covers. */
export class JellyfinSourceStream implements StreamProvider {
  public readonly provider = 'jellyfin';
  private readonly log = createLogger('Content', 'JellyfinSource');
  private readonly routes = new SourceRoutes(this.provider);
  private readonly servicesByKey = new Map<string, StreamingServiceConfig>();
  private readonly servicesById = new Map<string, StreamingServiceConfig>();
  private readonly clients = new Map<string, JellyfinSourceClient>();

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
      this.clients.set(service.id, new JellyfinSourceClient(service));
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
      this.log.warn('jellyfin track cannot be played', { zoneId, audiopath, reason });
      if (zoneId != null && options?.suppressErrors !== true) {
        this.notifyOutputError(zoneId, reason);
      }
      return { playbackSource: null };
    };

    const parsed = parseTrackAudiopath(audiopath);
    const service = parsed?.kind === 'track' ? this.findService(parsed.providerKey) : null;
    const source = service ? this.clients.get(service.id) : undefined;
    const trackId = parsed ? decodeSourceId(parsed.id) : null;
    if (!service || !source || !trackId) {
      return fail('jellyfin invalid request');
    }

    let track: JellyfinItem | null;
    try {
      track = await source.ask((client) => client.item(trackId));
    } catch (error) {
      const refused = error instanceof ProviderUnavailableError && error.reason === 'auth';
      return fail(refused ? 'jellyfin sign-in refused' : 'jellyfin server unavailable');
    }
    if (track?.Type !== 'Audio') {
      return fail('jellyfin track not found');
    }

    // Two steps, both on this machine. Our own route adds the token, so it is in no process list
    // and no log; the shared audio proxy in front of it picks a broken read up again.
    const trackUrl = this.routes.trackUrl(resolveProxyHost(), service.id, trackId);
    const nativeFormat = nativeFormatOf(track);
    const knownDurationSec = ticksToSeconds(track.RunTimeTicks);
    return {
      playbackSource: {
        kind: 'url',
        url: buildProxyUrl(trackUrl) ?? trackUrl,
        realTime: false,
        lowLatency: false,
        restartOnFailure: true,
        ...(nativeFormat ? { nativeFormat } : {}),
        ...(knownDurationSec ? { knownDurationSec } : {}),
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
      const source = this.clients.get(route.serviceId);
      return source
        ? ({ range, signal }) =>
            source.ask((client) =>
              route.kind === 'cover'
                ? client.openImage(route.id.split('/')[0]!, { maxSize: COVER_ART_NOW_PLAYING_SIZE, signal })
                : client.openTrack(route.id, { range, signal }),
            )
        : null;
    }, (message, details) => this.log.warn(`jellyfin ${message}`, details));
  }
}
