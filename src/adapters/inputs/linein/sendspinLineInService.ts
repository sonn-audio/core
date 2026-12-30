import { PassThrough } from 'node:stream';
import { createLogger } from '@/shared/logging/logger';
import type { LineInInputConfig } from '@/domain/config/types';
import type { LineInIngestFormat, LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import { pcmFormatFromBitDepth } from '@/ports/types/audioFormat';
import { sendspinCore, SourceCommand, SourceControl } from '@sonn-audio/node-sendspin';
import type { SendspinSourceStreamFormat } from '@sonn-audio/node-sendspin';
import type { SendspinHookRegistryPort } from '@/adapters/outputs/sendspin/sendspinHookRegistry';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { LineInControlCommand } from '@/ports/InputsPort';
import { spawnLineInDecoder, type DecoderHandle, type DecoderHandlers } from '@/adapters/inputs/linein/lineInDecoder';

type SendspinLineInMapping = {
  inputId: string;
  clientId: string;
};

type ActiveSource = {
  inputId: string;
  stream: PassThrough;
  format?: LineInIngestFormat;
  droppingBackpressure?: boolean;
  /** Decodes a FLAC stream to the ingest's PCM; absent for a PCM stream, which goes in as is. */
  decoder?: DecoderHandle;
};

export type SendspinLineInDeps = {
  spawnDecoder?: (args: string[], handlers: DecoderHandlers) => DecoderHandle;
};

/**
 * ffmpeg arguments that turn a source's FLAC stream into the ingest's PCM.
 *
 * The stream is the `codec_header` (the `fLaC` marker and STREAMINFO) followed by whole
 * FLAC frames, which is a complete FLAC stream as far as ffmpeg is concerned. It is live
 * audio, so nothing is held back to probe, and each decoded frame is written out at once.
 */
export function flacDecoderArgs(format: LineInIngestFormat): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    '-f',
    'flac',
    '-i',
    'pipe:0',
    '-vn',
    '-ac',
    String(format.channels),
    '-ar',
    String(format.sampleRate),
    '-f',
    format.pcmFormat,
    '-flush_packets',
    '1',
    'pipe:1',
  ];
}

/** Whether the line-in ingest can take a source stream announced in this format. */
export function isIngestibleSourceFormat(format: SendspinSourceStreamFormat): boolean {
  const codec = String(format.codec ?? '').toLowerCase();
  const rateOk = Number.isFinite(format.sampleRate) && format.sampleRate >= 8000 && format.sampleRate <= 192000;
  const channelsOk = format.channels === 1 || format.channels === 2;
  if (codec === 'pcm') {
    return rateOk && channelsOk && [16, 24, 32].includes(format.bitDepth);
  }
  if (codec === 'flac') {
    return rateOk && channelsOk && [16, 24].includes(format.bitDepth) && !!format.codecHeader;
  }
  return false;
}

function defaultSpawnDecoder(args: string[], handlers: DecoderHandlers): DecoderHandle {
  return spawnLineInDecoder(args, handlers, 'SendspinLineInDecoder');
}

const SOURCE_CONTROL_MAP: Record<LineInControlCommand, SourceControl> = {
  play: SourceControl.PLAY,
  pause: SourceControl.PAUSE,
  next: SourceControl.NEXT,
  previous: SourceControl.PREVIOUS,
  activate: SourceControl.ACTIVATE,
  deactivate: SourceControl.DEACTIVATE,
};
const SOURCE_CONTROL_REVERSE: Record<SourceControl, LineInControlCommand> = {
  [SourceControl.PLAY]: 'play',
  [SourceControl.PAUSE]: 'pause',
  [SourceControl.NEXT]: 'next',
  [SourceControl.PREVIOUS]: 'previous',
  [SourceControl.ACTIVATE]: 'activate',
  [SourceControl.DEACTIVATE]: 'deactivate',
};

const LINEIN_ID_START = 1000001;
const DEFAULT_LINEIN_NAME = 'LineIn';

export class SendspinLineInService {
  private readonly log = createLogger('Audio', 'SendspinLineIn');
  private readonly registry: LineInIngestRegistry;
  private readonly hookRegistry: SendspinHookRegistryPort;
  private readonly mappings = new Map<string, SendspinLineInMapping>();
  private readonly activeSources = new Map<string, ActiveSource>();
  private readonly lastAudioLog = new Map<string, number>();
  private readonly hookStops = new Map<string, () => void>();
  /** Clients whose input was asked to start and not since to stop. */
  private readonly wanted = new Set<string>();
  /** Clients whose stream is ending right now, by itself. */
  private readonly ending = new Set<string>();
  private started = false;
  private readonly configPort: ConfigPort;
  private readonly spawnDecoder: NonNullable<SendspinLineInDeps['spawnDecoder']>;

