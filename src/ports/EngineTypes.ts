import type { SessionKey } from '@/ports/types/SessionKey';

/**
 * Audio that comes with the moments it has to sound at. `nextAt` is that of what is read next; `bySpeaker` when it is
 * what a speaker of the group plays by itself.
 */
export type HeardAlong = { nextAt(): number; bySpeaker?: boolean };

export type PlaybackSource =
  | {
      kind: 'file';
      path: string;
      loop?: boolean;
      preDelayMs?: number;
      /** Optional start offset in seconds. */
      startAtSec?: number;
      /** Whether ffmpeg should pace input with -re (default: true). */
      realTime?: boolean;
      /**
       * Native audio format of this file, when the caller knows it up front.
       *
       * Same purpose as the URL variant's: without it the engine cannot tell whether a conversion is
       * needed, so it resamples on the assumption that one is. For a local FLAC that already matches
       * the output that is soxr plus dither over every sample, for nothing.
       *
       * The library records this during its scan, from the same parse it does for tags, so declaring
       * it costs no extra read at playback time. Omit when unknown — the engine then behaves as
       * before.
       */
      nativeFormat?: {
        sampleRate: number;
        channels: number;
        /** Omit for lossy codecs; there is no original depth to preserve. */
        bitDepth?: 16 | 24 | 32;
        lossless: boolean;
        codecName?: string;
      };
      /**
       * How long this source is, when whoever resolved it already knows.
       *
       * The engine decodes nothing differently for it: the only thing it decides is whether ffmpeg's
       * input banner is worth asking for (see `FfmpegArgBuilder.getLogLevel`). A source that arrives
       * with neither a native format nor a duration is one we know nothing about, and that banner
       * states both — so the engine reads the length off ffmpeg rather than anyone guessing it.
       */
      knownDurationSec?: number;
    }
  | {
      kind: 'url';
      url: string;
      preDelayMs?: number;
      headers?: Record<string, string>;
      decryptionKey?: string;
      tlsVerifyHost?: string;
      inputFormat?: string;
      logLevel?: string;
      /** Optional start offset in seconds. */
      startAtSec?: number;
      /** Optional loudness gain in dB applied via an ffmpeg volume filter (e.g. Spotify normalisation). */
      gainDb?: number;
      realTime?: boolean;
      lowLatency?: boolean;
      restartOnFailure?: boolean;
      /**
       * Native audio format of this stream, when the provider knows it up front.
       * Lets the engine skip a pointless resample (e.g. Apple Music always serves
       * 44.1 kHz AAC-LC stereo, so resampling to a 48 kHz sink alters every sample
       * for nothing). Omit when unknown — the engine then resamples as before.
       *
       * Declaring this avoids a second HTTP request to probe the URL, which for
       * DRM-protected or single-use segment URLs is either wasteful or unsafe.
       */
      nativeFormat?: {
        sampleRate: number;
        channels: number;
        /** Omit for lossy codecs; there is no original depth to preserve. */
        bitDepth?: 16 | 24 | 32;
        lossless: boolean;
        codecName?: string;
      };
      /**
       * How long this source is, when whoever resolved it already knows.
       *
       * The engine decodes nothing differently for it: the only thing it decides is whether ffmpeg's
       * input banner is worth asking for (see `FfmpegArgBuilder.getLogLevel`). A source that arrives
       * with neither a native format nor a duration is one we know nothing about, and that banner
       * states both — so the engine reads the length off ffmpeg rather than anyone guessing it.
       */
      knownDurationSec?: number;
    }
  | {
      kind: 'pipe';
      path: string;
      preDelayMs?: number;
      format?: 's16le' | 's24le' | 's32le' | 's16be' | 'f32le';
      /**
       * The width actually in use, when the samples are narrower than the words carrying them.
       *
       * A pipe has to be declared wide enough for the worst case it may carry, so a 16-bit master
       * travelling in 24-bit words is padded rather than resolved. Without this the source would be
       * described by the size of its container and claim a resolution it never had.
       */
      bitDepth?: 16 | 24 | 32;
      sampleRate?: number;
      channels?: number;
      /** Whether ffmpeg should pace input with -re (default: true). */
      realTime?: boolean;
      /** Optional shared readable stream to feed directly (bypasses URL). */
      stream?: NodeJS.ReadableStream;
      /**
       * One stream for track after track, moved on by whoever fills it. The length of the track it
       * is on is then not the length of the stream. For the outputs; the engine has no use for it.
       */
      spansTracks?: boolean;
      /**
       * The sound of a source the room's speaker plays by itself, for the other rooms of its group. `nextAt` is when
       * the first frame nobody has read yet sounds there, in milliseconds on `performance.now()`.
       */
      heardAlong?: HeardAlong;
    }
;

export type OutputProfile = 'mp3' | 'aac' | 'pcm' | 'opus' | 'flac';

