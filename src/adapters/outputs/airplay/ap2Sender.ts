import { randomBytes } from 'node:crypto';
import {
  AirPlayConnection,
  NtpTimingResponder,
  PtpEngine,
  RealtimeSender,
  createIdentity,
  setVolume as sendVolume,
  setMetadata as sendMetadata,
  setArtwork as sendArtwork,
  setProgress as sendProgress,
  progressPoints,
  flush,
  setupRealtimeStream,
  FRAMES_PER_PACKET,
  type SenderIdentity,
} from '@sonn-audio/node-airplay';
import { ntpNow } from '@sonn-audio/node-airplay';
import { createLogger } from '@/shared/logging/logger';
import { collapseRepeats } from '@/shared/logging/collapseRepeats';
import type { AirplaySender } from '@/adapters/outputs/airplay/airplaySender';
import { ntpToUnixMs } from '@/adapters/outputs/airplay/raopSender';
import { PcmRing } from '@/adapters/outputs/airplay/pcmRing';
import { ALONE, InStepSource, type InStep } from '@/adapters/outputs/airplay/inStepSource';
import { PacketClock } from '@/adapters/outputs/airplay/packetClock';

const BYTES_PER_FRAME = 4; // s16le stereo
const BYTES_PER_PACKET = FRAMES_PER_PACKET * BYTES_PER_FRAME;
/**
 * How far ahead of the render point audio is handed over. The receiver plays a
 * sample this long after we send it, so this single number is the output's
 * latency, the delay before the first sound, AND how much of the previous track
 * a skip still plays out (the realtime path has no device-side flush yet).
 *
 * The reference sender defaults to 2000 ms for resilience; that costs about six
 * seconds before a start is audible, which is not what this server's AirPlay
 * zones are tuned for — the RAOP path deliberately sits near 750 ms. The
 * receiver's own window bottoms out at latencyMin (11025 frames = 250 ms), so
 * 500 ms leaves headroom above the floor while keeping start and skip snappy.
 */
const LEAD_MS = 500;
/**
 * PCM buffered before the stream is set up. The receiver drops the control
 * channel when a stream SETUP is not followed promptly by audio, so the buffer
 * has to be filled BEFORE the session is built, never after (measured: four
 * seconds of silence between SETUP and the first packet ends the session, and
 * the sender keeps streaming into the void with nothing to show for it).
 */
const PRIME_MS = 400;
const SEND_TICK_MS = 4;
/**
 * How long a pause lasts before the receiver is told of it. Zero: the receiver
 * and its app show the pause at once; a wait of five seconds showed it too
 * late to be of use.
 */
const PAUSE_FLUSH_DELAY_MS = 0;

/**
 * One PTP grandmaster for the whole process.
 *
 * UDP 319/320 can only be bound once, and a single grandmaster can serve every
 * receiver, so sessions register themselves as peers instead of each running an
 * engine. This is also what a synchronised group will need later: members that
 * share one clock share a timeline by construction.
 */
class SharedPtp {
  private engine: PtpEngine | null = null;
  private starting: Promise<PtpEngine | null> | null = null;
  private readonly identity: SenderIdentity = createIdentity(randomBytes(8));
  private readonly log = createLogger('Output', 'AirPlay2/PTP');

  public get senderIdentity(): SenderIdentity {
    return this.identity;
  }

  /** Start the engine if it is not up yet, and serve `peer` from it. */
  public async acquire(peer: string): Promise<PtpEngine | null> {
    if (this.engine) {
      this.engine.addPeer(peer);
      return this.engine;
    }
    if (!this.starting) {
      this.starting = this.startEngine();
    }
    const engine = await this.starting;
    engine?.addPeer(peer);
    return engine;
  }

  public release(peer: string): void {
    this.engine?.removePeer(peer);
  }