  constructor(
    registry: LineInIngestRegistry,
    hookRegistry: SendspinHookRegistryPort,
    configPort: ConfigPort,
    deps: SendspinLineInDeps = {},
    /** Whether something sounds on an input; null when its source does not say. */
    private readonly onSignal: (inputId: string, signal: boolean | null) => void = () => undefined,
  ) {
    this.registry = registry;
    this.hookRegistry = hookRegistry;
    this.configPort = configPort;
    this.spawnDecoder = deps.spawnDecoder ?? defaultSpawnDecoder;
  }

  private getConfigPort(): ConfigPort {
    return this.configPort;
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.refresh();
  }

  public stop(): void {
    this.started = false;
    for (const stop of this.hookStops.values()) {
      stop();
    }
    this.hookStops.clear();
    this.mappings.clear();
    this.wanted.clear();
    this.lastAudioLog.clear();
    for (const [clientId, active] of this.activeSources.entries()) {
      active.decoder?.terminate();
      this.registry.stop(active.inputId, 'sendspin-disconnected');
      try {
        active.stream.end();
      } catch {
        /* ignore */
      }
      this.activeSources.delete(clientId);
    }
  }

  public refresh(): void {
    if (!this.started) return;
    const nextMappings = this.resolveMappings();
    const seen = new Set<string>();

    for (const mapping of nextMappings) {
      seen.add(mapping.clientId);
      const existing = this.mappings.get(mapping.clientId);
      if (!existing || existing.inputId !== mapping.inputId) {
        if (existing && existing.inputId !== mapping.inputId) {
          this.stopActiveSource(mapping.clientId, 'sendspin-remap');
        }
        this.mappings.set(mapping.clientId, mapping);
        this.registerHooks(mapping.clientId);
      }
      if (this.activeSources.has(mapping.clientId)) {
        this.sendSourceSettings(mapping.clientId, mapping.inputId, SourceCommand.START);
      }
    }

    for (const clientId of this.mappings.keys()) {
      if (!seen.has(clientId)) {
        this.mappings.delete(clientId);
        this.unregisterHooks(clientId);
        this.stopActiveSource(clientId, 'sendspin-unmapped');
      }
    }
  }

  public requestStart(inputId: string): void {
    const mapping = this.findMappingByInput(inputId);
    if (!mapping) {
      this.log.debug('sendspin line-in start skipped; no mapping', { inputId });
      return;
    }
    this.log.debug('sendspin line-in start requested', { inputId, clientId: mapping.clientId });
    this.wanted.add(mapping.clientId);
    this.sendSourceControl(mapping.clientId, 'activate');
    const sent = this.sendSourceSettings(mapping.clientId, inputId, SourceCommand.START);
    if (!sent) {
      this.sendSourceCommand(mapping.clientId, SourceCommand.START);
    }
  }

  public requestStop(inputId: string): void {
    const mapping = this.findMappingByInput(inputId);
    if (!mapping) {
      this.log.debug('sendspin line-in stop skipped; no mapping', { inputId });
      return;
    }
    // A room that lets go because the stream ended did not choose to: the source stays wanted, and
    // starts again when it is back.
    if (this.ending.has(mapping.clientId)) return;
    this.log.debug('sendspin line-in stop requested', { inputId, clientId: mapping.clientId });
    this.wanted.delete(mapping.clientId);
    this.sendSourceCommand(mapping.clientId, SourceCommand.STOP);
    this.sendSourceControl(mapping.clientId, 'deactivate');
  }

  public requestControl(inputId: string, command: LineInControlCommand): void {
    const mapping = this.findMappingByInput(inputId);
    if (!mapping) {
      this.log.debug('sendspin line-in control skipped; no mapping', { inputId, command });
      return;
    }
    this.log.debug('sendspin line-in control requested', {
      inputId,
      clientId: mapping.clientId,
      command,
    });
    this.sendSourceControl(mapping.clientId, command);
  }

  public getControlSupport(inputId: string): LineInControlCommand[] | null {
    const mapping = this.findMappingByInput(inputId);
    if (!mapping) {
      return null;
    }
    const session = sendspinCore.getSessionByClientId(mapping.clientId);
    const supported = session?.getSourceSupport()?.controls ?? null;
    if (!supported || !supported.length) {
      return null;
    }
    const controls = supported
      .map((control) => SOURCE_CONTROL_REVERSE[control])
      .filter((control): control is LineInControlCommand => typeof control === 'string');
    return controls.length ? controls : null;
  }