export type EngineInputSpec =
  | {
      kind: 'file';
      path: string;
      loop?: boolean;
      preDelayMs?: number;
      /** Optional start offset in seconds. */
      startAtSec?: number;
      /** Whether ffmpeg should pace input with -re (default: true). */
      realTime?: boolean;
      /** Native format of the file when the caller knows it — see `PlaybackSource`. */
      nativeFormat?: {
        sampleRate: number;
        channels: number;
        bitDepth?: 16 | 24 | 32;
        lossless: boolean;
        codecName?: string;
      };
      /**
       * How long this source is, when whoever resolved it already knows.
       *
       * The engine decodes nothing differently for it: the only thing it decides is whether ffmpeg's
       * input banner is worth asking for (see `FfmpegArgBuilder.getLogLevel`). A source that arrives
       * with neither a native format nor a duration is one we know nothing about, and that banner
       * states both — so the engine reads the length off ffmpeg rather than anyone guessing it.
       */
      knownDurationSec?: number;
    }
  | {
      kind: 'url';
      url: string;
      preDelayMs?: number;
      headers?: Record<string, string>;
      decryptionKey?: string;
      tlsVerifyHost?: string;
      inputFormat?: string;
      logLevel?: string;
      /** Optional start offset in seconds. */
      startAtSec?: number;
      /** Optional loudness gain in dB applied via an ffmpeg volume filter (e.g. Spotify normalisation). */
      gainDb?: number;
      realTime?: boolean;
      lowLatency?: boolean;
      restartOnFailure?: boolean;
      /**
       * Native audio format of this stream, when the provider knows it up front.
       * Lets the engine skip a pointless resample (e.g. Apple Music always serves
       * 44.1 kHz AAC-LC stereo, so resampling to a 48 kHz sink alters every sample
       * for nothing). Omit when unknown — the engine then resamples as before.
       *
       * Declaring this avoids a second HTTP request to probe the URL, which for
       * DRM-protected or single-use segment URLs is either wasteful or unsafe.
       */
      nativeFormat?: {
        sampleRate: number;
        channels: number;
        /** Omit for lossy codecs; there is no original depth to preserve. */
        bitDepth?: 16 | 24 | 32;
        lossless: boolean;
        codecName?: string;
      };
      /**
       * How long this source is, when whoever resolved it already knows.
       *
       * The engine decodes nothing differently for it: the only thing it decides is whether ffmpeg's
       * input banner is worth asking for (see `FfmpegArgBuilder.getLogLevel`). A source that arrives
       * with neither a native format nor a duration is one we know nothing about, and that banner
       * states both — so the engine reads the length off ffmpeg rather than anyone guessing it.
       */
      knownDurationSec?: number;
    }
  | {
      kind: 'pipe';
      path: string;
      preDelayMs?: number;
      stream?: NodeJS.ReadableStream;
      /** See `PlaybackSource`. */
      heardAlong?: HeardAlong;
      label?: string;
      format?: 's16le' | 's24le' | 's32le' | 's16be' | 'f32le';
      /** The width actually in use, when narrower than the words carrying it. */
      bitDepth?: 16 | 24 | 32;
      sampleRate?: number;
      channels?: number;
      /** Whether ffmpeg should pace input with -re (default: true). */
      realTime?: boolean;
    }
  | { kind: 'silence' };

export type EngineOutputSpec = {
  profile: OutputProfile;
  sampleRate: number;
  channels: number;
  pcmBitDepth?: 16 | 24 | 32;
  prebufferBytes: number;
  fixedGainDb?: number;
  http?: { userAgent?: string; timeoutMs?: number; headers?: Record<string, string> } | null;
};

export type EngineHandoffSpec = {
  waitProfile?: OutputProfile;
  timeoutMs?: number;
};

export type EngineEqualizerSpec = {
  /** 10 dB values aligned with ISO bands (31 Hz .. 16 kHz). */
  bands: ReadonlyArray<number>;
};

export type EngineStartOptions = {
  /** Engine session key. For zone playback this is the zoneId (see SessionKey). */
  zoneId: SessionKey;
  input: EngineInputSpec;
  outputs: EngineOutputSpec[];
  handoff?: EngineHandoffSpec | null;
  /** Apply built-in 10-band EQ to all outputs in this start call. */
  equalizer?: EngineEqualizerSpec | null;
};

/**
 * Every way this server can alter the audio, as data.
 *
 * The player's signal path used to be built from two booleans (`bitPerfect`, `dspApplied`), which is
 * enough to say *whether* something happened and nothing about what — and "DSP applied" over a chain
 * that might have resampled, requantised, gained, delayed, equalised or re-encoded is exactly the
 * vagueness a technical readout exists to remove.
 *
 * Read straight off the `FilterStage[]` that produced the command line, so a stage cannot be described
 * as absent while its filter is in the args, nor described with settings the running filter does not
 * have. Anything added to `buildFilterChain` belongs here in the same commit.
 */
export interface ProcessingChain {
  /** soxr engaged: rate, channel count or depth had to change (or a filter forced the path). */
  resampled: boolean;
  /** The resampler's own settings, when it ran. */
  resampler: { name: string; precision: number; cutoff: number } | null;
  /** Sample depth changed — the source declared one and the output carries another. */
  requantised: boolean;
  /** Channel count changed: a downmix or an upmix. */
  channelsRemapped: boolean;
  /** The output codec re-encodes rather than carrying samples (aac, mp3, opus). */
  reencoded: boolean;
  /** The zone's 10-band equalizer, when any band is off zero. */
  equalizer: { bands: number[] } | null;
  /**
   * Gain in dB, split by where it comes from: the source's own loudness normalisation (Spotify sends
   * one) and the output's fixed trim. `0` means untouched — this is not the zone's volume, which the
   * player applies at the device and never here.
   */
  gainDb: { source: number; output: number } | null;
  /** Pre-delay in ms, for aligning a source against another output. */
  delayMs: number | null;
  /** Dither method used at the final requantisation, or null when nothing lost width. */
  dither: string | null;
  /**
   * Attenuation applied ahead of a boosting equalizer so it cannot clip, in dB (negative). Null when
   * nothing needed it — a flat or cut-only curve, or a chain where the equalizer runs on ffmpeg's
   * command line and no headroom is managed at all.
   */
  headroomDb: number | null;
}