  private async startEngine(): Promise<PtpEngine | null> {
    const engine = new PtpEngine({
      clockId: this.identity.clockId,
      peers: [],
      onLog: (message) => this.log.debug('ptp', { message }),
    });
    try {
      await engine.start();
      this.engine = engine;
      this.log.info('PTP grandmaster started', { clockId: this.identity.clockId.toString(16) });
      return engine;
    } catch (err) {
      // Almost always the privileged ports. An AirPlay 2 session without PTP
      // connects, reports healthy and renders silence on an Apple receiver, so
      // this has to fail loudly rather than fall back.
      this.log.error('PTP grandmaster could not start; AirPlay 2 output is unavailable', {
        message: err instanceof Error ? err.message : String(err),
        hint: 'UDP 319/320 need root or CAP_NET_BIND_SERVICE',
      });
      this.starting = null;
      return null;
    }
  }
}

const sharedPtp = new SharedPtp();

/**
 * A shared playback instant `prebufferMs` from now, as NTP time.
 *
 * Every member of a sync group is handed the same value, so they map the same
 * frame to the same moment however far ahead each one runs.
 */
export function computeGroupAnchorNtp(prebufferMs: number): bigint {
  return ntpNow() + (BigInt(Math.max(0, Math.round(prebufferMs))) * (1n << 32n)) / 1000n;
}

export interface Ap2SenderConfig {
  host: string;
  port?: number;
  password?: string;
  /** Name the receiver shows for the session. */
  name?: string;
  /**
   * The output's remote-control identity (#504), sent on every request so the
   * receiver can report its own volume changes back to us.
   */
  dacp?: { dacpId: string; activeRemote: string };
  onUnavailable?: (reason: string) => void;
  inStep?: InStep;
}

/**
 * Drives a single AirPlay 2 receiver over node-airplay: HAP pairing, an
 * encrypted control channel, PTP timing and an encrypted realtime RTP stream.
 *
 * The shape mirrors {@link RaopSender} so an output can hold either without
 * knowing which — see {@link AirplaySender}.
 */
export class Ap2Sender implements AirplaySender {
  private readonly log = createLogger('Output', 'Ap2Sender');
  private connection: AirPlayConnection | null = null;
  private sender: RealtimeSender | null = null;
  private ptp: PtpEngine | null = null;

  private readonly ring = new PcmRing();
  private readonly source: InStepSource;
  /** When the first packet of the session sounds, on `performance.now()`, where the clock is the receiver's timeline. */
  private firstSoundsAt = 0;
  /** The session went on after a pause: its timeline ran on meanwhile, and when a packet sounds is no longer known. */
  private displaced = false;
  /** Counts pauses and stops, as one that comes while a session opens anew finds nothing to end. */
  private halts = 0;

  private sendTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private readonly clock = new PacketClock(FRAMES_PER_PACKET, BYTES_PER_PACKET);
  private currentVolume = 30;
  private starting = false;
  private paused = false;
  /** Wall-clock instant the first sample must be audible, for a synced group. */
  private groupStartUnixMs: number | null = null;
  private ntpResponder: NtpTimingResponder | null = null;
  private timing: 'ptp' | 'ntp' = 'ptp';
  /** The receiver was told of the pause, so the audio that follows starts afresh. */
  private flushed = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly pauseFlushDelayMs = PAUSE_FLUSH_DELAY_MS;

  constructor(
    private readonly config: Ap2SenderConfig,
    private readonly context: { zoneId: number; zoneName: string },
  ) {
    this.source = new InStepSource(this.ring, config.inStep ?? ALONE);
  }

  public isRunning(): boolean {
    return this.sender !== null;
  }

  public getLatencyMs(): number {
    return LEAD_MS;
  }