  private registerHooks(clientId: string): void {
    this.unregisterHooks(clientId);
    const stop = this.hookRegistry.register(clientId, {
      onSourceAudio: (_session, chunk) => {
        this.handleSourceAudio(clientId, chunk.data);
      },
      onSourceState: (_session, state) => {
        this.log.debug('sendspin line-in source state', {
          clientId,
          state: state.state,
          signal: state.signal,
        });
        // Pre-rc1 sources only: rc1 dropped `state`, and an rc1 source's stream ends with
        // `client-stream/end` (onSourceStreamEnd below).
        if (state.state && state.state !== 'streaming') {
          this.stopActiveSource(clientId, `sendspin-${state.state}`);
        }
      },
      /*
       * An rc1 source reports `signal` instead, its own say on whether it has audio to offer,
       * and the spec makes a change to `present` the server's cue to send `start`. A source
       * that reconnects, or comes back available, reports its signal afresh — and a new
       * session never heard the `start` the old one got, so a wanted input that is not
       * streaming is started again here. `absent` ends nothing: the source closes its own
       * stream when it stops sending, and the input stays selected until someone deselects it.
       */
      onSourceSignalChanged: (_session, signal) => {
        const inputId = this.mappings.get(clientId)?.inputId;
        this.log.info('sendspin line-in signal changed', { clientId, inputId, signal });
        // `absent` from a source that does not stream can mean that it does not measure.
        if (inputId) this.onSignal(inputId, signal === 'present' ? true : this.activeSources.has(clientId) ? false : null);
        if (signal === 'present') this.startAgain(clientId);
      },
      /*
       * A source that only measures its input while it streams reports `absent` on every new
       * connection, until somebody starts it: waiting for its signal is waiting forever.
       */
      onIdentified: () => this.startAgain(clientId),
      /*
       * A conformant source states its format here, not in its hello, so this is the
       * first and only place we learn it. Restart the ingest rather than patch it:
       * a client may announce a new format mid-session, and downstream has already
       * been handed a stream shaped for the old one.
       */
      onSourceStreamStart: (_session, format) => {
        this.log.info('sendspin line-in stream announced', { clientId, format });
        if (!this.isPcmCodec(format.codec) && !this.isFlacCodec(format.codec)) {
          // The server hello names flac and pcm as acceptable, as rc1 requires; anything
          // else the ingest cannot take, so say so rather than feed it encoded bytes in silence.
          this.log.warn('sendspin line-in source announced a codec the ingest cannot decode', {
            clientId,
            codec: format.codec,
          });
        }
        this.stopActiveSource(clientId, 'sendspin-format-announced');
        const mapping = this.mappings.get(clientId);
        if (mapping) {
          this.ensureActiveSource(clientId, mapping.inputId);
        }
      },
      onSourceStreamEnd: () => {
        this.stopActiveSource(clientId, 'sendspin-stream-ended');
        this.forgetSignal(clientId);
      },
      /*
       * roles/source/v1.md (1.0.0-rc2): a server MUST accept flac and pcm at 16 or 24 bits, 1 or 2
       * channels and 16, 44.1 or 48 kHz, and MUST turn down with `unsupported_format` a format it
       * does not take, after which the source falls back to one in that set. The ingest takes more
       * than the set: 32-bit PCM and any rate ffmpeg resamples from. Not more than two channels,
       * not Opus, and not FLAC without the codec header it cannot be decoded without.
       */
      acceptSourceFormat: (_session, format) => {
        const accepted = isIngestibleSourceFormat(format);
        if (!accepted) {
          this.log.warn('sendspin line-in source announced a format the ingest does not take; asking for another', {
            clientId,
            codec: format.codec,
            sampleRate: format.sampleRate,
            bitDepth: format.bitDepth,
            channels: format.channels,
          });
        }
        return accepted;
      },
      onDisconnected: () => {
        this.stopActiveSource(clientId, 'sendspin-disconnected');
        this.forgetSignal(clientId);
      },
    });
    this.hookStops.set(clientId, stop);
  }

  private forgetSignal(clientId: string): void {
    const inputId = this.mappings.get(clientId)?.inputId;
    if (inputId) this.onSignal(inputId, null);
  }

