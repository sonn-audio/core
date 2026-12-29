import { PassThrough, pipeline, type Readable } from 'node:stream';
import { PcmResampler } from '@/shared/audio/pcmResampler';
import { createLogger } from '@/shared/logging/logger';
import type { EnginePort } from '@/ports/EnginePort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { zoneSessionKey, type SessionKey } from '@/ports/types/SessionKey';
import { placeOf, setPlaceOf, type MusicPlace } from '@/ports/types/musicClock';
import type { AudioOutputSettings } from '@/ports/types/audioFormat';

/** The one rate AirPlay and BeoLink send, at 16 bits. */
const SAMPLE_RATE = 44_100;

/**
 * Minimal shared PCM stream session for AirPlay.
 * Keeps a single subscriber to the audio engine alive across track changes
 * so outputs do not thrash the engine with new readers.
 */
export class AirplayStreamSession {
  private readonly log = createLogger('Output', 'AirPlayStreamSession');
  private stream: PassThrough | null = null;
  private source: Readable | null = null;
  private place: MusicPlace | null = null;
  private nextPlace: MusicPlace | null = null;
  /** Whether anything was put into the shared stream yet. */
  private fed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private sourceKey: string | null = null;
  private onResubscribe: ((stream: PassThrough) => void) | null = null;

  /**
   * @param musicKey The key of the music the room plays now, asked at every subscribe: a room in
   *   a group plays the group's music.
   * @param followsOthers Whether outputs of another kind play the same music.
   * @param isHeard Whether anyone reads it. A stream nobody reads fills up and holds back the music for all others,
   *   so once what it had has ended it does not go on to the next.
   */
  constructor(
    private readonly zoneId: number,
    private readonly engine: EnginePort,
    private readonly musicKey: () => SessionKey = () => zoneSessionKey(zoneId),
    private readonly followsOthers: () => boolean = () => false,
    private readonly isHeard: () => boolean = () => true,
  ) {}

  /**
   * Called on a track-change source swap with the fresh shared stream, so the
   * consumer (RaopSender) can flush its device buffer and re-bind — dropping the
   * old track's buffered tail at the seam instead of playing it out.
   */
  public setOnResubscribe(cb: (stream: PassThrough) => void): void {
    this.onResubscribe = cb;
  }

  /** Where in the music the shared stream begins; null when that is not known, as after a reconnect within it. */
  public get startsAt(): MusicPlace | null {
    return this.place;
  }

  /**
   * Obtain a PCM PassThrough for this zone. Keeps a persistent stream open so
   * AirPlay does not see end-of-stream on track switches.
   */
  public getStream(): PassThrough | null {
    if (this.stream && !this.stream.destroyed) {
      this.ensureSource();
      return this.stream;
    }
    this.stream = this.createGuardedStream();
    this.ensureSource();
    return this.stream;
  }

  private createGuardedStream(): PassThrough {
    // Small HWM on purpose. Backpressure (the RaopSender pausing its read when its
    // ring is full) backs audio UP into the engine subscriber rather than pooling
    // it here. On a track handoff the engine destroys the old subscriber (and its
    // buffered audio) — so a small buffer here means little stale old-track PCM
    // survives the seam. The sender's own ~0.5s ring still smooths playback.
    const next = new PassThrough({ highWaterMark: 1024 * 16 });
    this.fed = false;
    next.once('close', () => {
      if (this.stream === next) this.stream = null;
    });
    next.once('error', (err) => {
      this.log.warn('airplay stream session error', {
        zoneId: this.zoneId,
        message: err instanceof Error ? err.message : String(err),
      });
      if (this.stream === next) this.stream = null;
    });
    return next;
  }

  public setPlaybackSource(
    playbackSource: PlaybackSource | null,
    outputSettings: AudioOutputSettings,
  ): void {
    const nextKey =
      playbackSource?.kind === 'url'
        ? [
            playbackSource.url,
            playbackSource.inputFormat ?? '',
            String(outputSettings.sampleRate),
            String(outputSettings.channels),
            String(outputSettings.pcmBitDepth),
          ].join('|')
        : (playbackSource?.kind ?? null);
    if (nextKey === this.sourceKey) {
      return;
    }
    this.sourceKey = nextKey;
    if (this.stream && !this.stream.destroyed) {
      this.ensureSource();
    }
  }