  public async start(source: NodeJS.ReadableStream, volume: number): Promise<boolean> {
    this.currentVolume = clampVolume(volume, this.currentVolume);
    this.paused = false;

    if (this.sender) {
      this.ring.attach(source);
      return true;
    }
    if (this.starting) {
      return false;
    }
    this.starting = true;
    try {
      // Fill the ring FIRST: the session must not sit idle after its stream
      // SETUP (see PRIME_MS).
      this.ring.attach(source);
      const primed = await this.ring.waitForPrime(PRIME_MS);
      if (!primed) {
        this.log.warn('no PCM arrived; not opening an AirPlay 2 session', this.context);
        this.ring.detach();
        return false;
      }
      return await this.openSession();
    } finally {
      this.starting = false;
    }
  }

  /**
   * Start as a member of a sync group.
   *
   * `basePlayNtp` is the shared instant every member is handed, in the
   * NTP fixed point the RAOP path uses (seconds since 1900 << 32 | fraction).
   * Our PTP timeline is the host's realtime clock, the same base, so the two
   * protocols can express one instant — which is what lets a mixed group of
   * AirPlay 1 and AirPlay 2 zones line up.
   *
   * A track change inside a running group arrives with `reAnchor` false: the
   * session and its timeline stay, only the source is swapped, or every track
   * boundary would cost a re-anchor.
   */
  public async startForGroup(
    source: NodeJS.ReadableStream,
    volume: number,
    basePlayNtp: bigint,
    reAnchor: boolean,
  ): Promise<boolean> {
    if (this.sender && !reAnchor) {
      this.rebind(source);
      // A new track for a paused group: without this the leader stays paused, never drains its
      // share of the group's stream, and every member runs dry.
      if (this.paused) {
        this.resume(source);
      }
      return true;
    }
    if (this.sender && reAnchor) {
      this.stop();
    }
    // A group starts every room from the same frame of its stream. What this room still holds from before, as a
    // leader does after a pause (the members' senders were stopped and emptied), would play first and put it behind.
    this.ring.clear();
    this.groupStartUnixMs = ntpToUnixMs(basePlayNtp);
    try {
      return await this.start(source, volume);
    } finally {
      this.groupStartUnixMs = null;
    }
  }

  /**
   * Stop sending, and once the pause has lasted, tell the receiver. A stream
   * that only goes quiet leaves the receiver playing as far as it knows: its
   * app shows play, and its own play/pause key sends pause again instead of
   * play. A FLUSH is what it takes as a pause; see {@link PAUSE_FLUSH_DELAY_MS}
   * for why it waits.
   */
  public pause(): void {
    const wasPaused = this.paused;
    this.paused = true;
    this.halts += 1;
    this.stopSendLoop();
    // The timeline of a session runs on through a pause, and what follows would be placed in the past. Alone nobody
    // can tell; next to others the session is opened anew.
    if (this.config.inStep?.isWanted()) {
      this.closeSession();
      return;
    }
    if (wasPaused || !this.sender) {
      return;
    }
    this.clearFlushTimer();
    const timer = setTimeout(() => {
      this.flushTimer = null;
      this.flushReceiver();
    }, this.pauseFlushDelayMs);
    timer.unref?.();
    this.flushTimer = timer;
  }

  public receiverKnowsPaused(): boolean {
    return this.flushed;
  }

  /**
   * Go on from where the pause cut. After a FLUSH the audio that follows is
   * marked as a fresh start, as a receiver that has just joined is sent it.
   * Play then takes about two seconds on a BeoSound Shape, which buffers anew
   * after a FLUSH; leaving the mark out made no difference to that.
   */
  public resume(source: NodeJS.ReadableStream): void {
    this.paused = false;
    this.clearFlushTimer();
    this.ring.attach(source);
    if (this.sender) {
      if (this.flushed) {
        this.sender.markDiscontinuity();
        this.flushed = false;
      }
      this.displaced = true;
      this.startSendLoop();
    }
  }

