import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from '@/shared/logging/logger';
import { LIBRARY_AUDIO_MIME_TYPES } from '@/shared/audio/libraryAudioFiles';
import type { EnginePort, EngineLocalSession } from '@/ports/EnginePort';
import type { ContentPort } from '@/ports/ContentPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { OutsideTracks, untilClosed } from '@/application/playback/outsideTracks';
import { SubsonicError, SubsonicErrorCode } from '@/adapters/subsonic/subsonicResponse';
import { audioOutputSettings, mp3BitrateToBps } from '@/ports/types/audioFormat';
import { allocateEphemeralSessionKey } from '@/ports/types/SessionKey';
import { SeekableMp3, mp3BitrateAtMost, mp3Shape } from '@/application/playback/seekableMp3';
import { resolvePlaybackSource as resolveDirectSource } from '@/application/playback/sourceResolver';

/**
 * Serves the audio bytes for `stream` / `download`.
 *
 * Three paths, chosen by what the track actually is:
 *
 *   - **Local file** → served straight from disk with real byte ranges. Nothing
 *     is transcoded, so the client gets the original container and working seek.
 *     This is the advantage Subsonic has over our DLNA server, where a live
 *     transcode forced `Accept-Ranges: none`.
 *   - **Provider track** (Apple/Deezer/Tidal/YT/SoundCloud/…) → resolved through
 *     the content layer and pulled through a self-owned engine session as MP3,
 *     the same mechanism the DLNA track endpoint uses. With ranges for a client that wants a
 *     length (see {@link SeekableMp3}); without them for one that takes the stream as it comes.
 *   - **A track its service has to play** (Spotify) → the same engine session, on
 *     audio that arrives at the speed of the music and holds the account meanwhile.
 *     Refused for a download, and with the reason when the account is in use. A player that wants
 *     a length can ask for the next track early: it waits for the one the player is being sent.
 */
/** See `serve`'s `listen` option. */
export type StreamListen = (delivery: { direct: boolean; output?: string }) => (() => void) | void;

export class SubsonicStreamHandler {
  private readonly log = createLogger('Subsonic', 'Stream');
  private readonly seekable: SeekableMp3;

  constructor(
    private readonly engine: EnginePort,
    private readonly content: ContentPort,
    private readonly tracks: OutsideTracks = new OutsideTracks(content),
  ) {
    this.seekable = new SeekableMp3(engine, tracks);
  }

  /**
   * @param transcodeOnly forces the engine path even for local files, for a
   *   client that asked for a specific format or bitrate cap.
   */
  public async serve(
    req: IncomingMessage,
    res: ServerResponse,
    audiopath: string,
    options: {
      maxBitRateKbps?: number;
      transcodeOnly?: boolean;
      /**
       * The client wants the length of a transcode up front (`estimateContentLength`), and with it
       * comes seeking. A track of unknown length is served without either.
       */
      estimateLength?: boolean;
      /** The client wants a copy to keep rather than something to play. */
      download?: boolean;
      /**
       * Called once bytes start to flow, with how they are delivered; the function it returns
       * is called when the connection closes. A HEAD probe and a refused range call neither.
       */
      listen?: StreamListen;
    } = {},
  ): Promise<boolean> {
    const direct = resolveDirectSource(audiopath);
    if (direct?.kind === 'file' && !options.transcodeOnly && !options.maxBitRateKbps) {
      const served = await this.serveFile(req, res, direct.path, options.listen);
      if (served) {
        return true;
      }
      // The DB row outlived the file; fall through to the engine, which may still
      // resolve it (and will fail cleanly if it cannot).
    }

    if (this.tracks.isPlayedLive(audiopath)) {
      if (options.download) {
        throw new SubsonicError(SubsonicErrorCode.NotAuthorized, 'This service has no downloads');
      }
    }
    if (options.estimateLength && (await this.serveSeekable(req, res, audiopath, options))) {
      return true;
    }
    if (this.tracks.isPlayedLive(audiopath)) {
      // A probe is answered without a track starting for it.
      if (isHead(req)) {
        await this.answerProbe(res, audiopath, options);
        return true;
      }
    }

    const track = await this.tracks.open(audiopath, untilClosed(res));
    if (!track.ok) {
      if (track.reason === 'unavailable') {
        return false;
      }
      throw new SubsonicError(SubsonicErrorCode.Generic, track.message);
    }
    await this.serveTranscoded(req, res, audiopath, track.source, options);
    return true;
  }

  // ── Local files ───────────────────────────────────────────────────────────

