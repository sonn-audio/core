import type { ZoneConfig } from '@/domain/config/types';
import type { ZoneState } from '@/domain/zones/zoneState';
import {
  bluOsMaxVolumePercent,
  readBluOsOutputSettings,
  type BluOsOutputSettings,
} from '@/domain/outputs/bluosOutputConfig';
import { createLogger } from '@/shared/logging/logger';
import { BluOsReadClient } from '@/shared/bluos/bluosReadClient';
import { BluOsAbortedError, BluOsNetworkError, BluOsTimeoutError } from '@/shared/bluos/bluosHttp';
import {
  BluOsStatusMonitor,
  type BluOsMonitorUpdate,
  type BluOsStatusMonitorOptions,
  type BluOsStatusSource,
} from '@/shared/bluos/bluosStatusMonitor';
import { BluOsCommandClient, BluOsCommandsDisabledError } from '@/shared/bluos/bluosCommandClient';
import { planBluOsCommand, type BluOsCommand } from '@/shared/bluos/bluosCommands';
import {
  countsNoPosition,
  volumeFromCommandReply,
  type BluOsStatus,
  type BluOsSyncStatus,
  type BluOsVolumeReading,
} from '@/shared/bluos/bluosStatus';
import type { ExternalTakeover, ZoneStateController } from '@/application/zones/state/StateController';
import type { ZoneTransportCapabilities } from '@/application/zones/playback/transportCapabilities';
import {
  deriveBluOsOwner,
  detectBluOsTakeover,
  type BluOsOwner,
  type BluOsOwnershipOptions,
} from '@/application/zones/state/bluos/bluosOwnership';
import { routeBluOsZoneCommand, type BluOsZoneCommandDecision } from '@/application/zones/state/bluos/bluosZoneCommands';
import {
  BLUOS_TRACK_CHANGE_HOLD_MS,
  bluOsListeningKey,
  bluOsOfflinePatch,
  bluOsOwnStreamPatch,
  bluOsTransportCapabilities,
  bluOsZonePatch,
  isTrackChangeGap,
} from '@/application/zones/state/bluos/bluosZoneState';
import { BLUOS_NOT_FOLLOWED, type BluOsZonePlayback, type BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';

/**
 * A BluOS player (Bluesound, NAD, …) as a sonn zone: what the player plays is shown on the zone,
 * and the zone's commands control what the player plays, without ever replacing it.
 *
 * - **State.** The player is followed with its own long poll (`BluOsStatusMonitor`). Every reading,
 *   and every second after it, the full zone state the reading stands for is sent again: the
 *   position moves on between replies (the API leaves that to the client), and whatever else wrote
 *   the zone meanwhile is put back to what the player reports. Nothing is sent to the player for
 *   that: following it is reading only.
 * - **Commands.** A zone command is routed by who has the player (`routeBluOsZoneCommand`), then
 *   each intent is planned against the latest reading (`planBluOsCommand`) and sent one at a time
 *   (`BluOsCommandClient`). The output's `commands` setting decides whether anything is sent at all:
 *   `disabled` by default, `dry-run` to log, `live` to send.
 * - **Never at start, never replayed.** Nothing is sent when the controller starts, reconnects or
 *   stops; a command is either sent when it is given or not at all, and one that finds the player
 *   gone has those behind it dropped until the player is read again. One exception: a player left
 *   on sonn's own stream with no sonn session behind it is stopped, once — it would otherwise
 *   reconnect to that stream for ever.
 * - **sonn's own stream.** The `bluos` output reaches the player only through this
 *   controller (`BluOsZonePlayback`): `/Play?url=` with the zone's stream, then pause, resume and
 *   stop while the player is on that stream. Meanwhile the zone shows sonn's own metadata; only the
 *   player's volume is taken from the readings. Leaving sonn's stream for a source of the player's
 *   own ends sonn's session, except just after sonn's own play or stop (the start race).
 *
 * See `docs/bluos.md`.
 */

type BluOsControllerOptions = {
  zone: ZoneConfig;
  onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  /** The player left sonn's own stream for a source of its own; see `detectBluOsTakeover`. */
  onExternalTakeover?: (zoneId: number, takeover: ExternalTakeover) => void;
  /**
   * Recognises sonn's own stream on the player. Default: a reading whose `streamUrl` passes
   * `ownStreamUrl`; without that, nothing is taken for sonn's.
   */
  ownership?: BluOsOwnershipOptions;
  /** True for a URL that is one of this zone's streams on sonn's address (`isSonnStreamUrl`). */
  ownStreamUrl?: (url: string) => boolean;
  /**
   * Whether sonn has a session of its own on the zone (playing or paused), or was just asked to start
   * one. Without it, a stream of sonn's left on the player is never stopped (`checkOrphanedStream`)
   * and the zone is not held for sonn's hand-over.
   */
  hasOwnSession?: () => boolean;
  /**
   * Where the controller makes itself known while it follows the player, so the output and the
   * player's presets can ask it to play. Without it, nothing of sonn's plays on the player.
   */
  playbacks?: BluOsZonePlaybacks;
  /** For tests: sonn's own-stream timings. */
  ownStreamTimings?: Partial<BluOsOwnStreamTimings>;
  /** For tests: the transport both clients use. */
  fetchImpl?: typeof fetch;
  /** For tests: what the player is read from, instead of a read client on the configured host. */
  statusSource?: BluOsStatusSource;
  /** For tests: monitor timings. */
  monitor?: Pick<BluOsStatusMonitorOptions, 'longPollTimeoutSec' | 'minRequestIntervalMs' | 'backoff' | 'offlineAfterFailures'>;
  /** For tests. */
  now?: () => number;
  tickIntervalMs?: number;
  firstReadingTimeoutMs?: number;
};

/** The zone's position moves on once a second while the player plays, as sonn's own zones do. */
const TICK_INTERVAL_MS = 1_000;

type BluOsOwnStreamTimings = {
  /** How long `/Play?url=` has to show up in a reading before the play is given up. */
  playConfirmMs: number;
  /**
   * After sonn's own `/Play?url=` or `/Stop`, readings that are not sonn's stream follow from that
   * command (the previous source still reported, the play queue shown after a stop): not a takeover.
   */
  ownCommandGraceMs: number;
  /** How long the player may stay on sonn's stream with no sonn session before it is stopped. */
  orphanGraceMs: number;
  /**
   * sonn was asked to play while the player plays something of its own: for this long at most, until
   * sonn's stream reaches the player, the zone shows what sonn starts rather than the player's
   * previous source (seen live: the previous radio came back for a second over a Spotify track).
   */
  handOverHoldMs: number;
};

const OWN_STREAM_TIMINGS: BluOsOwnStreamTimings = {
  playConfirmMs: 10_000,
  ownCommandGraceMs: 8_000,
  orphanGraceMs: 5_000,
  handOverHoldMs: 10_000,
};

type OwnCommandOutcome = 'sent' | 'noop' | 'refused' | 'dry-run' | 'disabled' | 'failed';
/**
 * How long start() waits for the first reading, so that the zone's first broadcast shows the
 * player rather than a default. A player that does not answer in time is shown when it does.
 */
const FIRST_READING_TIMEOUT_MS = 2_000;

export class BluOsStateController implements ZoneStateController {
  private readonly log = createLogger('Zones', 'StateController:BluOS');
  private readonly zone: ZoneConfig;
  private readonly onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  private readonly onExternalTakeover: ((zoneId: number, takeover: ExternalTakeover) => void) | null;
  private readonly settings: BluOsOutputSettings | null;
  private readonly maxVolumePercent: number;
  private readonly ownership: BluOsOwnershipOptions;
  private readonly options: BluOsControllerOptions;
  private readonly now: () => number;
  private readonly ownTimings: BluOsOwnStreamTimings;

  private monitor: BluOsStatusMonitor | null = null;
  private commands: BluOsCommandClient | null = null;
  /** Reads besides the monitor's (the presets); null when the readings come from an injected source. */
  private reader: BluOsReadClient | null = null;
  private playerName = '';
  private origin = '';
  private commandAbort: AbortController | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private available: boolean | null = null;
  /**
   * The player's answer to the last volume or mute command, and when it came. Readings come
   * at most once a second; quick volume presses planned from the same reading all sent the same
   * level. Until a newer reading arrives, commands are planned from this answer instead.
   */
  private volumeAnswer: { volume: BluOsVolumeReading; at: number } | null = null;
  private dispatchQueue: Promise<void> = Promise.resolve();
  /**
   * A command just failed to reach the player, so its last reading may be stale: a long poll on a
   * player that went away only fails at its timeout, minutes later. Commands are dropped until the
   * player is read again, which `recheck()` asks for at once.
   */
  private readingDoubted = false;
  /**
   * Who had the player at the last reading that showed something on it, sonn's stream or a source
   * of its own. Readings with nothing (offline, idle) leave it as it is: sonn's stream, then a
   * reboot or a stop, then AirPlay is still the player leaving sonn, as it is for Sonos.
   */
  private lastActiveOwner: BluOsOwner = 'offline';
  /** The reading the zone shows: the latest one, except while a track change is held back. */
  private shown: { status: BluOsStatus; receivedAt: number } | null = null;
  /**
   * What plays and since when, while the player counts no position: the zone counts the time itself,
   * as sonn's own playback does, so that its events differ from one second to the next. The Loxone
   * app works out again whether a tile shows its zone playing only on an event that differs from
   * the last one (app 17.1.1). A radio's time is set to 0 by the zone store whatever
   * is sent (sonn's rule for radio); this counts for the rest, such as a live programme over AirPlay.
   */
  private listening: { key: string; since: number } | null = null;
  private gapSince: number | null = null;
  private disabledNoticeLogged = false;
  private secondaryNoticeLogged = false;
  private resolveFirstReading: (() => void) | null = null;
  /** sonn's last `/Play?url=`, until a reading shows it or the grace runs out. */
  private ownPlay: { url: string; sentAt: number } | null = null;
  private ownStopAt: number | null = null;
  /**
   * sonn stopped its own stream and the player has played nothing since. A stopped player then shows
   * its play queue, which is not what the zone is: the zone stays sonn's, at rest, until the
   * player plays something of its own.
   */
  private restingAfterOwnStop = false;
  private orphanSince: number | null = null;
  private orphanStopSent = false;
  /** Whether sonn's own session (or a play request) was there at the last emit. */
  private ownSessionSeen = false;
  /** When sonn's play began while the player showed a source of its own; null when not handing over. */
  private handOverSince: number | null = null;
  private readonly readingWaiters = new Set<(status: BluOsStatus | null) => void>();
  private unregisterPlayback: (() => void) | null = null;

  constructor(options: BluOsControllerOptions) {
    this.options = options;
    this.zone = options.zone;
    this.onStatePatch = options.onStatePatch;
    this.onExternalTakeover = options.onExternalTakeover ?? null;
    const ownStreamUrl = options.ownStreamUrl;
    this.ownership =
      options.ownership ?? (ownStreamUrl ? { isOwnStream: (status) => status.streamUrl !== null && ownStreamUrl(status.streamUrl) } : {});
    this.now = options.now ?? Date.now;
    this.ownTimings = { ...OWN_STREAM_TIMINGS, ...(options.ownStreamTimings ?? {}) };
    this.settings = readBluOsOutputSettings(this.zone);
    this.maxVolumePercent = this.settings ? bluOsMaxVolumePercent(this.zone, this.settings) : 0;
  }

  public async start(): Promise<void> {
    if (this.monitor) {
      return;
    }
    const settings = this.settings;
    if (!settings) {
      this.log.warn('bluos state controller enabled but the zone output is not a bluos output with a host', {
        zoneId: this.zone.id,
      });
      return;
    }
    if (settings.problems.length > 0) {
      this.log.warn('bluos output settings not understood; using safe defaults', {
        zoneId: this.zone.id,
        settings: settings.problems,
      });
    }

    let readClient: BluOsReadClient | null;
    let commands: BluOsCommandClient;
    try {
      readClient = this.options.statusSource
        ? null
        : new BluOsReadClient({ host: settings.host, port: settings.port, fetchImpl: this.options.fetchImpl });
      commands = new BluOsCommandClient({
        host: settings.host,
        port: settings.port,
        mode: settings.commandMode,
        fetchImpl: this.options.fetchImpl,
        logContext: { zoneId: this.zone.id },
      });
    } catch (err) {
      // A host typed with its port, or a URL: the message says what is expected, not the address.
      this.log.warn('bluos output address not understood; the player is not followed', {
        zoneId: this.zone.id,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    this.commands = commands;
    this.origin = commands.origin;
    this.reader = readClient;
    this.commandAbort = new AbortController();

    const firstReading = new Promise<void>((resolve) => {
      this.resolveFirstReading = resolve;
    });
    this.monitor = new BluOsStatusMonitor({
      source: this.options.statusSource ?? (readClient as BluOsReadClient),
      ...(this.options.monitor ?? {}),
      onStatus: (update) => this.onStatus(update),
      onSyncStatus: (sync) => this.onSyncStatus(sync),
      onAvailability: (available, detail) => this.onAvailability(available, detail),
      onError: () => this.settleFirstReading(),
      logContext: { zoneId: this.zone.id },
      now: this.options.now,
    });
    this.monitor.start();
    this.startTicker();
    this.unregisterPlayback = this.options.playbacks?.register(this.zone.id, this.playback) ?? null;
    this.log.info('bluos state controller following the player', {
      zoneId: this.zone.id,
      commands: settings.commandMode,
      maxVolume: this.maxVolumePercent,
    });

    let timer: NodeJS.Timeout | null = null;
    await Promise.race([
      firstReading,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.options.firstReadingTimeoutMs ?? FIRST_READING_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  public async stop(): Promise<void> {
    this.unregisterPlayback?.();
    this.unregisterPlayback = null;
    for (const wake of this.readingWaiters) wake(null);
    this.readingWaiters.clear();
    this.stopTicker();
    this.commandAbort?.abort();
    this.commandAbort = null;
    const monitor = this.monitor;
    this.monitor = null;
    this.commands = null;
    this.reader = null;
    this.settleFirstReading();
    if (monitor) {
      await monitor.stop();
      this.log.info('stopped bluos state controller', { zoneId: this.zone.id });
    }
  }

  public handleCommand(command: string, payload?: string): boolean {
    if (!this.monitor || !this.commands) {
      // No player configured: there is nothing here to protect, and sonn's own playback answers
      // for the zone as it would for any zone without a working output.
      return false;
    }
    const decision = this.route(command, payload);
    if (decision.action === 'decline') {
      this.log.debug('bluos command handed back to sonn', { zoneId: this.zone.id, command, reason: decision.reason });
      return false;
    }
    if (decision.action === 'consume') {
      this.log.info('bluos command taken; nothing sent', {
        zoneId: this.zone.id,
        command,
        reason: decision.reason,
        detail: decision.detail,
      });
      return true;
    }
    // Zone commands go out in the order they came, each routed again when its turn comes, against
    // the reading as it is then, the answer to the command before it included: a quick second
    // press of mute toggles back, and a second volume step lands on the grid from the first one.
    void this.enqueue(() => this.dispatch(command, payload));
    return true;
  }

  /** Who has the player now, and what that makes of `command`; see `routeBluOsZoneCommand`. */
  private route(command: string, payload: string | undefined): BluOsZoneCommandDecision {
    const status = this.readingForCommands();
    const owner = status ? (this.isSonnAtRest(status) ? 'sonn' : deriveBluOsOwner(status, this.ownership)) : 'offline';
    return routeBluOsZoneCommand({ command, payload, owner, status, volumeStepPercent: this.zone.volumes?.volstep });
  }

  /** What the `bluos` output and the player's presets ask of this zone's player; see `BluOsZonePlayback`. */
  private readonly playback: BluOsZonePlayback = {
    playerName: () => this.playerName,
    acceptsPlayback: () => this.monitor !== null && this.settings?.commandMode === 'live',
    presets: async () => {
      const reader = this.reader;
      if (!this.monitor || !reader) {
        throw new Error(BLUOS_NOT_FOLLOWED);
      }
      return (await reader.presets({ signal: this.commandAbort?.signal })).value.presets;
    },
    playPreset: (id) => this.playPreset(id),
    playStream: (url) => this.playOwnStream(url),
    pauseStream: () =>
      this.enqueue(async () => {
        if (this.ownerNow() === 'sonn') await this.sendOwn({ kind: 'pause' }, 'pause');
        else this.log.debug('bluos pause of sonn stream: the player is not on it; nothing sent', { zoneId: this.zone.id });
      }),
    resumeStream: async (url) => {
      const replay = await this.enqueue(async () => {
        const status = this.readingForCommands();
        const owner = this.ownerNow();
        if (owner === 'sonn' && status?.playback === 'paused') {
          await this.sendOwn({ kind: 'resume' }, 'resume');
          return false;
        }
        if (owner === 'idle' && url) return true;
        this.log.debug('bluos resume of sonn stream: nothing to resume; nothing sent', { zoneId: this.zone.id, owner });
        return false;
      });
      if (replay && url) await this.playOwnStream(url);
    },
    stopStream: () =>
      this.enqueue(async () => {
        if (this.restingAfterOwnStop && this.ownPlay === null) {
          // sonn's playback can stop twice in a row (the session, then the player): one /Stop is enough.
          this.log.debug('bluos stop of sonn stream: already stopped; nothing sent', { zoneId: this.zone.id });
          return;
        }
        if (this.ownerNow() !== 'sonn') {
          this.log.debug('bluos stop of sonn stream: the player is not on it; nothing sent', { zoneId: this.zone.id });
          return;
        }
        await this.sendOwnStop('stop');
      }),
  };

  /**
   * sonn's stream on the player: `/Play?url=`, then the first reading that shows it. Rejects when
   * nothing was sent (commands not `live`, no reading, a URL that is not sonn's) or the player does
   * not take it in time; sonn then ends its session and says so. A stream the player is already
   * playing, or was just sent, is not sent again: sonn's playback can hand over the same stream
   * several times (seen live: a station picked three times in five seconds while it started), and
   * each `/Play?url=` would only make the player reconnect.
   */
  private async playOwnStream(url: string): Promise<void> {
    if (!this.monitor || !this.commands) {
      throw new Error(BLUOS_NOT_FOLLOWED);
    }
    if (this.options.ownStreamUrl?.(url) !== true) {
      throw new Error("only sonn's own stream is played on a BluOS player");
    }
    const outcome = await this.enqueue(async (): Promise<OwnCommandOutcome | 'already'> => {
      const reading = this.readingForCommands();
      const playingIt = reading?.streamUrl === url && reading.playback !== 'paused' && reading.playback !== 'stopped';
      if (this.ownPlay?.url === url || playingIt) {
        this.log.debug('bluos play of sonn stream: the player already has it; nothing sent', { zoneId: this.zone.id });
        return 'already';
      }
      // Marked before it goes out: the reading that shows it can come back before the reply does.
      const pending = { url, sentAt: this.now() };
      this.ownPlay = pending;
      this.ownStopAt = null;
      this.restingAfterOwnStop = false;
      const result = await this.sendOwn({ kind: 'playUrl', url }, 'play', true);
      if (result !== 'sent' && this.ownPlay === pending) this.ownPlay = null;
      return result;
    });
    if (outcome !== 'sent' && outcome !== 'already') {
      throw notSent(outcome, "sonn's stream");
    }
    const shown = await this.waitForReading((status) => status.streamUrl === url, this.ownTimings.playConfirmMs);
    if (this.ownPlay?.url === url) this.ownPlay = null;
    if (!shown) {
      throw new Error("the BluOS player did not start sonn's stream");
    }
    this.log.info('bluos player plays sonn stream', { zoneId: this.zone.id });
  }

  /**
   * The player's own preset: `/Preset?id=`, then the first new reading that shows the
   * player playing something of its own (about a second). The player plays the station itself;
   * sonn's own stream, if it was on, gives way as to any source of the player's own (takeover), with
   * nothing more sent: the pending hand-over of sonn's stream is dropped first, so its stop does not
   * reach the player.
   */
  private async playPreset(id: number): Promise<void> {
    if (!this.monitor || !this.commands) {
      throw new Error(BLUOS_NOT_FOLLOWED);
    }
    let before: BluOsStatus | null = null;
    const outcome = await this.enqueue(async (): Promise<OwnCommandOutcome> => {
      before = this.monitor?.lastStatus?.status ?? null;
      this.ownPlay = null;
      this.ownStopAt = null;
      this.restingAfterOwnStop = false;
      return this.sendOwn({ kind: 'preset', id }, 'preset', true);
    });
    if (outcome !== 'sent') {
      throw notSent(outcome, 'its preset');
    }
    const started = await this.waitForReading(
      (status) =>
        isNewerReading(status, before) &&
        (status.playback === 'playing' || status.playback === 'connecting') &&
        deriveBluOsOwner(status, this.ownership) === 'external',
      this.ownTimings.playConfirmMs,
    );
    if (!started) {
      throw new Error('the BluOS player did not start its preset');
    }
    this.log.info('bluos player plays its preset', { zoneId: this.zone.id, preset: id });
  }

  /** One request of sonn's own playback, planned against the reading when its turn comes. */
  private async sendOwn(intent: BluOsCommand, label: string, replacesSession = false): Promise<OwnCommandOutcome> {
    const client = this.commands;
    const signal = this.commandAbort?.signal;
    if (!client) return 'failed';
    const plan = planBluOsCommand(intent, {
      status: this.readingForCommands(),
      maxVolumePercent: this.maxVolumePercent,
      allowSessionReplacement: replacesSession,
    });
    if (plan.outcome === 'noop') return 'noop';
    if (plan.outcome === 'refused') {
      this.log.info('bluos command refused', {
        zoneId: this.zone.id,
        command: `sonn ${label}`,
        refusal: plan.refusal,
        detail: plan.detail,
      });
      return 'refused';
    }
    try {
      const result = await client.execute(plan, { signal });
      if (result.outcome === 'dry-run') return 'dry-run';
      if (result.outcome !== 'sent') return 'noop';
      this.log.info('bluos command sent', { zoneId: this.zone.id, command: `sonn ${label}`, intent: intent.kind });
      return 'sent';
    } catch (err) {
      if (err instanceof BluOsCommandsDisabledError) {
        this.noteCommandsDisabled(`sonn ${label}`, intent.kind);
        return 'disabled';
      }
      if (!(err instanceof BluOsAbortedError) && !signal?.aborted) {
        this.log.warn('bluos command failed', {
          zoneId: this.zone.id,
          command: `sonn ${label}`,
          intent: intent.kind,
          message: err instanceof Error ? err.message : String(err),
        });
        this.noteFailedCommand(err);
      }
      return 'failed';
    }
  }

  /** Runs `task` after every command queued before it, and keeps the queue going if it fails. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.dispatchQueue.then(task);
    this.dispatchQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Who has the player for sonn's own commands: sonn as soon as it has sent its stream. */
  private ownerNow(): BluOsOwner {
    if (this.followsOwnPlay(this.now())) {
      return 'sonn';
    }
    const status = this.readingForCommands();
    return status ? deriveBluOsOwner(status, this.ownership) : 'offline';
  }

  /** Resolves true at the first reading (the current one included) that passes `check`, false on timeout or stop. */
  private waitForReading(check: (status: BluOsStatus) => boolean, timeoutMs: number): Promise<boolean> {
    const current = this.monitor?.lastStatus?.status;
    if (current && check(current)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (result: boolean): void => {
        clearTimeout(timer);
        this.readingWaiters.delete(onReading);
        resolve(result);
      };
      const onReading = (status: BluOsStatus | null): void => {
        if (status === null) done(false);
        else if (check(status)) done(true);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      this.readingWaiters.add(onReading);
    });
  }

  /** Readings that are not sonn's stream follow from sonn's own play or stop for a short while. */
  private followsOwnCommand(now: number): boolean {
    return this.followsOwnPlay(now) || (this.ownStopAt !== null && now - this.ownStopAt < this.ownTimings.ownCommandGraceMs);
  }

  /**
   * An orphaned stream: the player is on sonn's stream and sonn has no session behind it (sonn restarted, or the
   * session ended without a stop reaching the player). It would keep reconnecting: one `/Stop`.
   */
  private checkOrphanedStream(now: number): void {
    const hasOwnSession = this.options.hasOwnSession;
    // With commands disabled the stop could not go out: nothing is said about one.
    if (!hasOwnSession || this.settings?.commandMode === 'disabled') return;
    const status = this.readingForCommands();
    const onOwnStream = status !== null && deriveBluOsOwner(status, this.ownership) === 'sonn';
    if (!onOwnStream || this.ownPlay !== null || hasOwnSession()) {
      this.orphanSince = null;
      this.orphanStopSent = false;
      return;
    }
    this.orphanSince ??= now;
    if (this.orphanStopSent || now - this.orphanSince < this.ownTimings.orphanGraceMs) return;
    this.orphanStopSent = true;
    this.log.info('bluos player left on a stream sonn no longer plays; stopping it', { zoneId: this.zone.id });
    void this.enqueue(async () => {
      // Its turn can come after the player moved on, behind a command that took seconds: only a
      // stream of sonn's that still has no session is stopped.
      if (this.ownerNow() !== 'sonn' || hasOwnSession()) return;
      await this.sendOwnStop('stop of an orphaned stream');
    });
  }

  /**
   * sonn's `/Stop`, marked before it goes out (the reading that shows it can come back before the
   * reply does) and unmarked when it did not go out.
   */
  private async sendOwnStop(label: string): Promise<void> {
    const stopAt = this.now();
    this.ownPlay = null;
    this.ownStopAt = stopAt;
    this.restingAfterOwnStop = true;
    const outcome = await this.sendOwn({ kind: 'stop' }, label);
    if (outcome !== 'sent' && this.ownStopAt === stopAt) {
      this.ownStopAt = null;
      this.restingAfterOwnStop = false;
    }
  }

  public getTransportCapabilities(): ZoneTransportCapabilities | null {
    if (!this.monitor || !this.settings) {
      return null;
    }
    if (this.settings.commandMode === 'disabled') {
      // Following only: no control will act, so none is offered.
      return { skip: false, seek: false, shuffle: false, repeat: false };
    }
    const status = this.readingForCommands();
    // At rest after sonn's own stop the zone is sonn's: its own queue decides the controls.
    if (status && this.isSonnAtRest(status)) return null;
    return bluOsTransportCapabilities(status);
  }

  /** The player stopped after sonn's own stop, and nothing of its own has played since. */
  private isSonnAtRest(status: BluOsStatus): boolean {
    return this.restingAfterOwnStop && status.playback === 'stopped';
  }

  /** The reading commands are judged against: none while the player cannot be read. */
  private readingForCommands(): BluOsStatus | null {
    if (this.available === false || this.readingDoubted) {
      return null;
    }
    const last = this.monitor?.lastStatus;
    if (!last) return null;
    const answer = this.volumeAnswer;
    if (answer && answer.at >= last.receivedAt) {
      return { ...last.status, volume: answer.volume };
    }
    return last.status;
  }

  private async dispatch(command: string, payload: string | undefined): Promise<void> {
    const client = this.commands;
    const signal = this.commandAbort?.signal;
    if (!client || signal?.aborted) return;
    const decision = this.route(command, payload);
    if (decision.action !== 'forward') {
      // The player changed before the command's turn came (it went away, or sonn's stream started):
      // dropped, never handed to sonn's playback late.
      this.log.info('bluos command dropped; the player changed before its turn', {
        zoneId: this.zone.id,
        command,
        reason: decision.reason,
      });
      return;
    }
    if (decision.notes.length > 0) {
      this.log.debug('bluos command routed', { zoneId: this.zone.id, command, notes: decision.notes });
    }
    for (const intent of decision.intents) {
      if (signal?.aborted) return;
      // Planned one at a time, each against the reading as it is when its turn comes.
      const plan = planBluOsCommand(intent, {
        status: this.readingForCommands(),
        maxVolumePercent: this.maxVolumePercent,
      });
      if (plan.outcome === 'noop') {
        this.log.debug('bluos command not needed', { zoneId: this.zone.id, command, intent: intent.kind, reason: plan.reason });
        continue;
      }
      if (plan.outcome === 'refused') {
        this.log.info('bluos command refused', {
          zoneId: this.zone.id,
          command,
          intent: intent.kind,
          refusal: plan.refusal,
          detail: plan.detail,
        });
        continue;
      }
      try {
        const result = await client.execute(plan, { signal });
        if (result.outcome === 'sent') {
          this.log.info('bluos command sent', { zoneId: this.zone.id, command, intent: intent.kind });
          if (intent.kind === 'volume' || intent.kind === 'volumeStep' || intent.kind === 'mute') {
            const volume = volumeFromCommandReply(result.reply.root);
            this.volumeAnswer = volume ? { volume, at: this.now() } : null;
          }
        }
      } catch (err) {
        if (err instanceof BluOsCommandsDisabledError) {
          this.noteCommandsDisabled(command, intent.kind);
          return;
        }
        if (err instanceof BluOsAbortedError || signal?.aborted) {
          return;
        }
        // Not retried: the outcome of a command that failed on the way is unknown, and the
        // monitor's next reading says what the player did with it. What was to follow is dropped.
        this.log.warn('bluos command failed', {
          zoneId: this.zone.id,
          command,
          intent: intent.kind,
          message: err instanceof Error ? err.message : String(err),
        });
        this.noteFailedCommand(err);
        return;
      }
    }
  }

  /** A command that found no player: its reading is doubted until the player is read again. */
  private noteFailedCommand(err: unknown): void {
    if (!(err instanceof BluOsNetworkError || err instanceof BluOsTimeoutError)) return;
    this.readingDoubted = true;
    this.monitor?.recheck();
  }

  private noteCommandsDisabled(command: string, intent: string): void {
    if (!this.disabledNoticeLogged) {
      this.disabledNoticeLogged = true;
      this.log.info("bluos commands are disabled for this zone; set the output's 'commands' to 'live' to send them", {
        zoneId: this.zone.id,
      });
    }
    this.log.debug('bluos command not sent; commands disabled', { zoneId: this.zone.id, command, intent });
  }

  private onStatus(update: BluOsMonitorUpdate): void {
    const now = this.now();
    const status = update.status;
    this.readingDoubted = false;

    if (this.ownPlay && (status.streamUrl === this.ownPlay.url || now - this.ownPlay.sentAt >= this.ownTimings.ownCommandGraceMs)) {
      this.ownPlay = null;
    }
    const owner = deriveBluOsOwner(status, this.ownership);
    const takeover = detectBluOsTakeover(this.lastActiveOwner, owner, status);
    if (owner === 'sonn' || owner === 'external') this.lastActiveOwner = owner;
    if (this.restingAfterOwnStop && status.playback !== 'stopped' && owner !== 'sonn') {
      // The player plays something of its own: the zone follows it again.
      this.restingAfterOwnStop = false;
    }
    if (takeover && this.followsOwnCommand(now)) {
      this.log.debug("bluos player left sonn's stream after sonn's own command; not a takeover", { zoneId: this.zone.id });
    } else if (takeover && this.onExternalTakeover) {
      // Ahead of the patch, as for Sonos: the zone lets go of its own session first.
      this.onExternalTakeover(this.zone.id, takeover);
    }
    for (const wake of [...this.readingWaiters]) wake(status);

    if (this.shown && isTrackChangeGap(this.shown.status, status) && (this.gapSince === null || now - this.gapSince < BLUOS_TRACK_CHANGE_HOLD_MS)) {
      this.gapSince ??= now;
    } else {
      this.gapSince = null;
      this.shown = { status, receivedAt: update.receivedAt };
    }

    if (update.resync || update.changes.length > 0) {
      this.log.debug('bluos state update', {
        zoneId: this.zone.id,
        state: status.state,
        service: status.service,
        owner,
        changes: update.resync ? ['resync'] : update.changes,
        held: this.gapSince !== null,
      });
    }
    this.emit(now);
    this.checkOrphanedStream(now);
    this.settleFirstReading();
  }

  private onSyncStatus(sync: BluOsSyncStatus): void {
    this.playerName = sync.name.trim();
    if (sync.primary && !this.secondaryNoticeLogged) {
      // A secondary's /Status is the primary's (API 2.2). Grouping is not handled yet: the zone shows
      // the group's playback, and its transport commands reach the group through the primary.
      this.secondaryNoticeLogged = true;
      this.log.warn('bluos player is a secondary in a group; the zone shows the group', { zoneId: this.zone.id });
    }
  }

  private onAvailability(available: boolean, detail: { failures: number; reason: string }): void {
    this.available = available;
    this.volumeAnswer = null;
    if (available) {
      this.log.info('bluos player answering', { zoneId: this.zone.id });
      return;
    }
    this.shown = null;
    this.gapSince = null;
    // The reason names the request and what went wrong (refused, timed out, a reply not understood).
    this.log.warn('bluos player not answering', { zoneId: this.zone.id, failures: detail.failures, reason: detail.reason });
    this.emit(this.now());
  }

  private emit(now: number): void {
    if (this.available === false) {
      this.listening = null;
      // sonn's session is sonn's to end. While the player cannot be read, the zone keeps showing
      // what sonn plays, as a Sonos zone does: "Output unavailable" over it would stay there once the
      // player answers again on sonn's stream, where only the volume is taken from its readings.
      if (this.options.hasOwnSession?.()) return;
      this.onStatePatch(this.zone.id, bluOsOfflinePatch(this.zone.sourceMac));
      return;
    }
    if (!this.shown) {
      return;
    }
    const onOwnStream = deriveBluOsOwner(this.shown.status, this.ownership) === 'sonn';
    const handingOver = this.handingOver(now, onOwnStream);
    if (onOwnStream || handingOver || this.followsOwnPlay(now) || this.isSonnAtRest(this.shown.status)) {
      // sonn's own stream: sonn's playback says what plays; the room's level is the player's.
      this.listening = null;
      const patch = bluOsOwnStreamPatch(this.shown.status);
      if (Object.keys(patch).length > 0) this.onStatePatch(this.zone.id, patch);
      return;
    }
    this.onStatePatch(
      this.zone.id,
      bluOsZonePatch(this.shown.status, {
        origin: this.origin,
        sourceMac: this.zone.sourceMac,
        receivedAtMs: this.shown.receivedAt,
        nowMs: now,
        listeningSinceMs: this.listeningSince(this.shown.status, now),
      }),
    );
  }

  /** See `listening`: from the first emit of what plays now, by the controller's clock. */
  private listeningSince(status: BluOsStatus, now: number): number | null {
    if (!countsNoPosition(status)) {
      this.listening = null;
      return null;
    }
    const key = bluOsListeningKey(status);
    if (!this.listening || this.listening.key !== key) {
      this.listening = { key, since: now };
    }
    return this.listening.since;
  }

  private tick(): void {
    const now = this.now();
    if (this.gapSince !== null && now - this.gapSince >= BLUOS_TRACK_CHANGE_HOLD_MS) {
      // Held long enough: the sender really paused. Show the reading as it is.
      const latest = this.monitor?.lastStatus;
      this.gapSince = null;
      if (latest) this.shown = { status: latest.status, receivedAt: latest.receivedAt };
    }
    this.emit(now);
    this.checkOrphanedStream(now);
  }

  /**
   * sonn was asked to play while the player played a source of its own, and its stream has not
   * reached the player yet: sonn's start is what the zone shows (`handOverHoldMs` at most). Only from
   * the moment sonn's session or play request appears; a player that leaves sonn's stream later is
   * a takeover, not a hand-over.
   */
  private handingOver(now: number, onOwnStream: boolean): boolean {
    const own = this.options.hasOwnSession?.() ?? false;
    if (!own) {
      this.ownSessionSeen = false;
      this.handOverSince = null;
      return false;
    }
    if (!this.ownSessionSeen) {
      this.ownSessionSeen = true;
      this.handOverSince = now;
    }
    // Ends once the player is on sonn's stream (at once, when it already was), or after the hold.
    if (this.handOverSince !== null && (onOwnStream || now - this.handOverSince >= this.ownTimings.handOverHoldMs)) {
      this.handOverSince = null;
    }
    return this.handOverSince !== null;
  }

  /** Just after sonn's own `/Play?url=`, before the player reports it. */
  private followsOwnPlay(now: number): boolean {
    return this.ownPlay !== null && now - this.ownPlay.sentAt < this.ownTimings.ownCommandGraceMs;
  }

  private startTicker(): void {
    this.stopTicker();
    this.ticker = setInterval(() => this.tick(), this.options.tickIntervalMs ?? TICK_INTERVAL_MS);
    this.ticker.unref?.();
  }

  private stopTicker(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private settleFirstReading(): void {
    const resolve = this.resolveFirstReading;
    this.resolveFirstReading = null;
    resolve?.();
  }
}

/** The error a play of sonn's that did not go out rejects with. */
function notSent(outcome: OwnCommandOutcome, what: string): Error {
  return new Error(
    outcome === 'disabled' || outcome === 'dry-run'
      ? `BluOS commands are ${outcome === 'disabled' ? 'disabled' : 'in dry-run'}; the player was not asked to play ${what}`
      : `the BluOS player was not asked to play ${what} (${outcome})`,
  );
}

/**
 * A reading that came after `before`: one that differs from it by its etag, as the player answers a
 * long poll at its timeout with the same one; any newer reading from a player that gives none.
 */
function isNewerReading(status: BluOsStatus, before: BluOsStatus | null): boolean {
  if (status === before) return false;
  return before === null || before.etag === null || status.etag !== before.etag;
}
