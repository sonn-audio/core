import { createLogger } from '@/shared/logging/logger';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { OutsideRefusal, OutsideTrack } from '@/ports/OutsidePlayerPort';
import type { PulseSoundCard } from '@/adapters/inputs/pulse/pulseSoundCard';
import {
  SoloistTrackRun,
  type TrackRunFailure,
  type TrackRunStart,
} from '@/adapters/inputs/spotify/soloist/soloistTrackRun';

/** The name a run needs; nothing is advertised under it. */
const DEVICE_NAME = 'Sonn Outside';
/**
 * How long a track waits for the one before it to be let go of.
 *
 * An app that skips closes one request and opens the next, in either order. One that asks ahead
 * while it still plays is refused after this rather than cutting off what it is playing.
 */
const HANDOVER_WAIT_MS = 5000;

/** What this needs of the service that owns the accounts and the rooms. */
export type OutsidePlaybackHost = {
  audio: Pick<
    PulseSoundCard,
    'ensure' | 'childEnv' | 'forgetSpec' | 'waitForSpec' | 'takeStream' | 'specFor' | 'endStream' | 'remove'
  >;
  settings(): { apiKey?: string; lossless?: boolean; normalize?: boolean };
  ready(account: string): Promise<boolean>;
  takeStartTurn(account: string): Promise<() => void>;
  /** The room playing on this account, by name; null when none is. */
  roomPlaying(account: string): Promise<string | null>;
  playingElsewhere(account: string): Promise<string | null>;
  /** Until the account's last run has let go of its store. */
  drained(account: string): Promise<void>;
  /** A run of this account was put down, or has ended; `gone` settles once its store is free. */
  letGo(account: string, gone: Promise<void>): void;
  played(): void;
  failed(failure: TrackRunFailure): void;
  storeWaitMs: number;
  streamWaitMs: number;
};

type Held = {
  id: number;
  run: SoloistTrackRun;
  /** Settles once the account is free of this run. */
  over: Promise<void>;
  end(): void;
};

/**
 * Spotify for listeners that are not a zone.
 *
 * The same single-track run a room's queue uses, into a sound card of its own. Kept apart from the
 * rooms because the two end differently: a room's stream stays open past its track, for the next one
 * to play on in, and a request has to end with its track. It also never takes an account from a room,
 * while a room does take one from here.
 */
export class SoloistOutsidePlayback {
  private readonly log = createLogger('Input', 'SoloistOutside');
  private readonly held = new Map<string, Held>();
  /** Card numbers in use. Negative, so they are never a zone's; reused, so log files stay few. */
  private readonly ids = new Set<number>();
  private readonly handoverWaitMs: number;

  constructor(
    private readonly host: OutsidePlaybackHost,
    options: { handoverWaitMs?: number } = {},
  ) {
    this.handoverWaitMs = options.handoverWaitMs ?? HANDOVER_WAIT_MS;
  }

  public holds(account: string): boolean {
    return this.held.has(account);
  }

  /** Put down what plays on this account, for a room that wants it. */
  public release(account: string): void {
    this.held.get(account)?.end();
  }

  public releaseAll(): void {
    for (const held of [...this.held.values()]) {
      held.end();
    }
  }

  public async open(uri: string, account: string, signal: AbortSignal, startAtSec = 0): Promise<OutsideTrack> {
    if (!(await this.host.ready(account))) {
      this.log.warn('soloist cannot play this track yet', { uri, account });
      return refuse('unavailable');
    }
    // Asked before waiting for anything, so an app is told at once.
    const busy = await this.refusal(account);
    if (busy) {
      return busy;
    }
    // Waited for outside the turn: a room that wants the account takes it in the meantime.
    await this.waitForHandover(account);
    const endTurn = await this.host.takeStartTurn(account);
    try {
      return await this.start(uri, account, signal, startAtSec, endTurn);
    } finally {
      endTurn();
    }
  }

  private async refusal(account: string): Promise<OutsideTrack | null> {
    const room = await this.host.roomPlaying(account);
    if (room !== null) {
      this.log.info('a room is playing on this spotify account; it is not taken from it', { account, room });
      return refuse('room_playing', room);
    }
    const device = await this.host.playingElsewhere(account);
    return device === null ? null : refuse('elsewhere', device);
  }