  /** Start a wanted input that is not streaming: its new session never heard the `start`. */
  private startAgain(clientId: string): void {
    const mapping = this.mappings.get(clientId);
    if (!mapping || !this.wanted.has(clientId) || this.activeSources.has(clientId)) return;
    if (!this.sendSourceSettings(clientId, mapping.inputId, SourceCommand.START)) {
      this.sendSourceCommand(clientId, SourceCommand.START);
    }
  }

  private unregisterHooks(clientId: string): void {
    const stop = this.hookStops.get(clientId);
    if (!stop) return;
    stop();
    this.hookStops.delete(clientId);
  }

  private handleSourceAudio(clientId: string, payload: Buffer): void {
    const mapping = this.mappings.get(clientId);
    if (!mapping) return;
    const now = Date.now();
    const lastLog = this.lastAudioLog.get(clientId) ?? 0;
    if (now - lastLog >= 1000) {
      this.lastAudioLog.set(clientId, now);
      this.log.info('sendspin line-in audio chunk received', {
        clientId,
        inputId: mapping.inputId,
        bytes: payload.length,
      });
    }
    const active = this.ensureActiveSource(clientId, mapping.inputId);
    if (!active) return;
    if (active.decoder) {
      active.decoder.stdin.write(payload);
      return;
    }
    this.writeIngest(clientId, active, payload);
  }

  /** Hand PCM to the ingest, dropping it while the ingest has not drained. */
  private writeIngest(clientId: string, active: ActiveSource, payload: Buffer): void {
    if (active.droppingBackpressure) {
      return;
    }
    if (!active.stream.write(payload)) {
      active.droppingBackpressure = true;
      active.stream.once('drain', () => {
        const current = this.activeSources.get(clientId);
        if (current === active) {
          current.droppingBackpressure = false;
        }
      });
      const mapping = this.mappings.get(clientId);
      this.log.debug('sendspin line-in backpressure drop', { clientId, inputId: mapping?.inputId });
    }
  }

  private ensureActiveSource(clientId: string, inputId: string): ActiveSource | null {
    const existing = this.activeSources.get(clientId);
    if (existing?.inputId === inputId) {
      return existing;
    }
    if (existing) {
      this.stopActiveSource(clientId, 'sendspin-replaced');
    }

    const session = sendspinCore.getSessionByClientId(clientId);
    if (!session) {
      return null;
    }
    /*
     * The announced stream format wins over anything advertised in the hello.
     * `client_stream/start` describes the stream that is actually running, while
     * `supported_formats` is a vendor extension listing what the input *could*
     * deliver — a fallback for clients that never send the spec message.
     */
    const format =
      this.formatFromStream(session.getSourceStreamFormat())
      ?? this.resolveFormat(session.getSourceSupport() as unknown as {
        supported_formats?: Array<{ codec?: string; sample_rate: number; channels: number; bit_depth: number }>;
      } | null);
    const streamFormat = session.getSourceStreamFormat();
    const flac = !!format && this.isFlacCodec(streamFormat?.codec);
    const codecHeader = flac && streamFormat?.codecHeader ? Buffer.from(streamFormat.codecHeader, 'base64') : null;
    if (flac && !codecHeader?.length) {
      // roles/source/v1.md: a FLAC stream's `codec_header` carries the stream marker and
      // STREAMINFO, and its chunks are bare frames: without the header they cannot be decoded.
      this.log.warn('sendspin line-in FLAC stream announced without a codec header', { clientId, inputId });
      return null;
    }
    const stream = new PassThrough({ highWaterMark: 1024 * 64 });
    this.registry.start(inputId, stream, { format: format ?? undefined });
    const active: ActiveSource = { inputId, stream, format: format ?? undefined };
    this.activeSources.set(clientId, active);
    if (format && codecHeader) {
      active.decoder = this.startFlacDecoder(clientId, active, format, codecHeader);
    }
    this.log.info('sendspin line-in ingest started', { clientId, inputId, format, codec: flac ? 'flac' : 'pcm' });
    return active;
  }