  /** Serve a file with Range support. Returns false when it is not readable. */
  private async serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    listen?: StreamListen,
  ): Promise<boolean> {
    let size: number;
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) {
        return false;
      }
      size = stat.size;
    } catch {
      return false;
    }

    const range = parseRange(req.headers.range, size);
    const contentType = mimeForPath(filePath);

    if (range === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Range': `bytes */${size}`,
        'Access-Control-Allow-Origin': '*',
      });
      res.end();
      return true;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const length = size === 0 ? 0 : end - start + 1;

    res.writeHead(range ? 206 : 200, {
      'Content-Type': contentType,
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });

    if (isHead(req) || length === 0) {
      res.end();
      return true;
    }

    const heard = listen?.({ direct: true });
    if (heard) {
      res.on('close', heard);
    }

    await new Promise<void>((resolve) => {
      const stream = fs.createReadStream(filePath, { start, end });
      const done = () => resolve();
      stream.on('error', (error) => {
        this.log.debug('file stream error', {
          filePath,
          message: error instanceof Error ? error.message : String(error),
        });
        if (!res.writableEnded) {
          res.end();
        }
        resolve();
      });
      res.on('close', () => {
        stream.destroy();
        resolve();
      });
      stream.on('end', done);
      stream.pipe(res);
    });
    return true;
  }

  // ── Provider tracks via the engine ────────────────────────────────────────

  /** A transcode with a length and byte ranges. False when nobody knows how long the track is. */
  private async serveSeekable(
    req: IncomingMessage,
    res: ServerResponse,
    audiopath: string,
    options: { maxBitRateKbps?: number; listen?: StreamListen },
  ): Promise<boolean> {
    const settings = this.outputSettings(options.maxBitRateKbps);
    const signal = untilClosed(res);
    const shape = mp3Shape(await this.resolveDuration(audiopath), settings, this.tracks.isPlayedLive(audiopath));
    if (!shape) {
      return false;
    }
    const { totalBytes } = shape;
    const range = parseRange(req.headers.range, totalBytes);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${totalBytes}`, 'Access-Control-Allow-Origin': '*' });
      res.end();
      return true;
    }
    const { start, end } = range ?? { start: 0, end: totalBytes - 1 };
    const listener = req.socket.remoteAddress;
    const audio = isHead(req)
      ? null
      : await this.seekable.open(audiopath, settings, shape, { start, end }, signal, listener);
    if (audio && !audio.ok) {
      throw new SubsonicError(SubsonicErrorCode.Generic, audio.message);
    }
    if (signal.aborted) {
      return true;
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${totalBytes}` } : {}),
    });
    if (!audio) {
      res.end();
      return true;
    }
    const heard = options.listen?.({ direct: false, output: `MP3 ${settings.mp3Bitrate}` });
    if (heard) {
      res.on('close', heard);
    }
    try {
      await pipeline(Readable.from(audio.read(), { objectMode: false, highWaterMark: 64 * 1024 }), res);
    } catch (error) {
      // The listener left, or the track broke off: the connection is closed short of its length.
      this.log.debug('seekable stream ended early', {
        audiopath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  private async serveTranscoded(
    req: IncomingMessage,
    res: ServerResponse,
    audiopath: string,
    source: PlaybackSource,
    options: { maxBitRateKbps?: number; estimateLength?: boolean; listen?: StreamListen },
  ): Promise<void> {
    const { listen } = options;
    const settings = this.outputSettings(options.maxBitRateKbps);
    // Clients probe with HEAD before streaming; answer headers and spin up nothing.
    if (isHead(req)) {
      await this.answerProbe(res, audiopath, options);
      return;
    }
    const contentLength = await this.promisedLength(audiopath, options);
    if (res.destroyed) {
      return;
    }

    // Ephemeral session key: a non-zone consumer lives in a disjoint key space
    // that never resolves against zone state. The session is self-owned and
    // never looked up by key.
    const sessionKey = allocateEphemeralSessionKey();
    let session: EngineLocalSession;
    try {
      session = this.engine.createLocalSession(sessionKey, source, 'mp3', settings, () => {
        /* terminated: cleanup is driven by the stream/socket events below */
      });
    } catch (error) {
      this.log.warn('failed to create local session', {
        audiopath,
        message: error instanceof Error ? error.message : String(error),
      });
      this.serverError(res);
      return;
    }

    let subscriber: ReturnType<EngineLocalSession['createSubscriber']> = null;
    try {
      session.start();
      subscriber = session.createSubscriber({ primeWithBuffer: true, label: 'subsonic' });
    } catch (error) {
      this.log.warn('failed to start local session', {
        audiopath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (!subscriber) {
      try {
        session.stop();
      } catch {
        /* ignore */
      }
      this.serverError(res);
      return;
    }

    this.writeStreamHeaders(res, contentLength);

    const heard = listen?.({ direct: false, output: `MP3 ${settings.mp3Bitrate}` });
    if (heard) {
      res.on('close', heard);
    }

    let disposed = false;
    const dispose = () => {
      if (disposed) {
        return;
      }
      disposed = true;
      try {
        subscriber?.destroy();
      } catch {
        /* ignore */
      }
      try {
        session.stop();
      } catch {
        /* ignore */
      }
      try {
        if (!res.writableEnded) {
          res.end();
        }
      } catch {
        /* ignore */
      }
    };

    subscriber.pipe(res);
    subscriber.on('end', () => {
      if (!res.writableEnded) {
        res.end();
      }
    });
    subscriber.on('error', dispose);
    req.on('close', dispose);
    req.on('aborted', dispose);
    res.on('close', dispose);
  }

  private async answerProbe(
    res: ServerResponse,
    audiopath: string,
    options: { maxBitRateKbps?: number; estimateLength?: boolean },
  ): Promise<void> {
    this.writeStreamHeaders(res, await this.promisedLength(audiopath, options));
    res.end();
  }

  private async promisedLength(
    audiopath: string,
    options: { maxBitRateKbps?: number; estimateLength?: boolean },
  ): Promise<number | null> {
    if (!options.estimateLength) {
      return null;
    }
    const { mp3Bitrate } = this.outputSettings(options.maxBitRateKbps);
    return estimateBytes(await this.resolveDuration(audiopath), mp3Bitrate);
  }

  /** Honour the client's `maxBitRate` cap by lowering the engine's MP3 bitrate. */
  private outputSettings(maxBitRateKbps?: number): typeof audioOutputSettings {
    if (!maxBitRateKbps || !Number.isFinite(maxBitRateKbps) || maxBitRateKbps <= 0) {
      return audioOutputSettings;
    }
    const configured = Math.round(mp3BitrateToBps(audioOutputSettings.mp3Bitrate) / 1000);
    if (configured > 0 && maxBitRateKbps >= configured) {
      return audioOutputSettings;
    }
    return { ...audioOutputSettings, mp3Bitrate: `${mp3BitrateAtMost(maxBitRateKbps)}k` };
  }

  private async resolveDuration(audiopath: string): Promise<number | undefined> {
    try {
      const meta = await this.content.resolveMetadata(audiopath);
      const duration = meta?.duration;
      return typeof duration === 'number' && duration > 0 ? duration : undefined;
    } catch {
      return undefined;
    }
  }

  private writeStreamHeaders(res: ServerResponse, contentLength: number | null): void {
    const headers: Record<string, string | number> = {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      // The bytes are produced on the fly, so ranges cannot be honoured. Saying
      // so keeps a client from issuing a Range request it would misread.
      'Accept-Ranges': 'none',
    };
    if (contentLength && contentLength > 0) {
      // Only for a client that asked: the length is a guess (bitrate × duration), and HTTP takes
      // it as a promise. A transcode that comes out shorter leaves the client waiting for the
      // rest until the connection closes, so the connection is not kept open after it.
      headers['Content-Length'] = contentLength;
      headers['Connection'] = 'close';
    }
    res.writeHead(200, headers);
  }

  private serverError(res: ServerResponse): void {
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
    }
    res.end('engine-unavailable');
  }
}

function isHead(req: IncomingMessage): boolean {
  return (req.method ?? 'GET').toUpperCase() === 'HEAD';
}

type ParsedRange = { start: number; end: number };

/**
 * Parse a single-range `Range` header. Multi-range requests are ignored (served
 * whole), which is legal and what audio clients expect.
 */
export function parseRange(
  header: string | string[] | undefined,
  size: number,
): ParsedRange | 'unsatisfiable' | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw || size <= 0) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const [, startRaw = '', endRaw = ''] = match;
  if (!startRaw && !endRaw) {
    return null;
  }

  let start: number;
  let end: number;
  if (!startRaw) {
    // Suffix form `bytes=-N`: the last N bytes.
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return 'unsatisfiable';
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(startRaw, 10);
    end = endRaw ? Number.parseInt(endRaw, 10) : size - 1;
    if (!Number.isFinite(start) || start >= size) {
      return 'unsatisfiable';
    }
    if (!Number.isFinite(end) || end >= size) {
      end = size - 1;
    }
    if (end < start) {
      return 'unsatisfiable';
    }
  }
  return { start, end };
}

const MIME_BY_EXT: Record<string, string> = {
  ...LIBRARY_AUDIO_MIME_TYPES,
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
};

function mimeForPath(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  const ext = dot === -1 ? '' : filePath.slice(dot).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function estimateBytes(durationSeconds: number | undefined, mp3Bitrate: string): number | null {
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  const bps = mp3BitrateToBps(mp3Bitrate);
  if (bps <= 0) {
    return null;
  }
  return Math.round((bps / 8) * durationSeconds);
}