  /**
   * Proactive track-change swap (driven by the playback track-change event, like
   * the sendspin output). The engine has already made the new session active, so
   * we subscribe to it NOW instead of waiting ~1.2s for the old subscriber to
   * drain and emit 'end'. Drops the old source + shared-stream backlog and lets
   * the consumer flush its device buffer — so almost no old-track audio survives
   * the seam. No-op if the new session isn't subscribable yet; the reactive
   * reconnect path then handles it.
   */
  public switchTrack(): void {
    if (!this.stream || this.stream.destroyed) {
      return;
    }
    const next = this.createSourceStream(true); // prime: new session, new track from start
    if (!next) {
      return; // new session not ready; reactive 'end' path will reconnect
    }
    const oldSource = this.source;
    const oldStream = this.stream;
    // Fresh shared stream (drop the old track's backlog) + flush/re-bind consumer.
    this.startOver(next);
    // Stop feeding the old track immediately. The old source's end/close is now
    // guarded (this.source !== old) so it won't trigger a duplicate reconnect.
    if (oldSource && !oldSource.destroyed) {
      try {
        oldSource.destroy();
      } catch {
        /* ignore */
      }
    }
    if (oldStream && !oldStream.destroyed) {
      try {
        oldStream.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  /** Reads anew when it is no longer known where in the music the shared stream is, for others who are to be in step. */
  public findPlace(): void {
    if (this.fed && !this.place && this.followsOthers()) this.switchTrack();
  }

  private startOver(next: Readable): void {
    this.stream = this.createGuardedStream();
    this.place = this.nextPlace;
    setPlaceOf(this.stream, this.place);
    this.onResubscribe?.(this.stream);
    this.attachSource(next);
  }

  private ensureSource(): void {
    if (!this.stream || this.stream.destroyed) return;
    if (this.source && !this.source.destroyed && !this.source.readableEnded) {
      return;
    }
    const next = this.createSourceStream();
    if (!next) {
      this.source = null;
      this.scheduleReconnect();
      return;
    }
    this.attachSource(next);
  }

  private createSourceStream(primeWithBuffer = false): Readable | null {
    // Engine stream only. We deliberately do NOT fall back to a local decoder when
    // the engine has no session: at a track boundary the engine session for the old
    // track ends (EOF) before the next track's session exists, and a local fallback
    // would re-decode the OLD track's URL from the start (no seek) — heard as "a bit
    // of the start of the previous track". Returning null lets the reconnect retry
    // until the next track's session is up (brief silence during the fetch, which is
    // the acceptable behaviour). primeWithBuffer is TRUE only for the proactive
    // switchTrack swap (new handoff session → new track from its start, paired with
    // the device flush); FALSE for the reactive reconnect (live-only, no replay).
    // In step with others the buffer is always asked for: what they play now is in it, and
    // what is behind them is left out.
    const key = this.musicKey();
    const stream = this.engine.createStream(key, 'pcm', { label: 'airplay', primeWithBuffer: primeWithBuffer || this.followsOthers() });
    if (!stream) return null;
    this.nextPlace = placeOf(stream);
    // A group's music has the format of the room it came from, which can be a speaker with more to it.
    const format = this.engine
      .getSessionStats(key)
      .filter(({ profile }) => profile === 'pcm')
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!format || (format.sampleRate === SAMPLE_RATE && format.pcmBitDepth === 16 && format.channels === 2)) return stream;
    this.log.info('music converted for a speaker of one format', { zoneId: this.zoneId, sampleRate: format.sampleRate, bitDepth: format.pcmBitDepth });
    return pipeline(stream, new PcmResampler(format, SAMPLE_RATE), () => undefined);
  }

  private attachSource(next: Readable): void {
    this.clearReconnect();
    this.reconnectAttempts = 0;
    this.source = next;
    this.place = this.fed ? null : this.nextPlace;
    if (this.stream) setPlaceOf(this.stream, this.place);
    next.on('data', (chunk: Buffer) => {
      if (!chunk?.length || !this.stream || this.stream.destroyed) return;
      this.fed = true;
      // Honor backpressure: when the shared stream's buffer is full (the RaopSender
      // paused its read because the device can't keep up), pause this engine
      // subscriber so the engine pacer throttles ffmpeg to realtime instead of
      // over-producing into an overflowing buffer. Resume on drain.
      if (!this.stream.write(chunk)) {
        next.pause();
        this.stream.once('drain', () => {
          if (this.source === next) next.resume();
        });
      }
    });
    const cleanup = () => {
      // Only reconnect if this is still the current source. If a proactive
      // track-change swap already attached a newer source, the old source's
      // end/close must NOT trigger another subscribe (that was the old churn).
      if (this.source !== next) {
        return;
      }
      this.source = null;
      this.scheduleReconnect();
    };
    next.once('end', cleanup);
    next.once('close', cleanup);
    next.once('error', (err) => {
      this.log.warn('airplay source stream error', {
        zoneId: this.zoneId,
        message: err instanceof Error ? err.message : String(err),
      });
      cleanup();
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.stream || this.stream.destroyed) {
      return;
    }
    // First attempt is immediate so a track handoff (old engine session ends,
    // new one is already up) re-subscribes without an audible gap — otherwise the
    // wait shows up as a small hiccup + a sliver of the previous track at the
    // seam. Only back off if the new session isn't ready yet.
    const delay = this.reconnectAttempts === 0 ? 0 : Math.min(1000, this.reconnectAttempts * 100);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stream || this.stream.destroyed) return;
      if (!this.isHeard()) {
        this.stream.destroy();
        return;
      }
      const next = this.createSourceStream();
      if (next) {
        // In step with others only what is heard next counts, not what is left of the stream before.
        const { stream } = this;
        if (this.followsOthers()) {
          this.startOver(next);
          stream.destroy();
        } else this.attachSource(next);
        return;
      }
      this.reconnectAttempts += 1;
      this.scheduleReconnect();
    }, delay);
  }

  private clearReconnect(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  public dispose(): void {
    this.clearReconnect();
    if (this.source && !this.source.destroyed) {
      try {
        this.source.destroy();
      } catch {
        /* ignore */
      }
    }
    this.source = null;
    if (this.stream && !this.stream.destroyed) {
      try {
        this.stream.destroy();
      } catch {
        /* ignore */
      }
    }
    this.stream = null;
  }
}