  /**
   * Decode a source's FLAC stream into the ingest. The header goes in first, then every
   * chunk as it arrives; a decoder that dies ends the ingest like a stream end would.
   */
  private startFlacDecoder(
    clientId: string,
    active: ActiveSource,
    format: LineInIngestFormat,
    codecHeader: Buffer,
  ): DecoderHandle {
    const decoder = this.spawnDecoder(flacDecoderArgs(format), {
      onData: (chunk) => {
        if (this.activeSources.get(clientId) === active) {
          this.writeIngest(clientId, active, chunk);
        }
      },
      onExit: (code) => {
        if (this.activeSources.get(clientId) === active) {
          this.log.warn('sendspin line-in FLAC decoder exited', { clientId, inputId: active.inputId, code });
          this.stopActiveSource(clientId, 'sendspin-decoder-exited');
        }
      },
      onError: (message) => {
        this.log.warn('sendspin line-in FLAC decoder failed', { clientId, inputId: active.inputId, message });
      },
    });
    decoder.stdin.on('error', () => {
      /* the decoder went away; onExit ends the ingest */
    });
    decoder.stdin.write(codecHeader);
    return decoder;
  }

  private stopActiveSource(clientId: string, reason: string): void {
    const active = this.activeSources.get(clientId);
    if (!active) return;
    this.activeSources.delete(clientId);
    active.decoder?.terminate();
    this.ending.add(clientId);
    try {
      this.registry.stop(active.inputId, reason);
    } finally {
      this.ending.delete(clientId);
    }
    try {
      active.stream.end();
    } catch {
      /* ignore */
    }
    this.log.info('sendspin line-in ingest stopped', { clientId, inputId: active.inputId, reason });
  }

  private sendSourceCommand(clientId: string, command: SourceCommand): void {
    this.log.debug('sendspin line-in source command', { clientId, command });
    sendspinCore.sendServerCommand(clientId, { source: { command } });
  }

  /**
   * Send a transport control to the source device.
   *
   * `server/command.source.control` is a vendor extension: the spec object carries
   * only `command: start|stop`, so a control-only payload has no `command` at all and
   * a conformant client rejects the whole message. It therefore goes out only to a
   * client that explicitly advertised `controls` — silence is the safe default here,
   * not a best-effort send.
   */
  private sendSourceControl(clientId: string, command: LineInControlCommand): void {
    const session = sendspinCore.getSessionByClientId(clientId);
    const control = SOURCE_CONTROL_MAP[command];
    const supported = session?.getSourceSupport()?.controls ?? null;
    if (!supported || !supported.length) {
      this.log.debug('sendspin line-in control skipped; client advertised no controls', {
        clientId,
        command,
      });
      return;
    }
    if (!supported.includes(control)) {
      this.log.debug('sendspin line-in control skipped; unsupported by client', {
        clientId,
        command,
        supported,
      });
      return;
    }
    this.log.debug('sendspin line-in source control', { clientId, command });
    sendspinCore.sendServerCommand(clientId, { source: { control } });
  }

  private sendSourceSettings(clientId: string, inputId: string, command?: SourceCommand): boolean {
    const settings = this.resolveSourceSettings(inputId);
    if (!settings) {
      this.log.debug('sendspin line-in source settings skipped', { clientId, inputId });
      return false;
    }
    if (!command) {
      this.log.debug('sendspin line-in source settings skipped; command missing', { clientId, inputId });
      return false;
    }
    const sourcePayload = { command, vad: settings.vad };
    this.log.debug('sendspin line-in source settings', {
      clientId,
      inputId,
      command,
      vad: settings.vad ?? null,
    });
    sendspinCore.sendServerCommand(clientId, { source: sourcePayload } as any);
    return true;
  }

  private resolveMappings(): SendspinLineInMapping[] {
    const entries = this.resolveLineInInputs();
    const seen = new Set<string>();
    const mappings: SendspinLineInMapping[] = [];
    for (const entry of entries) {
      const source = entry.record?.source && typeof entry.record.source === 'object'
        ? (entry.record.source as Record<string, unknown>)
        : null;
      if (!source || String(source.type ?? '').toLowerCase() !== 'sendspin') {
        continue;
      }
      const clientId = this.resolveClientId(source);
      if (!clientId) {
        continue;
      }
      if (seen.has(clientId)) {
        this.log.warn('sendspin line-in client used by multiple inputs; ignoring duplicate', { clientId });
        continue;
      }
      mappings.push({ inputId: entry.id, clientId });
      seen.add(clientId);
    }
    return mappings;
  }

  private resolveLineInInputs(): Array<{ id: string; name: string; record: LineInInputConfig }> {
    const config = this.getConfigPort().getConfig();
    const entries = Array.isArray(config.inputs?.lineIn?.inputs)
      ? config.inputs!.lineIn!.inputs!
      : [];
    const macId = (config.system?.audioserver?.macId ?? '').trim().toUpperCase() || 'UNKNOWN';
    return entries.map((entry, index) => {
      const record = entry && typeof entry === 'object' ? (entry as LineInInputConfig) : {};
      const id = typeof record.id === 'string' && record.id.trim()
        ? record.id.trim()
        : `${macId}#${LINEIN_ID_START + index}`;
      const name = typeof record.name === 'string' && record.name.trim()
        ? record.name.trim()
        : `${DEFAULT_LINEIN_NAME}${index + 1}`;
      return { id, name, record };
    });
  }