  private async waitForHandover(account: string): Promise<void> {
    const held = this.held.get(account);
    if (!held) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      held.over,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.handoverWaitMs);
      }),
    ]);
    clearTimeout(timer);
  }

  private async start(
    uri: string,
    account: string,
    signal: AbortSignal,
    startAtSec: number,
    endTurn: () => void,
  ): Promise<OutsideTrack> {
    if (signal.aborted) {
      return refuse('unavailable');
    }
    if (this.held.has(account)) {
      this.log.info('another track of this spotify account is still being sent', { account, uri });
      return refuse('other_listener');
    }
    // A room may have started while this waited for its turn.
    const busy = await this.refusal(account);
    if (busy) {
      return busy;
    }
    await this.host.drained(account);

    const id = this.takeId();
    let ended = false;
    let held: Held | null = null;
    const { audio } = this.host;
    const run = async (): Promise<TrackRunStart> => {
      const settings = this.host.settings();
      return SoloistTrackRun.start({
        zoneId: id,
        uri,
        accountId: account,
        apiKey: settings.apiKey?.trim() ?? '',
        deviceName: DEVICE_NAME,
        lossless: settings.lossless !== false,
        normalize: settings.normalize !== false,
        seekPositionMs: Math.round(startAtSec * 1000),
        env: await audio.childEnv(id),
        onEnd: (end) => {
          ended = true;
          this.log.debug('the soloist run for this track is done', { uri, reason: end.reason });
          held?.end();
        },
      });
    };

    let source: PlaybackSource | null = null;
    try {
      if (!(await audio.ensure(id))) {
        return refuse('unavailable');
      }
      audio.forgetSpec(id);
      let started = await run();
      if (!started.ok && started.failure === 'store_busy') {
        await new Promise((resolve) => setTimeout(resolve, this.host.storeWaitMs));
        started = await run();
      }
      if (!started.ok) {
        this.log.warn('soloist would not play this track', { uri, account, reason: started.failure });
        this.host.failed(started.failure);
        return refuse('unavailable');
      }
      // Held before the turn ends, so a room next in line finds this run and puts it down.
      held = this.hold(id, account, started.run);
      endTurn();
      if (ended || signal.aborted) {
        return refuse('unavailable');
      }
      await Promise.race([audio.waitForSpec(id, this.host.streamWaitMs), held.over]);
      if (signal.aborted || this.held.get(account) !== held) {
        return refuse('unavailable');
      }
      const spec = audio.specFor(id);
      const stream = spec ? audio.takeStream(id) : null;
      if (!spec || !stream) {
        this.log.warn('soloist did not start sounding this track in time', { uri, account });
        return refuse('unavailable');
      }
      source = {
        kind: 'pipe',
        path: `soloist-outside${id}`,
        format: spec.format as 's16le' | 's24le' | 's32le' | 'f32le',
        sampleRate: spec.rate,
        channels: spec.channels,
        // The card is the clock, as it is for a room.
        realTime: false,
        stream,
      };
      this.host.played();
      const playing = held;
      signal.addEventListener(
        'abort',
        () => {
          playing.end();
          this.freeId(id);
        },
        { once: true },
      );
      return { ok: true, source };
    } finally {
      if (!source) {
        held?.end();
        this.freeId(id);
      }
    }
  }

  private hold(id: number, account: string, run: SoloistTrackRun): Held {
    let settle!: () => void;
    let done = false;
    const held: Held = {
      id,
      run,
      over: new Promise<void>((resolve) => {
        settle = resolve;
      }),
      end: () => {
        if (done) {
          return;
        }
        done = true;
        if (this.held.get(account) === held) {
          this.held.delete(account);
        }
        this.host.letGo(account, run.stop());
        // What was heard of the track is still on its way to the listener; the request ends after it.
        this.host.audio.endStream(id);
        settle();
      },
    };
    this.held.set(account, held);
    return held;
  }

  private takeId(): number {
    let id = -1;
    while (this.ids.has(id)) {
      id -= 1;
    }
    this.ids.add(id);
    return id;
  }

  /** The number is free once its card has gone, since the next card listens on the same socket. */
  private freeId(id: number): void {
    void this.host.audio
      .remove(id)
      .catch(() => undefined)
      .then(() => this.ids.delete(id));
  }
}

function refuse(reason: OutsideRefusal, where?: string): OutsideTrack {
  const messages: Record<OutsideRefusal, string> = {
    room_playing: `Spotify is playing in ${where}`,
    elsewhere: `Spotify is playing on ${where}`,
    other_listener: 'Spotify is still streaming another track on this account',
    unavailable: 'Spotify could not play this track',
  };
  return { ok: false, reason, message: messages[reason] };
}