  private flushReceiver(): void {
    const connection = this.connection;
    const sender = this.sender;
    if (!this.paused || !connection || !sender) {
      return;
    }
    this.flushed = true;
    void flush(connection.rtsp, connection.sessionUrl, sender.flushPoint).catch((err: unknown) =>
      this.log.debug('pause not passed on to the receiver', {
        ...this.context,
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  public clearBuffer(): void {
    this.ring.clear();
  }

  public rebind(source: NodeJS.ReadableStream): void {
    // Drop what is still queued from the old track: keeping it would play the
    // previous track's tail over the new one. What the receiver already holds
    // (up to LEAD_MS) still plays out — the realtime path has no flush yet, so
    // the lead is what bounds that.
    this.ring.clear();
    this.ring.attach(source);
  }

  public async setVolume(volume: number): Promise<void> {
    this.currentVolume = clampVolume(volume, this.currentVolume);
    const connection = this.connection;
    if (!connection) {
      return;
    }
    try {
      await sendVolume(connection.rtsp, connection.sessionUrl, this.currentVolume);
    } catch (err) {
      this.log.debug('volume not applied', {
        ...this.context,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Track metadata, pushed as a DMAP blob over the control channel.
   *
   * Apple's own now-playing screen rides the MediaRemote channel, which needs
   * credentials from a PIN pairing and so is out of reach of a transiently
   * paired session; this is the path that is open, and some receivers withhold
   * audio until they have had it.
   */
  public updateMetadata(payload: {
    title?: string;
    artist?: string;
    album?: string;
    cover?: { data: Buffer; mime?: string };
    elapsedMs?: number;
    durationMs?: number;
  }): void {
    const connection = this.connection;
    const sender = this.sender;
    if (!connection || !sender) {
      return;
    }
    const position = sender.rtpPosition;
    void sendMetadata(
      connection.rtsp,
      connection.sessionUrl,
      {
        title: payload.title,
        artist: payload.artist,
        album: payload.album,
        ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
      },
      position,
    ).catch((err: unknown) => this.logMetadataFailure('metadata', err));

    if (payload.cover?.data?.length) {
      void sendArtwork(
        connection.rtsp,
        connection.sessionUrl,
        payload.cover.mime ?? 'image/jpeg',
        payload.cover.data,
        position,
      ).catch((err: unknown) => this.logMetadataFailure('artwork', err));
    }
  }

  /**
   * Where playback is in the track, for the receiver's progress bar. Measured at
   * the frame heard now, which is the lead behind the frame being sent.
   */
  public setProgress(elapsedMs: number, durationMs: number): void {
    const connection = this.connection;
    const sender = this.sender;
    if (!connection || !sender || !(durationMs > 0)) {
      return;
    }
    const heard = sender.rtpPosition - Math.round((LEAD_MS / 1000) * 44_100);
    void sendProgress(
      connection.rtsp,
      connection.sessionUrl,
      progressPoints(heard, elapsedMs, durationMs),
    ).catch((err: unknown) => this.logMetadataFailure('progress', err));
  }

  private logMetadataFailure(what: string, err: unknown): void {
    this.log.debug(`${what} not accepted`, {
      ...this.context,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  public stop(): void {
    this.halts += 1;
    this.stopSendLoop();
    this.ring.detach();
    this.ring.clear();
    this.closeSession();
  }

  private closeSession(): void {
    this.sender?.stop();
    this.sender = null;
    this.connection?.close();
    this.connection = null;
    if (this.ptp) {
      sharedPtp.release(this.config.host);
      this.ptp = null;
    }
    this.ntpResponder?.stop();
    this.ntpResponder = null;
    this.timing = 'ptp';
    this.flushed = false;
    this.clearFlushTimer();
    this.log.info('AirPlay 2 sender stopped', this.context);
  }

  // -- session ---------------------------------------------------------------

  private async openSession(): Promise<boolean> {
    const identity = sharedPtp.senderIdentity;
    this.ptp = await sharedPtp.acquire(this.config.host);
    if (!this.ptp) {
      this.config.onUnavailable?.('PTP timing unavailable (needs UDP 319/320)');
      return false;
    }

    try {
      let connection = await AirPlayConnection.open({
        host: this.config.host,
        ...(this.config.port !== undefined ? { port: this.config.port } : {}),
        ...(this.config.password !== undefined ? { password: this.config.password } : {}),
        identity: identity.bytes,
        onEvent: (event) => this.handleSessionEvent(event),
        ...(this.config.dacp ? { dacp: this.config.dacp } : {}),
      });
      this.connection = connection;
      let session = await connection.setupSession(this.config.name ?? 'sonn');

      // A receiver that answers the PTP SETUP with a real timing port wants the NTP
      // lane, so redo the session there. Never for all: Apple receivers are silent on
      // NTP timing, and Shairport Sync refuses it.
      if (session.wantsNtpTiming) {
        this.log.info('receiver asked for NTP timing; re-running the session on that lane', {
          ...this.context,
          host: this.config.host,
        });
        connection.close();
        this.ntpResponder = new NtpTimingResponder();
        const timingPort = await this.ntpResponder.start();
        const ntpConnection = await AirPlayConnection.open({
          host: this.config.host,
          ...(this.config.port !== undefined ? { port: this.config.port } : {}),
          ...(this.config.password !== undefined ? { password: this.config.password } : {}),
          identity: identity.bytes,
          onEvent: (event) => this.handleSessionEvent(event),
          ...(this.config.dacp ? { dacp: this.config.dacp } : {}),
        });
        this.connection = ntpConnection;
        // Everything past here talks to the receiver, and the connection it was
        // reached on just changed. Keeping the old one in hand leaves the rest
        // of the setup addressing a socket that was closed two lines ago.
        connection = ntpConnection;
        session = await ntpConnection.setupSession(this.config.name ?? 'sonn', {
          timing: 'ntp',
          timingPort,
        });
        this.timing = 'ntp';
      } else {
        // The receiver has just been told whose clock to follow. The next Announce can be
        // a second away, and the audio is not: it then starts before the receiver has the
        // clock, and the beginning of a short alert is not heard (#528).
        this.ptp.syncPeer(this.config.host);
      }

      // Bound before the stream is set up, so they have to be released by hand
      // when anything after this throws: only a sender that got as far as being
      // constructed will ever close them itself, and a retry loop that leaks two
      // sockets a go eats the process.
      const sockets = await RealtimeSender.bindSockets();
      let stream;
      try {
        stream = await setupRealtimeStream(connection.rtsp, connection.sessionUrl, {
          audioKey: connection.hap.sharedSecret,
          localDataPort: sockets.dataPort,
          localControlPort: sockets.controlPort,
          streamConnectionId: Math.floor(Math.random() * 0x7fff_ffff),
        });
        await sendVolume(connection.rtsp, connection.sessionUrl, this.currentVolume);
      } catch (err) {
        sockets.data.close();
        sockets.control.close();
        throw err;
      }

      this.sender = new RealtimeSender(
        {
          host: this.config.host,
          dataPort: stream.dataPort,
          controlPort: stream.controlPort,
          audioKey: connection.hap.sharedSecret,
          ptp: this.ptp,
          timing: this.timing,
          leadMs: LEAD_MS,
          // Called per packet when sends fail, so a repeat is collapsed.
          onLog: collapseRepeats((message, repeats) =>
            this.log.debug('rtp', { ...this.context, message, ...(repeats ? { repeats } : {}) }),
          ),
        },
        sockets.data,
        sockets.control,
      );
      this.sender.start(this.groupStartUnixMs ?? undefined);
      this.firstSoundsAt = performance.now() + (this.groupStartUnixMs === null ? LEAD_MS : this.groupStartUnixMs - Number(this.ptp.now()) / 1e6);
      this.displaced = false;
      this.startSendLoop();
      this.log.info('AirPlay 2 sender started', {
        ...this.context,
        host: this.config.host,
        timing: this.timing,
        leadMs: LEAD_MS,
      });
      return true;
    } catch (err) {
      this.log.warn('AirPlay 2 session failed', {
        ...this.context,
        host: this.config.host,
        message: err instanceof Error ? err.message : String(err),
      });
      this.connection?.close();
      this.connection = null;
      sharedPtp.release(this.config.host);
      this.ptp = null;
      this.ntpResponder?.stop();
      this.ntpResponder = null;
      return false;
    }
  }

  /** A room of another kind came along: only a session of which the timeline is known can keep to it. */
  private async reopen(): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    const { halts } = this;
    this.stopSendLoop();
    this.closeSession();
    try {
      const opened = await this.openSession();
      if (this.halts !== halts) {
        this.stopSendLoop();
        this.closeSession();
      } else if (!opened) this.config.onUnavailable?.('the session could not be opened again');
    } finally {
      this.starting = false;
    }
  }

  /**
   * The receiver dropping the control channel is the one failure this path has
   * that leaves everything else looking healthy — packets keep flowing into a
   * session that no longer exists.
   */
  private handleSessionEvent(event: string): void {
    this.log.warn('AirPlay 2 session event', { ...this.context, event });
    if (event.includes('closed the control channel')) {
      this.stop();
      this.config.onUnavailable?.(event);
    }
  }

  // -- audio -----------------------------------------------------------------

  private startSendLoop(): void {
    if (this.sendTimer) {
      return;
    }
    this.clock.restart();
    this.sendTimer = setInterval(() => this.pump(), SEND_TICK_MS);
    // With the send loop, as the pause that stops it stops this too.
    this.startStats();
  }

  /** Once a second: what the sender is actually doing, rather than inferred. */
  private startStats(): void {
    this.statsTimer = setInterval(() => {
      const sender = this.sender;
      if (!sender) {
        return;
      }
      this.log.debug('ap2 sender state', {
        ...this.context,
        ringMs: this.ring.bufferedMs,
        sourcePaused: this.ring.isSourcePaused,
        packetsSent: sender.packetsSent,
        rtxAnswered: sender.rtxAnswered,
        silencePackets: this.clock.silencePackets,
        timing: this.timing,
      });
    }, 1000);
  }

  private stopSendLoop(): void {
    this.source.leave();
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.sendTimer) {
      clearInterval(this.sendTimer);
      this.sendTimer = null;
    }
  }

  /**
   * Send what the source has given us, never more than a lead ahead of realtime.
   *
   * The wall clock is a CEILING here, not a metronome. An earlier version
   * treated it as the latter — it filled every gap with silence and counted the
   * packet anyway — which is right for a file the engine reads at its own pace,
   * and wrong for a live source. On a live input the sender at the other end is
   * the clock: every inserted packet of silence pushes us permanently ahead of
   * it, the backlog grows by exactly that much, and the ring ends up against
   * its gate for good. So on an empty ring we simply wait. On the NTP lane the
   * stream is the receiver's timeline, and the clock waits with us. On PTP the
   * wait has an end: a stream too far behind the clock is put back on it with
   * silence, or the receiver gets every packet too late to play (see {@link PacketClock}).
   */
  private pump(): void {
    const sender = this.sender;
    if (!sender || this.paused) {
      return;
    }
    if (this.displaced && this.timing === 'ptp' && this.config.inStep?.isWanted()) {
      void this.reopen();
      return;
    }
    const soundsAt = (): number =>
      this.timing === 'ntp'
        ? this.clock.nextSoundsAt - Date.now() + performance.now()
        : this.firstSoundsAt + ((sender.packetsSent * FRAMES_PER_PACKET) / 44_100) * 1000;
    const source = { take: (size: number) => this.source.take(size, soundsAt()) };
    this.clock.pump(source, (pcm) => sender.sendPacket(pcm), LEAD_MS, this.timing === 'ntp');
  }
}

function clampVolume(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}