  private resolveLineInInputConfig(inputId: string): LineInInputConfig | null {
    const match = this.resolveLineInInputs().find((entry) => entry.id === inputId);
    return match?.record ?? null;
  }

  private resolveSourceSettings(
    inputId: string,
  ): {
    vad?: { threshold_db?: number; hold_ms?: number };
  } | null {
    const entry = this.resolveLineInInputConfig(inputId);
    if (!entry) return null;
    const source = entry.source && typeof entry.source === 'object' ? (entry.source as Record<string, unknown>) : {};

    const parseNumeric = (value: unknown): number | null => {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    };

    const threshold = parseNumeric(source.vad_threshold_db);
    const hold = parseNumeric(source.vad_hold_ms);
    const vad =
      threshold != null || hold != null
        ? { ...(threshold != null ? { threshold_db: threshold } : {}), ...(hold != null ? { hold_ms: hold } : {}) }
        : null;

    if (!vad) return null;
    return { vad };
  }

  private resolveClientId(source: Record<string, unknown>): string | null {
    const raw =
      (typeof source.clientId === 'string' && source.clientId.trim())
        || (typeof source.client_id === 'string' && source.client_id.trim())
        || '';
    return raw ? raw.trim() : null;
  }

  private findMappingByInput(inputId: string): SendspinLineInMapping | null {
    for (const mapping of this.mappings.values()) {
      if (mapping.inputId === inputId) {
        return mapping;
      }
    }
    return null;
  }

  /**
   * Turn a `client_stream/start` format into an ingest format, or null if we can't take it.
   * A FLAC stream is decoded to PCM of its own rate, channels and bit depth.
   */
  private formatFromStream(format: SendspinSourceStreamFormat | null): LineInIngestFormat | null {
    if (!format || (!this.isPcmCodec(format.codec) && !this.isFlacCodec(format.codec))) {
      return null;
    }
    const { sampleRate, channels, bitDepth } = format;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null;
    if (!Number.isFinite(channels) || channels <= 0) return null;
    if (![16, 24, 32].includes(bitDepth)) {
      this.log.warn('sendspin line-in announced an unsupported bit depth', { bitDepth });
      return null;
    }
    const pcmFormat = pcmFormatFromBitDepth(bitDepth as 16 | 24 | 32) as LineInIngestFormat['pcmFormat'];
    return { sampleRate, channels, bitDepth, pcmFormat };
  }

  private resolveFormat(
    support: {
      supported_formats?: Array<{ codec?: string; sample_rate: number; channels: number; bit_depth: number }>;
    } | null,
  ):
    | LineInIngestFormat
    | null {
    const formats = Array.isArray(support?.supported_formats) ? support.supported_formats : [];
    for (const rawFormat of formats) {
      if (!rawFormat || !this.isPcmCodec(rawFormat.codec)) {
        continue;
      }
      const sampleRate = Number(rawFormat.sample_rate);
      const channels = Number(rawFormat.channels);
      const bitDepth = Number(rawFormat.bit_depth);
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) continue;
      if (!Number.isFinite(channels) || channels <= 0) continue;
      if (!Number.isFinite(bitDepth) || bitDepth <= 0) continue;
      if (![16, 24, 32].includes(bitDepth)) continue;
      const pcmFormat = pcmFormatFromBitDepth(bitDepth as 16 | 24 | 32) as LineInIngestFormat['pcmFormat'];
      return { sampleRate, channels, bitDepth, pcmFormat };
    }
    if (formats.length > 0) {
      this.log.warn('sendspin line-in no supported pcm format found', {
        advertisedFormats: formats.length,
      });
    }
    return null;
  }

  private isFlacCodec(codec: unknown): boolean {
    return String(codec ?? '').trim().toLowerCase() === 'flac';
  }

  private isPcmCodec(codec: unknown): boolean {
    const value = String(codec ?? '').trim().toLowerCase();
    if (!value) return true;
    if (value === 'pcm') return true;
    if (value.includes('pcm')) return true;
    return value === 's16le' || value === 's24le' || value === 's32le';
  }
}
