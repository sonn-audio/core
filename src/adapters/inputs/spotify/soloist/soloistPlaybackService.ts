import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { OutsideTrack } from '@/ports/OutsidePlayerPort';
import type { PlaybackMetadata } from '@/ports/types/playback';
import { PulseSoundCard } from '@/adapters/inputs/pulse/pulseSoundCard';
import type { SampleSpec } from '@/adapters/inputs/pulse/pulseProtocol';
import {
  accountStore,
  applyPreferences,
  hasStoredSession,
  probeBinary,
  reserveWsPort,
  startPersistent,
  zoneStore,
  type SoloistRunHandle,
  type SoloistStore,
} from '@/adapters/inputs/spotify/soloist/soloistProcess';
import {
  SoloistTrackRun,
  type TrackRunEnd,
  type TrackRunFailure,
} from '@/adapters/inputs/spotify/soloist/soloistTrackRun';
import { SoloistOutsidePlayback } from '@/adapters/inputs/spotify/soloist/soloistOutsidePlayback';
import { fetchBuild } from '@/adapters/inputs/spotify/soloist/soloistUpdater';
import {
  activateKept,
  compareVersions,
  newestUsable,
  notePlayed,
  placeBuild,
  type BuildPlacement,
} from '@/adapters/inputs/spotify/soloist/soloistBuilds';
import type { SoloistKeptBuild } from '@/domain/config/types';
import {
  clampVolume,
  readTrack,
  SoloistWsClient,
  type SoloistQueueEntry,
  type SoloistStateEvent,
  type SoloistRepeat,
} from '@/adapters/inputs/spotify/soloist/soloistWsClient';
import type { SpotifyConnectController, SpotifyQueueTrack } from '@/ports/InputsPort';

/**
 * How often to ask Spotify whether it has published a new build.
 *
 * Daily, because a build lasts 90 days and there is no hurry — and because with an etag the check
 * costs a couple of hundred bytes, so there is nothing to save by doing it less.
 */
const BUILD_CHECK_INTERVAL_MS = 24 * 3600_000;
/**
 * How long a room's stopped daemon gets to exit before its replacement starts anyway.
 *
 * A room's store is one lock, held until the process has gone. Measured on a build switch, a daemon
 * that had signed in took about 2 s to tear down, against 20 ms for one that never had, and a
 * replacement started in between was refused the store and exited (#517). Bounded, so a process
 * that hangs on its way out cannot keep its room out of the Spotify app for good.
 */
const DAEMON_EXIT_WAIT_MS = 10_000;
/**
 * How long a volume arriving around an activation is treated as Connect's rather than a listener's.
 *
 * Four seconds, the same window the librespot backend needed: the handshake reports the device's
 * stored level once the account moves, sometimes more than once, and always within a moment of it.
 */
const ACTIVATION_VOLUME_LATCH_MS = 4000;
/**
 * How long a track waits for another room to let go of the account's store.
 *
 * An account plays in one room at a time — Spotify's rule, and the engine's too, since one store
 * takes one run. So a second room asking for the same account is refused rather than allowed to
 * steal the first one's music, which is the right way round. Short wait only, for the case where
 * the first room has just stopped and its process is on its way out.
 */
const STORE_WAIT_MS = 1500;

/**
 * How long a track run gets to open its stream once it says it is playing.
 *
 * "Playing" is what the engine intends, not what it is doing: it is reported in the same
 * millisecond the run becomes the active device, and the audio follows only once the track has
 * been fetched and started. A third of a second on a quick host; a slow one took longer than the
 * five seconds this used to be, and every track was given up on before it could sound (#394). A
 * slow start is still a start. The run exiting ends the wait early.
 */
const STREAM_WAIT_MS = 20_000;

/**
 * How long a takeover from the Spotify app waits for Soloist to open its stream.
 *
 * Long, because the stream follows playback rather than the app picking the room: a room picked
 * while paused opens it when somebody presses play (#457). A room that stopped being the app's in the
 * meantime is left alone when the stream comes, and one picked after the wait ran out is taken over
 * by its next play.
 */
const TAKEOVER_STREAM_WAIT_MS = 120_000;

/**
 * How soon a run has to fail, before a sound, for the failure to count as a refusal: counted from
 * when its engine said it was playing, or from the start for an engine that never said so. Not
 * from the start in the first case: the first run after a restart can take 15 s to bring its engine
 * up, and its refusal went uncounted (#468).
 */
const REFUSED_AT_ONCE_MS = 5000;

/**
 * How long after one of this server's runs let go of an account a start is still the same listening
 * carrying on, rather than a new one that has to ask where the account is: the next track of a
 * queue, a skip, play after a pause that ran out. Spotify still reports the account on the room's
 * run for a while after it has exited, so asking then would only find the room itself.
 */
const LET_GO_RECENTLY_MS = 15_000;
/** How long a start waits for Spotify to say where the account is playing; no answer starts it. */
const PLAYBACK_LOOKUP_TIMEOUT_MS = 2000;
/**
 * How long a refusal answers for the account without asking again. A refused first track is asked
 * for a second time while its queue is built, a moment later, and the answer will not have changed.
 */
const ELSEWHERE_KEPT_MS = 5000;

/** Where an account is playing, as Spotify's Web API reports it. */
export type SpotifyPlaybackLookup = (
  accountId: string,
) => Promise<{ isPlaying: boolean; deviceId: string; deviceName: string } | null>;

/**
 * A start refused because the account is playing on a device of somebody else's and taking over is
 * switched off. Read by name upstream, which may not import this class.
 */
export class SpotifyPlayingElsewhereError extends Error {
  constructor(public readonly device: string) {
    super(`spotify is playing on ${device}`);
    this.name = 'SpotifyPlayingElsewhereError';
  }
}

/** Everything that has to be true before an account can play, named so the UI can say which is not. */
export type SoloistReadiness =
  | { ready: true }
  | {
    ready: false;
    reason: 'no_api_key' | 'no_binary' | 'not_executable' | 'no_account' | 'not_paired';
  };

/**
 * Who is deciding what plays in a room.
 *
 * `idle` is nobody: the room's daemon is sitting there advertising itself, and anything it reports
 * playing is somebody picking the room in their Spotify app — which is the one state a takeover
 * can be adopted from.
 *
 * `queue` is this server working through its own list, and it no longer goes through that daemon at
 * all: every track is its own `--single-track` run from the account it came from. While the queue
 * owns a room, everything the daemon says is about an account playing somewhere else, so none of it
 * is read. That is what the split bought — the end of a track, a pause and a skip used to arrive
 * looking identical.
 *
 * `connect` is someone driving the room from the Spotify app, where Soloist owns the queue and
 * moving to the next track is ordinary rather than something to be read into.
 */
type Owner = 'idle' | 'queue' | 'connect';

/**
 * The volume Connect hands a device when that device takes the account, still to be dropped.
 *
 * `value` is empty until the first one arrives: which level it is cannot be known in advance, and
 * recognising its repeats after the window has closed is the whole point of remembering it.
 */
export type VolumeLatch = { until: number; value: number | null };

/** One zone's Connect device: the process, its control channel, and whatever it is playing. */
type ZoneRunner = {
  handle: SoloistRunHandle;
  ws: SoloistWsClient;
  owner: Owner;
  /** The run playing this room's own queue, when there is one. Never this daemon. */
  track: SoloistTrackRun | null;
  /** What is sounding now, so a repeat of the same event is not treated as a change. */
  currentUri: string | null;
  /** The current track in full, since the queue Soloist reports leaves it out. */
  currentTrack: SpotifyQueueTrack | null;
  /** Either side of the current track, as Soloist last reported it. */
  queue: { previous: string[]; upcoming: string[] };
  stream: Readable | null;
  /**
   * Armed for as long as an adoption is on its way.
   *
   * Adopting waits for the player to say what format it plays in, and `stream` is still null for
   * however long that takes — so the condition that started the adoption is still true when the
   * next event arrives. Every other adopt here is edge-triggered; the one on `playing` is not,
   * because the app keeps saying `playing` while the music runs.
   */
  adopting: boolean;
  /**
   * Set while the zone is being held for a pause the Spotify app asked for.
   *
   * What makes the difference between a resume and the app simply saying what it is doing. Reading
   * `playing` alone as a resume would be level-triggered against an event the app repeats while
   * the music runs, and a zone told to carry on when it already is restarts its position clock
   * and sends a resume to every output for its trouble.
   */
  paused: boolean;
  /**
   * The level this zone and Soloist last agreed on.
   *
   * Both directions write it, which is what keeps them from chasing each other: a `set_volume` of
   * ours comes straight back as a `volume_changed`, and a level equal to the one already agreed is
   * nobody asking for anything.
   */
  volume: number | null;
  /** Armed while the volume Connect reports for an activation is still to be ignored. */
  volumeLatch: VolumeLatch | null;
  /** The room's level, held while the device is idle and sent once it takes the account (#445). */
  heldVolume: number | null;
  /**
   * Shuffle and repeat as Soloist last reported them, and whether the zone has been told.
   *
   * Remembered rather than passed straight on because they ride on every `playback_state` as well
   * as on `options_changed`, and a takeover reports them before the zone is the app's to tell.
   */
  modes: { shuffle: boolean; repeat: SoloistRepeat } | null;
  modesPublished: boolean;
  /**
   * Where Soloist last said the track was, and when, so a takeover can start the zone's clock
   * there rather than at zero. The report that comes with the takeover arrives before the zone is
   * the app's, and nothing says it again until somebody seeks (#497).
   */
  lastPosition?: { uri: string | null; ms: number; at: number; playing: boolean } | null;
};

/**
 * Whether a volume Soloist reports is somebody moving the slider in the Spotify app.
 *
 * Two kinds are not. Our own `set_volume` arrives back as a `volume_changed` a moment later, and
 * Connect hands a device its stored level the instant that device takes the account — the device
 * picker's slider rather than anyone's hand, and following it would overwrite the zone's own
 * default at the start of every session. So a level inside the activation window is dropped, and
 * afterwards only repeats of the one seen there.
 *
 * The window has to expire even when nothing arrived in it. Measured on a real start, the burst
 * either never comes or comes while the zone is still setting the track up, where every event is
 * ignored anyway — and a latch left waiting for it swallows the first genuine turn of the knob
 * instead. Its late arrival is the lesser risk of the two, and the level this server sends on
 * starting makes it unlikely: what Connect then has stored for the device is the room's own level.
 *
 * The latch that comes back is what the caller should keep: `null` once released.
 */
export function classifyVolumeReport(args: {
  level: number;
  /** The level the zone and Soloist last agreed on, if any. */
  agreed: number | null;
  latch: VolumeLatch | null;
  now: number;
}): { follow: boolean; latch: VolumeLatch | null; reason: 'listener' | 'echo' | 'activation' } {
  const { level, agreed, latch, now } = args;
  if (level === agreed) {
    return { follow: false, latch, reason: 'echo' };
  }
  if (latch && now < latch.until) {
    // The first one seen is Connect's, and remembering it keeps its repeats recognisable later.
    return {
      follow: false,
      latch: { until: latch.until, value: latch.value ?? level },
      reason: 'activation',
    };
  }
  if (latch && latch.value !== null && level === latch.value) {
    return { follow: false, latch, reason: 'activation' };
  }
  return { follow: true, latch: null, reason: 'listener' };
}

function urisOf(entries: SoloistQueueEntry[] | undefined): string[] {
  return (entries ?? [])
    .map((entry) => entry?.item?.uri)
    .filter((uri): uri is string => Boolean(uri));
}

/**
 * The app's queue with the current track put back where it belongs.
 *
 * `queue_changed` names what has been played and what is to come but not what is playing, so
 * mirroring it verbatim would leave a gap at exactly the place a listener looks first — and the
 * zone would have nothing to anchor its own position to.
 */
export function buildMirroredQueue(
  current: SpotifyQueueTrack,
  previous: SoloistQueueEntry[] | undefined,
  upcoming: SoloistQueueEntry[] | undefined,
): { tracks: SpotifyQueueTrack[]; currentIndex: number } {
  const asTracks = (entries: SoloistQueueEntry[] | undefined): SpotifyQueueTrack[] =>
    (entries ?? [])
      .map((entry) => queueTrackOf(readTrack(entry?.item), entry?.uid))
      .filter((track): track is SpotifyQueueTrack => track !== null);
  const before = asTracks(previous);
  return { tracks: [...before, current, ...asTracks(upcoming)], currentIndex: before.length };
}

/** A queue line, as the rest of this server wants a track described. */
function queueTrackOf(
  track: ReturnType<typeof readTrack>,
  uid?: string,
): SpotifyQueueTrack | null {
  return track.uri
    ? {
      uri: track.uri,
      ...(uid ? { uid } : {}),
      title: track.title,
      artist: track.artist,
      album: track.album,
      coverUrl: track.coverUrl,
      durationSec: track.durationSec,
    }
    : null;
}

/**
 * Plays Spotify through the user's own Soloist build.
 *
 * Two jobs, and they are deliberately separate processes on separate stores.
 *
 * A room is a Spotify Connect device: one daemon per zone, kept running, advertising itself and
 * never signed in from here. Whoever picks the room in their own Spotify app is the one who signs
 * it in, so a room belongs to whoever took it last and there is nothing to pair from this side.
 *
 * A room playing this server's own queue is one `--single-track` run per track, started from the
 * store of the account the track came from. That is what makes the end of a track a fact rather
 * than a guess — the process exits — and what makes playing from a second account nothing more
 * than starting from a second directory.
 */
export class SoloistPlaybackService {
  private readonly log = createLogger('Input', 'Soloist');
  /** The sound card Soloist plays into: no daemon, the audio lands in this process. */
  private readonly audio = new PulseSoundCard('soloist');
  private readonly runners = new Map<number, ZoneRunner>();
  /**
   * Track runs for rooms with no Connect daemon of their own.
   *
   * A room only has a daemon when Soloist is the chosen player and the room has been synced; a
   * track can be asked for before that, and it plays regardless — the daemon is what makes a room
   * appear in the Spotify app, not what makes it sound.
   */
  private readonly orphanRuns = new Map<number, SoloistTrackRun>();
  /**
   * How often each room's track was put down. A start reads it once it has put the room's last
   * track down itself, and a different number by the time its run is up means the room was stopped
   * or moved on while the run was starting (#479).
   */
  private readonly finishes = new Map<number, number>();
  /**
   * Runs that have been told to stop but may not have gone yet, per account.
   *
   * A data directory holds a lock, so the next track cannot start from the same account until the
   * previous process has actually exited. Killing it is not the same as it having gone: measured,
   * a run spawned straight after a kill is refused outright — which is what a skip looked like.
   *
   * Kept by account rather than by room, because the store is the account's: a run put down in one
   * room is exactly what the next room has to wait for when it asks for that same account.
   */
  private readonly draining = new Map<string, Promise<void>>();
  /** Why the last track would not start, so the screen can say something better than "no". */
  private lastFailure: TrackRunFailure | null = null;
  /**
   * Accounts whose last run was refused at once, before a sound, so their next one gets a second go.
   *
   * Measured on a playlist whose first track was not available to the account: the engine refused
   * it ("player error (22)"), the run started straight after for the next track failed too ("player
   * error (24)") on a track that played when picked on its own, and the run after that played. A
   * queue lost the refused track and the good one behind it (#468).
   */
  private readonly refusedAtOnce = new Set<string>();

  /**
   * The start in progress per account, which the next one waits for.
   *
   * Two starts that overlap both put down what was playing, both find the store free and both start
   * an engine on it; the second engine is refused the store, and the caller it belonged to is told
   * the track would not play while the first one sounds. A presence start sends a play and a room
   * favorite 2 ms apart: the play resumes the zone's queue, the favorite starts its own, and the
   * room showed "could not be played" over music that was playing (#466). Taking turns, the later
   * start puts down the earlier one the way a skip does.
   */
  private readonly startTurns = new Map<string, Promise<void>>();
  /** How many track starts each room has asked for, so a start can tell it was overtaken. */
  private readonly startsAsked = new Map<number, number>();
  private readonly starting = new Map<number, Promise<ZoneRunner | null>>();
  /**
   * Daemons that have been told to stop but may not have gone yet, per room: true once one has
   * exited, false if it outlasted {@link DAEMON_EXIT_WAIT_MS}.
   *
   * A room's restart waits for this, whatever asked for it. A build switch, a rename and a quality
   * change all stopped a daemon and started the next one at once, and a daemon that had signed in
   * was still holding the store, so its replacement was refused and the room dropped out of the
   * Spotify app (#517).
   */
  private readonly exiting = new Map<number, Promise<boolean>>();
  /** Rooms with a track of their own queue on its way, before its run is the room's. */
  private readonly queueStarts = new Map<number, number>();
  /** Track lengths as Soloist reported them, so a position update can carry one. */
  private readonly durations = new Map<number, number>();
  /**
   * The format each room's stream was handed over in, so a track that is to play on in that stream
   * can be held to it: the engine reading it was started for exactly this and nothing else.
   */
  private readonly streamSpecs = new Map<number, SampleSpec>();
  /** How many line-ups each room has had, so one that was dropped can tell. */
  private readonly lineUps = new Map<number, number>();

  /** When each account was last let go of by a run of this server's; see `LET_GO_RECENTLY_MS`. */
  private readonly letGo = new Map<string, number>();
  /**
   * Rooms whose track has been played out by its run and is still being heard, with the account it
   * was on. No run holds the account then, but the room's next track is about to want it.
   */
  private readonly playedOut = new Map<number, { account: string; at: number }>();
  /** Tracks for listeners that are not a room; see {@link openOutsideTrack}. */
  private readonly outside = new SoloistOutsidePlayback({
    audio: this.audio,
    settings: () => this.settings,
    ready: async (account) => (await this.readiness(account)).ready,
    takeStartTurn: (account) => this.takeStartTurn(account),
    roomPlaying: (account) => this.roomPlaying(account),
    playingElsewhere: (account) => this.playingElsewhere(null, account),
    drained: (account) => this.drained(account),
    letGo: (account, gone) => {
      this.draining.set(account, gone);
      this.letGo.set(account, Date.now());
    },
    played: () => this.markPlayed(),
    failed: (failure) => {
      this.lastFailure = failure;
      if (failure === 'expired') void this.updateBuild('expired');
    },
    storeWaitMs: STORE_WAIT_MS,
    streamWaitMs: STREAM_WAIT_MS,
  });

  /** The last refusal per account, while it still answers; see `ELSEWHERE_KEPT_MS`. */
  private readonly elsewhere = new Map<string, { device: string; at: number }>();
  /** Each store's Connect device id, read once: it is made when a store is first used and kept. */
  private readonly deviceIds = new Map<string, string | null>();
  private playbackLookup: SpotifyPlaybackLookup | null = null;

  private controller: SpotifyConnectController | null = null;
  private buildTimer: NodeJS.Timeout | null = null;
  private buildChange: Promise<void> = Promise.resolve();
  /** The version in use, as last probed, so marking it played costs no process start. */
  private activeBuild: { version: string; expiresAt?: number } | null = null;

  constructor(private readonly configPort: ConfigPort) {}

  /**
   * The way back into the zone, for playback this server did not start.
   *
   * Everything routed through it rather than driven directly, so the ZoneManager's own check —
   * is spotify still this zone's input — can refuse an update from a room that has moved on.
   */
  public setController(controller: SpotifyConnectController): void {
    this.controller = controller;
  }

  /** How to ask Spotify where an account is playing, for a room that may not take it over. */
  public setPlaybackLookup(lookup: SpotifyPlaybackLookup): void {
    this.playbackLookup = lookup;
  }

  private get settings() {
    return this.configPort.getConfig()?.content?.spotify?.soloist ?? {};
  }

  /**
   * Whether this server can play Spotify at all, which is the same question as whether it has a key.
   *
   * The key is personal and Premium-only, so it is never there by accident: somebody went and got
   * it, and the only reason to do that is to play Spotify. Clearing it is how you turn this off.
   */
  public isEnabled(): boolean {
    return Boolean(this.settings.apiKey?.trim());
  }

  /**
   * Start a Soloist for every zone, so each one is a Connect device from the moment the server is.
   *
   * Eager on purpose, and this is the whole of what these processes are for: a room with no process
   * is not in the Spotify app's device list, so nobody can pick it. Starting one is also how a room
   * comes to be signed in at all — with no stored session it advertises itself and waits, and
   * whoever picks it is the one who signs it in. Lazily starting on the first play would mean a
   * room could only be reached from a phone after it had already been played from here, which is
   * backwards.
   *
   * Playing this server's own queue does not go through any of them; see `getPlaybackSource`.
   */
  public async syncZones(zoneIds: number[]): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    this.watchForBuilds();
    const wanted = new Set(zoneIds);
    // A zone that no longer does Spotify must stop appearing in the device list, which means its
    // process has to go — there is no way to run Soloist without it advertising itself.
    for (const [zoneId, runner] of [...this.runners]) {
      if (!wanted.has(zoneId)) {
        this.log.info('zone no longer does spotify; stopping its soloist', { zoneId });
        this.finishTrack(zoneId);
        this.stopRunner(zoneId, runner);
        await this.audio.remove(zoneId);
      }
    }
    for (const zoneId of wanted) {
      await this.ensureRunner(zoneId).catch(() => null);
    }
  }

  /**
   * Give up the daemons a changed quality setting or API key has to reach.
   *
   * The prefs and the key are read once, when a process starts, so a room that is already
   * advertising itself is still on the settings it was born with — a switch that only takes
   * effect after a restart of the whole server is not a switch. Dropping the runners here is
   * enough: the `syncZones` that follows every settings change starts them again, and starting is
   * what writes the prefs and passes the key.
   *
   * A room the app is playing through is left alone. Taking somebody's music away to apply a
   * preference they would hear on the next track is the wrong way round; it picks the change up
   * when that session ends. Nothing is done for this server's own queue either, and nothing needs
   * to be: a track run states the prefs and the key itself, every track.
   */
  public dropForSettingsChange(): void {
    for (const [zoneId, runner] of [...this.runners]) {
      if (runner.owner === 'connect') {
        this.log.info('a room the app is playing through keeps its settings until that session ends', {
          zoneId,
        });
        continue;
      }
      this.log.info('restarting soloist so the changed settings reach this room', { zoneId });
      this.finishTrack(zoneId);
      this.stopRunner(zoneId, runner);
    }
  }

  /**
   * Keep the program itself up to date.
   *
   * Soloist expires 90 days after it was built, and until now that meant someone had to notice a
   * dead room, work out why, and go and fetch a new one. Spotify publishes builds as plain files
   * with an etag, so this asks daily and installs what it finds. Switching the backend on with
   * nothing installed fetches one straight away, which is the whole of the setup this step used
   * to be.
   */
  private watchForBuilds(): void {
    if (this.buildTimer) {
      return;
    }
    void this.updateBuild('startup');
    this.buildTimer = setInterval(() => void this.updateBuild('daily'), BUILD_CHECK_INTERVAL_MS);
    // Nothing here should hold the process open.
    this.buildTimer.unref?.();
  }

  private updateBuild(reason: 'startup' | 'daily' | 'expired'): Promise<void> {
    return this.oneBuildChangeAtATime(() => this.checkForBuild(reason));
  }

  /**
   * Builds are moved about on disk and written to the config, so a daily check landing during a
   * choice made in the admin screen would leave either of them describing the other's work.
   */
  private oneBuildChangeAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = this.buildChange.then(work, work);
    this.buildChange = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async checkForBuild(reason: 'startup' | 'daily' | 'expired'): Promise<void> {
    const now = Date.now();
    let installed = await probeBinary();
    const expired =
      reason === 'expired' ||
      (installed.present && typeof installed.expiresAt === 'number' && installed.expiresAt <= now);
    let mustReplace = false;
    if (expired) {
      mustReplace = !(await this.leaveExpiredBuild(installed.version, now));
      installed = await probeBinary();
    }
    this.activeBuild = installed.present && installed.version
      ? { version: installed.version, expiresAt: installed.expiresAt }
      : null;

    // With nothing to fall back on, what Spotify has now is better than what will not start, even
    // if it is the same download as last time.
    const known = installed.present && !mustReplace ? this.settings.build : undefined;
    const result = await fetchBuild(known);
    if (result.status === 'unsupported-arch') {
      this.log.info('spotify publishes no soloist for this machine; upload one by hand', {
        arch: result.arch,
      });
      return;
    }
    if (result.status === 'failed') {
      // Never fatal: an installed build keeps playing, and an absent one is already reported by
      // readiness as the thing that is missing.
      this.log.warn('could not fetch a soloist build', { reason, message: result.message });
      await this.recordBuild({});
      return;
    }
    if (result.status === 'unchanged') {
      this.log.debug('soloist build is current', { reason });
      await this.recordBuild({ signature: result.signature });
      return;
    }
    const placement = await placeBuild(result.program, {
      activate: mustReplace || this.settings.autoUpdate !== false,
      builds: this.settings.builds ?? [],
      now,
    }).catch((error: unknown) => {
      this.log.warn('could not take the downloaded soloist into use', {
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (!placement) {
      return;
    }
    await this.recordBuild(
      { signature: result.signature, digest: result.digest, installedAt: now },
      placement.builds,
    );
    if (placement.outcome !== 'kept') {
      const entry = placement.builds.find((build) => build.version === placement.version);
      this.activeBuild = { version: placement.version, expiresAt: entry?.expiresAt };
    }
    if (placement.outcome === 'kept') {
      this.log.info('a new soloist version is available; automatic updates are off, so it waits to be picked', {
        version: placement.version,
        inUse: placement.activeVersion,
      });
      return;
    }
    await this.adoptNewBuild();
  }

  /**
   * Move off a version that no longer starts.
   *
   * The version in use can be one picked by hand and held back from updates, and Spotify
   * publishes only its latest version, so there is no renewing it: on the day it expires, the
   * newest version kept here takes over and updates go back on, since staying on an old version
   * is no longer something that can be chosen. False when nothing kept here would start either.
   */
  private async leaveExpiredBuild(version: string | undefined, now: number): Promise<boolean> {
    const builds = this.settings.builds ?? [];
    const fallback = newestUsable(builds, version, now);
    const wasPinned = this.settings.autoUpdate === false;
    if (!fallback) {
      this.log.warn('soloist has expired and no other version is kept; fetching the current one', {
        version,
      });
      await this.saveBuildSettings({ autoUpdate: true });
      return false;
    }
    try {
      const switched = await activateKept(fallback.version, builds, now);
      await this.saveBuildSettings({ autoUpdate: true, builds: switched.builds });
      this.log.warn('soloist expired; switched to the newest version kept here', {
        expired: version,
        version: fallback.version,
        ...(wasPinned ? { autoUpdate: 'back on' } : {}),
      });
      await this.adoptNewBuild();
      return true;
    } catch (error) {
      this.log.warn('could not switch from an expired soloist', {
        version: fallback.version,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Put a kept version to use, picked by hand.
   *
   * Picking one is choosing to stay on it, so automatic updates go off: otherwise the next
   * download would undo the choice the same day.
   */
  public activateBuild(version: string): Promise<void> {
    return this.oneBuildChangeAtATime(async () => {
      const switched = await activateKept(version, this.settings.builds ?? []);
      await this.saveBuildSettings({ autoUpdate: false, builds: switched.builds });
      const probe = await probeBinary();
      this.activeBuild = probe.version ? { version: probe.version, expiresAt: probe.expiresAt } : null;
      this.log.info('soloist version picked by hand; automatic updates are off', {
        version,
        previous: switched.previous,
      });
      if (switched.previous) {
        await this.adoptNewBuild();
      }
    });
  }

  /**
   * Take a program uploaded by hand. Somebody went and got it to use it, so it is put to use
   * whatever the setting says, and the version it replaces is kept like any other.
   */
  public installUploadedBuild(program: Buffer): Promise<BuildPlacement> {
    return this.oneBuildChangeAtATime(async () => {
      const placement = await placeBuild(program, {
        activate: true,
        builds: this.settings.builds ?? [],
      });
      await this.saveBuildSettings({ builds: placement.builds });
      const probe = await probeBinary();
      this.activeBuild = probe.version ? { version: probe.version, expiresAt: probe.expiresAt } : null;
      if (placement.outcome !== 'kept') {
        await this.adoptNewBuild();
      }
      return placement;
    });
  }

  /**
   * Switch automatic updates on or off. On again, a newer version that was waiting is put to use
   * now, rather than at the next download, which may be weeks away.
   */
  public setAutoUpdate(enabled: boolean): Promise<void> {
    return this.oneBuildChangeAtATime(async () => {
      await this.saveBuildSettings({ autoUpdate: enabled });
      if (!enabled) {
        return;
      }
      const probe = await probeBinary();
      const waiting = newestUsable(this.settings.builds ?? [], probe.version, Date.now());
      if (!waiting || (probe.version && compareVersions(waiting.version, probe.version) <= 0)) {
        return;
      }
      const switched = await activateKept(waiting.version, this.settings.builds ?? []);
      await this.saveBuildSettings({ builds: switched.builds });
      this.activeBuild = { version: waiting.version, expiresAt: waiting.expiresAt };
      this.log.info('automatic updates on; the newer soloist that was waiting is in use', {
        version: waiting.version,
        previous: switched.previous,
      });
      await this.adoptNewBuild();
    });
  }

  /** The versions on this machine and which one is in use, for the admin screen. */
  public async buildHistory(): Promise<{
    autoUpdate: boolean;
    activeVersion: string | null;
    builds: SoloistKeptBuild[];
  }> {
    const probe = await probeBinary();
    const activeVersion = probe.present ? (probe.version ?? null) : null;
    const builds = this.settings.builds ?? [];
    // The version in use is listed even before anything was recorded about it: an install from
    // before versions were kept has it only on disk until it is renewed or plays a track.
    const listed =
      activeVersion && !builds.some((build) => build.version === activeVersion)
        ? [
          ...builds,
          {
            version: activeVersion,
            expiresAt: probe.expiresAt,
            installedAt: this.settings.build?.installedAt ?? Date.now(),
          },
        ]
        : builds;
    return { autoUpdate: this.settings.autoUpdate !== false, activeVersion, builds: listed };
  }

  /**
   * Note that the version in use played something, once audio is on its way. The last version
   * that played is kept whatever else Spotify publishes, so there is always one to go back to.
   */
  private markPlayed(): void {
    void this.oneBuildChangeAtATime(async () => {
      if (!this.activeBuild) {
        const probe = await probeBinary();
        if (!probe.version) {
          return;
        }
        this.activeBuild = { version: probe.version, expiresAt: probe.expiresAt };
      }
      const builds = notePlayed(
        this.settings.builds ?? [],
        this.activeBuild.version,
        this.activeBuild.expiresAt,
        Date.now(),
      );
      if (builds) {
        await this.saveBuildSettings({ builds });
      }
    }).catch(() => undefined);
  }

  private async saveBuildSettings(patch: { autoUpdate?: boolean; builds?: SoloistKeptBuild[] }): Promise<void> {
    await this.configPort.updateConfig((cfg) => {
      const spotify = cfg.content?.spotify;
      if (!spotify) {
        return;
      }
      spotify.soloist = { ...(spotify.soloist ?? {}), ...patch };
    });
  }

  /**
   * Put a freshly installed build to use.
   *
   * A running process holds its own copy of the program, so replacing the file changes nothing
   * until it restarts — and restarting a room that is playing would cut the music for a program
   * that has 90 days left. So it waits: rooms that are idle pick it up now, the rest at the next
   * check, or whenever they next stop.
   */
  private async adoptNewBuild(): Promise<void> {
    const playing = [...this.runners.values()].some((runner) => runner.stream !== null);
    if (playing) {
      this.log.info('new soloist build installed; rooms will pick it up once they are quiet');
      return;
    }
    const zoneIds = [...this.runners.keys()];
    for (const zoneId of zoneIds) {
      const runner = this.runners.get(zoneId);
      if (runner) {
        this.stopRunner(zoneId, runner);
      }
    }
    // All stopped before any is started, so they tear down side by side; each start below waits
    // for its own room's old process to have gone.
    const failed: number[] = [];
    for (const zoneId of zoneIds) {
      if (!(await this.ensureRunner(zoneId).catch(() => null))) {
        failed.push(zoneId);
      }
    }
    // Said as it is: a room that did not come back is missing from the Spotify app, and a line
    // saying they all restarted is what hid that.
    if (failed.length > 0) {
      this.log.warn('not every room came back on the new soloist build', {
        zones: zoneIds.length,
        failed,
      });
      return;
    }
    this.log.info('rooms restarted on the new soloist build', { zones: zoneIds.length });
  }

  private async recordBuild(
    patch: {
      signature?: string;
      digest?: string;
      installedAt?: number;
    },
    builds?: SoloistKeptBuild[],
  ): Promise<void> {
    try {
      await this.configPort.updateConfig((cfg) => {
        const spotify = cfg.content?.spotify;
        if (!spotify) {
          return;
        }
        const previous = spotify.soloist?.build ?? {};
        spotify.soloist = {
          ...(spotify.soloist ?? {}),
          build: { ...previous, ...patch, checkedAt: Date.now() },
          ...(builds ? { builds } : {}),
        };
      });
    } catch {
      /* best effort; the figure is a convenience, not state anything depends on */
    }
  }

  /** Stop every zone's Soloist, for when the backend is switched off. */
  public async stopAllZones(): Promise<void> {
    this.outside.releaseAll();
    for (const run of this.orphanRuns.values()) {
      run.stop();
    }
    this.orphanRuns.clear();
    for (const [zoneId, runner] of [...this.runners]) {
      this.finishTrack(zoneId);
      this.stopRunner(zoneId, runner);
    }
    // The cards go too. They exist for these players and nothing else, and a socket left listening
    // for a backend nobody selected is an open door onto a room with no one behind it.
    await this.audio.stop();
  }

  /** Everything that has to be true before a zone can play, named so the UI can say which is not. */
  public async readiness(accountId: string): Promise<SoloistReadiness> {
    if (!this.settings.apiKey?.trim()) {
      return { ready: false, reason: 'no_api_key' };
    }
    const binary = await probeBinary();
    if (!binary.present) {
      return { ready: false, reason: 'no_binary' };
    }
    if (!binary.executable) {
      return { ready: false, reason: 'not_executable' };
    }
    if (!accountId) {
      return { ready: false, reason: 'no_account' };
    }
    if (!(await hasStoredSession(accountStore(accountId)))) {
      // Rooms need no pairing at all now; an account does, once, and until then there is no stored
      // session for a run to restore — it would advertise itself and wait for nobody.
      return { ready: false, reason: 'not_paired' };
    }
    return { ready: true };
  }

  /** Why the last track would not play, so a screen can name it rather than saying nothing. */
  public lastPlaybackFailure(): TrackRunFailure | null {
    return this.lastFailure;
  }

  /** Which accounts can play, for the screen that offers to pair the ones that cannot. */
  public async pairedAccounts(): Promise<Array<{ id: string; label: string; paired: boolean }>> {
    const accounts = this.configPort.getConfig()?.content?.spotify?.accounts ?? [];
    return Promise.all(
      accounts
        .filter((account) => Boolean(account.id))
        .map(async (account) => ({
          id: account.id as string,
          label: account.displayName || account.name || account.user || (account.id as string),
          paired: await hasStoredSession(accountStore(account.id as string)),
        })),
    );
  }

  /** The store one account's playback runs from, for the pairing flow to sign in. */
  public storeForAccount(accountId: string): SoloistStore {
    return accountStore(accountId);
  }

  private zoneName(zoneId: number): string {
    const zone = this.configPort.getConfig()?.zones?.find((z) => z.id === zoneId);
    return zone?.name?.trim() || `Sonn Zone ${zoneId}`;
  }

  /** Start this zone's Soloist and connect to it, or return the one already running. */
  private async ensureRunner(zoneId: number): Promise<ZoneRunner | null> {
    const existing = this.runners.get(zoneId);
    if (existing) {
      return existing;
    }
    const inFlight = this.starting.get(zoneId);
    if (inFlight) {
      return inFlight;
    }
    const promise = this.waitForExit(zoneId)
      .then(() => this.startRunner(zoneId))
      .finally(() => this.starting.delete(zoneId));
    this.starting.set(zoneId, promise);
    return promise;
  }

  /**
   * Stop a room's daemon and note that it is on its way out, for the room's next start to wait on.
   *
   * Stopping a process is asking it to go, not it having gone: a daemon that had signed in takes
   * about 2 s to sign out, and holds the room's store until it has (#517).
   */
  private stopRunner(zoneId: number, runner: ZoneRunner): void {
    runner.ws.close();
    runner.handle.stop();
    this.runners.delete(zoneId);
    let timer: NodeJS.Timeout | undefined;
    const gone = Promise.race([
      runner.handle.done.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), DAEMON_EXIT_WAIT_MS);
        timer.unref?.();
      }),
    ]).then((exited) => {
      clearTimeout(timer);
      if (this.exiting.get(zoneId) === gone) {
        this.exiting.delete(zoneId);
      }
      return exited;
    });
    this.exiting.set(zoneId, gone);
  }

  /** Until the room's last daemon has let go of its store, or has had its time to. */
  private async waitForExit(zoneId: number): Promise<void> {
    const pending = this.exiting.get(zoneId);
    if (pending && !(await pending)) {
      this.log.warn('a room\'s old soloist did not exit in time; starting the new one anyway', {
        zoneId,
        waitedMs: DAEMON_EXIT_WAIT_MS,
      });
    }
  }

  private async startRunner(zoneId: number): Promise<ZoneRunner | null> {
    const apiKey = this.settings.apiKey?.trim();
    if (!apiKey) {
      return null;
    }
    if (!(await this.audio.ensure(zoneId))) {
      return null;
    }

    // Stated before the process starts, because that is the only time the engine reads them — and
    // for a room, whoever signs it in gets the room's quality rather than whatever their app had
    // set for a device they have never opened the settings of.
    await applyPreferences(zoneStore(zoneId), {
      lossless: this.settings.lossless !== false,
      // The app is driving, so what a listener expects here is what their other Spotify clients
      // do — which is why this defaults to on. It is a real gain on the samples, though, and the
      // one thing between a lossless stream and a bit-exact one, so it is theirs to turn off.
      normalize: this.settings.normalize !== false,
    });

    // The control channel's port is settled here rather than by Soloist, so there is nothing to
    // wait for a file to tell us. A zone whose port cannot be reserved gets no process: it would
    // play and then answer to nothing, which is worse than saying so.
    let wsPort: number;
    try {
      wsPort = await reserveWsPort();
    } catch (error) {
      this.log.warn('no free port for this zone\'s control channel', {
        zoneId,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    const handle = startPersistent({
      zoneId,
      apiKey,
      deviceName: this.zoneName(zoneId),
      wsPort,
      env: await this.audio.childEnv(zoneId),
    });
    void handle.expiresInDays.then((days) => {
      if (typeof days === 'number') {
        void this.recordExpiry(days);
      }
    });

    const ws = new SoloistWsClient(zoneId, wsPort);
    if (!(await ws.connect())) {
      // Named, because this room is now missing from the Spotify app and the engine's own words
      // are the only record of why: a store another process still holds, for one.
      this.log.warn('soloist did not start for this room', {
        zoneId,
        reason: handle.fault() ?? 'no answer on its control port',
      });
      handle.stop();
      return null;
    }
    // Deliberately not waiting for a login here. A zone that has never been signed in never
    // reports one — it is sitting there advertising itself, which is the only way it can ever be
    // signed in. Requiring it first killed exactly the process that was waiting to be picked, so
    // such a zone could never appear in the Spotify app at all.

    const runner: ZoneRunner = {
      handle,
      ws,
      // Nobody is driving a room that has only just started advertising itself.
      owner: 'idle',
      track: null,
      currentUri: null,
      currentTrack: null,
      queue: { previous: [], upcoming: [] },
      stream: null,
      adopting: false,
      paused: false,
      volume: null,
      volumeLatch: null,
      heldVolume: null,
      modes: null,
      modesPublished: false,
      lastPosition: null,
    };
    ws.on('event', (event: SoloistStateEvent) => this.onEvent(zoneId, event));
    // If the process dies the control channel goes with it; drop the runner so the next play
    // starts a fresh one rather than talking into a closed socket.
    void handle.done.then(() => {
      ws.close();
      // Only while it is still the room's. One that was stopped is no longer, and one that outlived
      // its wait would otherwise take the daemon started after it down with it.
      if (this.runners.get(zoneId) !== runner) {
        return;
      }
      this.log.info('soloist exited; zone will restart it on the next track', { zoneId });
      this.finishTrack(zoneId);
      this.runners.delete(zoneId);
    });

    this.runners.set(zoneId, runner);
    this.log.info('soloist running for zone', { zoneId });
    // A stored session is reported the moment the socket opens, which is before this runner
    // exists — so that first `auth_state` reached an `onEvent` with nothing to act on, and the
    // level would wait for the next time somebody turned the knob.
    if (ws.isLoggedIn) {
      this.seedVolume(zoneId);
    }
    return runner;
  }

  /**
   * What the room's Connect daemon reports, which is only ever about the app.
   *
   * This daemon no longer plays anything of ours, so nothing here has to tell our track apart from
   * somebody else's any more: while the queue owns the room, every one of these events is the
   * account doing something in another room and is dropped on sight. That is the whole of what the
   * split bought — the end of a track, a pause and a skip used to arrive looking identical.
   */
  private onEvent(zoneId: number, event: SoloistStateEvent): void {
    const runner = this.runners.get(zoneId);
    if (!runner) {
      return;
    }
    // A daemon that has just signed in is advertising the level it was started with, and this is
    // the first moment that can be corrected — before this it refuses commands outright. Handled
    // ahead of everything below because a login is about the device rather than about the music:
    // the guards further down are all "is this event about the room's own playback", and this one
    // is not.
    if (event.type === 'auth_state') {
      if (event.logged_in === true) {
        this.seedVolume(zoneId);
      }
      return;
    }
    this.releaseHeldVolume(zoneId, runner);
    // This server is driving the room from its own queue, through a run of its own. Whatever the
    // room's Connect device has to say, it is not about the music that is playing in here.
    if (runner.owner === 'queue' && !this.pickedAfterQueue(zoneId, runner, event)) {
      return;
    }
    const track = readTrack(event.item);
    const uri = track.uri;
    if (runner.ws.isActive) {
      this.notePosition(runner, event, uri);
    }

    // Nothing an inactive device reports is about this room, and everything below would act on it.
    //
    // Connect tells every device the account owns what the account is doing, note for note — same
    // track, same queue, same position. A room that reads that as its own has no way to tell a
    // listener's doing from another room's: two rooms on one account each saw the other's track
    // start, read it as a skip, stepped their own queue and started playing, which made them the
    // active device and set the other one off again.
    if (!runner.ws.isActive) {
      if (runner.owner !== 'connect') {
        // An idle room hears every note of what the account is doing elsewhere. None of it is its
        // business until somebody picks this room.
        return;
      }
      this.log.info('spotify moved playback to another device', { zoneId });
      runner.owner = 'idle';
      runner.currentUri = null;
      runner.currentTrack = null;
      this.finishTrack(zoneId);
      this.controller?.stopPlayback(zoneId);
      return;
    }

    this.letGoOfUnreadStream(zoneId, runner);

    // Just became the active device again, but with nothing carrying its audio.
    //
    // The handoff that moved the account away tore this zone's stream down, and coming back is
    // announced as a `device_changed`, which carries no `status` — so the `status === 'playing'`
    // adopt below never fires on it. Re-adopting here reopens the pipe so playback is consumed
    // again and advances. See #352.
    if (event.type === 'device_changed' && !runner.stream) {
      void this.adoptConnectPlayback(zoneId, event);
      return;
    }

    if (event.options) {
      this.onModesReported(zoneId, runner, event.options);
    }

    // The slider in the Spotify app. Only `volume_changed` — the level rides along on every
    // `playback_state` as well, where it says what the device is set to rather than that anybody
    // just changed it, and acting on those would put the app's level back on the zone continually.
    if (event.type === 'volume_changed' && typeof event.volume === 'number') {
      this.onVolumeReported(zoneId, runner, event.volume);
      return;
    }

    // Both lists arrive together on `queue_changed`, unasked after every change. While the app owns
    // the room they are the only account anyone here has of what is coming.
    if (Array.isArray(event.previous) || Array.isArray(event.upcoming)) {
      runner.queue = {
        previous: urisOf(event.previous),
        upcoming: urisOf(event.upcoming),
      };
      this.publishQueue(zoneId, runner, event);
    }

    if (event.type === 'track_changed' && uri && uri !== runner.currentUri) {
      runner.currentUri = uri;
      runner.currentTrack = queueTrackOf(track);
      if (!runner.stream) {
        // Owned by the app but with nothing carrying its audio: the room was stopped or handed
        // back at some point and the stream went with it, while the app kept sending. Only the
        // labels moved after that — the track showed up in the room and stayed on stop, which
        // reads as playback that never starts. Taking it over again is the whole of the fix.
        void this.adoptConnectPlayback(zoneId, event);
        return;
      }
      // The app moved to its own next track. The stream carries on; only the labels change.
      this.publishTrack(zoneId, track);
      return;
    }

    if (event.status === 'playing') {
      // Playing something nobody here asked for means the zone was taken over from the Spotify
      // app. Adopting it is the whole of Connect: open the pipe and let the zone follow along.
      //
      // A missing stream counts as much as a new track. The app says `playing` for a track this
      // room already believes is current whenever somebody resumes it, and if nothing is carrying
      // the audio then that is precisely the room the app is asking for sound in and cannot get
      // any: the labels, queue and position all keep arriving, so the zone looks alive while it
      // is silent, and no later event ever reaches a path that would open the pipe. See #383.
      if ((uri && uri !== runner.currentUri) || !runner.stream) {
        void this.adoptConnectPlayback(zoneId, event);
        return;
      }
      // A stream that is already on this track, held for a pause the app asked for: this is the
      // app letting it go again. Nothing else ever did — `paused` below holds the zone
      // unconditionally, so a room paused from the app stayed paused while Soloist played on to
      // nobody, and only the next track brought it back. The same silence as above, from the
      // other end.
      if (runner.paused) {
        runner.paused = false;
        this.controller?.resumePlayback(zoneId);
      }
      return;
    }
    if (event.status === 'paused') {
      // Already held: this is the pause the room itself just asked for, coming back. Passing it on
      // again would pause a zone that is paused.
      if (runner.paused) {
        return;
      }
      runner.paused = true;
      this.controller?.pausePlayback(zoneId);
      return;
    }
    if (event.status === 'idle' || event.status === 'stopped') {
      this.log.info('the spotify app stopped this zone', { zoneId });
      runner.owner = 'idle';
      runner.currentUri = null;
      this.finishTrack(zoneId);
      this.controller?.stopPlayback(zoneId);
      return;
    }
    if (event.type === 'position_sync' && typeof event.position?.position_ms === 'number') {
      const elapsed = Math.max(0, Math.round(event.position.position_ms / 1000));
      // Zero arrives on every track change, where the timer has already been reset; forwarding it
      // would hold the clock at the start of a track that is already running.
      if (elapsed > 0) {
        this.controller?.updateTiming(zoneId, elapsed, this.durations.get(zoneId) ?? 0);
      }
    }
  }

  /**
   * Forget a stream the room has stopped reading (#486).
   *
   * A speaker that closes its connection ends the zone's session, and the zone goes by what the
   * speaker reports from then on; nobody tells this input. The stream stayed on the runner, and
   * everything in `onEvent` reads a stream as the room already playing the app: the next tracks
   * only moved the labels, while Soloist played into a card nobody read and sat at 0:00. Without
   * the stream, the next play or track from the app takes the room over again.
   *
   * Not while a takeover is under way: the zone is only just being given the stream.
   */
  private letGoOfUnreadStream(zoneId: number, runner: ZoneRunner): void {
    const stream = runner.stream;
    if (!stream || runner.owner !== 'connect' || runner.adopting) {
      return;
    }
    if (this.controller?.playsStream?.(zoneId, stream) !== false) {
      return;
    }
    this.log.info('the room stopped playing the spotify app; its next play takes the room over again', { zoneId });
    runner.stream = null;
    runner.paused = false;
    stream.destroy();
  }

  /**
   * A level the Spotify app set, on its way to the zone's own volume.
   *
   * Deliberately the zone's volume rather than a gain on the way in: Soloist is run at 100 and the
   * sound card it plays into keeps the level it is handed instead of applying it, so this number
   * has touched no samples. Handing it to the zone puts it exactly where a listener turning the
   * knob in any other client puts it — at the output, which for most of them is the speaker's own
   * volume — and it costs the stream nothing.
   */
  private onVolumeReported(zoneId: number, runner: ZoneRunner, reported: number): void {
    const level = clampVolume(reported);
    const verdict = classifyVolumeReport({
      level,
      agreed: runner.volume,
      latch: runner.volumeLatch,
      now: Date.now(),
    });
    runner.volumeLatch = verdict.latch;
    if (!verdict.follow) {
      this.log.debug('not following a volume soloist reported', {
        zoneId,
        level,
        reason: verdict.reason,
      });
      return;
    }
    runner.volume = level;
    this.log.info('the spotify app set this zone\'s volume', { zoneId, level });
    this.controller?.zoneVolume(zoneId, level);
  }

  /**
   * Put the zone's own level on the app's slider.
   *
   * Told to every daemon that is signed in, not only the one that is sounding. A Connect device
   * carries a level of its own and shows it in the app's device list whether or not anybody is
   * playing through it, and a device that was never told the room's shows the 100 it was started
   * with — a room reading 100 while it is at 12, which is the whole of #372.
   *
   * Safe to send because it is a label rather than a taper. Soloist applies no volume itself: it
   * passes the level to the sound server, and the sound server here is this process — a card that
   * records the level and hands the samples on untouched. Measured at 5, 20 and 100 within one
   * track, the peak of the delivered audio did not move, so a lossless stream stays bit-for-bit
   * what Spotify sent. That is the point of the backend and it is not being traded for a number.
   *
   * Nothing echoes back into the room: an idle device's `volume_changed` is dropped on sight (see
   * `onEvent`), and an active one recognises the level it has just agreed to.
   *
   * Still never a track run of ours. Those advertise nothing, so there is no slider anywhere for
   * their number to stand on; the room's own daemon is the device a listener is looking at.
   *
   * Returns whether it was this backend's to answer, so a caller can try elsewhere.
   */
  public setVolume(zoneId: number, level: number): boolean {
    const runner = this.runners.get(zoneId);
    if (!runner || !runner.ws.isLoggedIn) {
      return false;
    }
    const clamped = clampVolume(level);
    if (!runner.ws.isActive) {
      // Held, not sent. Connect applied a level sent to an idle device to the account's session
      // wherever it was playing: a phone playing Spotify at 80 % dropped to the 5 % of a doorbell
      // in a room it had nothing to do with (#445). It goes out once this device takes the account.
      runner.heldVolume = clamped;
      return true;
    }
    runner.heldVolume = null;
    if (clamped === runner.volume) {
      return true;
    }
    // Somebody has settled what the room is at, which is the question the latch was holding open.
    runner.volumeLatch = null;
    runner.volume = clamped;
    return runner.ws.setVolume(clamped);
  }

  /**
   * Whether the app picked a room whose own queue has no run left, and the room is the app's now.
   *
   * The queue only owns the room while a run of its own plays in it. Once that run is gone (the
   * track ended, the engine went to a track of its own, or a paused run let go), the daemon is the
   * only Spotify device the room has. When it becomes the active one, somebody picked this room in
   * the app. Read as the queue's, that pick was ignored for good: the app showed the room playing
   * at 0:05 while nothing took its stream (#457).
   *
   * A paused run gives way too. Loxone, Sonos and the Spotify app only have play and pause, so a
   * paused queue that kept the room left the listener no way to hand it to the app (#457).
   */
  private pickedAfterQueue(zoneId: number, runner: ZoneRunner, event: SoloistStateEvent): boolean {
    if (event.type !== 'device_changed' || !runner.ws.isActive) return false;
    if (this.queueStarts.has(zoneId)) return false;
    if (runner.track) {
      if (!runner.track.isPaused) return false;
      this.log.info('the spotify app picked this room over its paused queue', { zoneId });
      this.finishTrack(zoneId);
    } else {
      this.log.info('the spotify app picked this room after its own queue let go', { zoneId });
    }
    runner.owner = 'idle';
    // The stream of the run that ended belongs to the queue's session, and the takeover opens its own.
    runner.stream = null;
    runner.paused = false;
    return true;
  }

  /** Send the level held while the device was idle, now that it plays (#445). */
  private releaseHeldVolume(zoneId: number, runner: ZoneRunner): void {
    if (runner.heldVolume == null || !runner.ws.isActive) {
      return;
    }
    const level = runner.heldVolume;
    this.setVolume(zoneId, level);
  }

  /**
   * Tell a room's daemon what the room is at, once it can be told.
   *
   * Read from the zone rather than remembered here: a daemon signs in on its own schedule — at
   * boot, or after its process was replaced — and the level by then is whatever the room has
   * settled on since, which is the zone's business and nobody else's.
   */
  private seedVolume(zoneId: number): void {
    const level = this.controller?.currentZoneVolume(zoneId);
    if (typeof level !== 'number') {
      return;
    }
    this.setVolume(zoneId, level);
  }

  /**
   * Follow playback that started in the Spotify app.
   *
   * The zone is a Connect device whenever its Soloist is up, so this can happen at any moment and
   * without warning. All it takes is reading the pipe that is already there and telling the zone
   * what is on it — the audio path is the same one the queue uses.
   */
  private async adoptConnectPlayback(zoneId: number, event: SoloistStateEvent): Promise<void> {
    const runner = this.runners.get(zoneId);
    if (!runner) {
      return;
    }
    // One takeover, one stream. Dropping the events that arrive while the first one is still
    // waiting for a format costs nothing: the adoption they would have started publishes the
    // track and the queue itself, and anything that moved since arrives again straight after.
    if (runner.adopting) {
      return;
    }
    runner.adopting = true;
    try {
      await this.followConnectPlayback(zoneId, runner, event);
    } finally {
      runner.adopting = false;
    }
  }

  private async followConnectPlayback(
    zoneId: number,
    runner: ZoneRunner,
    event: SoloistStateEvent,
  ): Promise<void> {
    const track = readTrack(event.item);
    runner.owner = 'connect';
    runner.paused = false;
    runner.currentUri = track.uri ?? null;
    runner.currentTrack = queueTrackOf(track);
    // A takeover is announced as playback, not as a queue, so the list has to be asked for once.
    // After this it arrives by itself whenever the listener changes anything.
    runner.ws.requestQueue();

    if (!runner.stream) {
      // A takeover is an activation as much as one of ours is, and it arrives with the level the
      // app remembered for this device. The zone applies its own on starting, so the same latch
      // keeps Connect's out of the way here.
      runner.volumeLatch = { until: Date.now() + ACTIVATION_VOLUME_LATCH_MS, value: null };
      // The first track of a session has to wait for the player to say what it plays in; after
      // that the answer is already there. Soloist opens its stream only once it plays, which can
      // be well after the app picked the room: a room picked while paused waits for somebody to
      // press play. Five seconds of waiting gave up on those, and the stream that opened after it
      // was never read (#457). So the wait lasts as long as the room is still the app's.
      await this.audio.waitForSpec(zoneId, TAKEOVER_STREAM_WAIT_MS);
      if (this.runners.get(zoneId) !== runner || runner.owner !== 'connect' || !runner.ws.isActive || runner.stream) {
        return;
      }
      const opened = this.openAudio(zoneId);
      if (!opened) {
        return;
      }
      runner.stream = opened.stream;
      this.markPlayed();
      // The app plays its next tracks in this same stream, so it does not end with the first one. A
      // Sonos was given it at the first track's length and went quiet at the first change (#523).
      const source: PlaybackSource =
        opened.source.kind === 'pipe' ? { ...opened.source, spansTracks: true } : opened.source;
      // The app may have moved on while the stream was awaited; the track events that came in the
      // meantime kept `currentTrack` up to date.
      const current = runner.currentTrack ?? track;
      this.log.info('the spotify app took this zone over', { zoneId, uri: current.uri });
      this.controller?.startPlayback(zoneId, 'spotify-connect', source, this.metadataFor(current));
      this.seedTakeoverPosition(zoneId, runner, current);
      // Taken over without knowing the track: the app picked the room with a `device_changed`
      // that named none. Soloist does not always say it again once the device is active, and a
      // room waiting for that showed its own name with no artist, cover or length until the next
      // track, minutes later (#487). The answer is a `playing` state for a track this room does
      // not know, which takes the path any track the app moves to takes: the labels, the length
      // and the queue.
      //
      // Asked only now that the room is the app's. Before that, the answer could be a `paused`
      // that pauses whatever the zone is still playing.
      if (!current.uri) {
        runner.ws.requestState();
      }
      // Reported with the takeover, before the zone was the app's; only now can it be told.
      if (event.options) {
        this.onModesReported(zoneId, runner, event.options);
      }
      this.publishModes(zoneId, runner, true);
      return;
    }
    this.publishTrack(zoneId, track);
  }

  private notePosition(runner: ZoneRunner, event: SoloistStateEvent, uri: string | undefined): void {
    const playing = event.status ? event.status === 'playing' : (runner.lastPosition?.playing ?? false);
    const ms = event.position?.position_ms;
    if (typeof ms !== 'number') {
      if (runner.lastPosition && event.status) {
        runner.lastPosition = { ...this.positionNow(runner.lastPosition), playing };
      }
      return;
    }
    runner.lastPosition = { uri: uri ?? runner.currentUri, ms, at: Date.now(), playing };
  }

  /** A position report carried forward to now, counting the time it kept playing since. */
  private positionNow(report: NonNullable<ZoneRunner['lastPosition']>): NonNullable<ZoneRunner['lastPosition']> {
    const now = Date.now();
    return { ...report, ms: report.ms + (report.playing ? now - report.at : 0), at: now };
  }

  /**
   * Start the zone's clock where the track already is.
   *
   * A track moved over from another device keeps playing where it was, but the zone starts its
   * clock at zero when playback starts, and the position Soloist reported with the takeover came
   * before that. The room's progress bar stayed behind by however far the track had got, for the
   * rest of it (#497).
   */
  private seedTakeoverPosition(
    zoneId: number,
    runner: ZoneRunner,
    track: { uri?: string | null; durationSec?: number },
  ): void {
    const report = runner.lastPosition;
    if (!report || (track.uri && report.uri && report.uri !== track.uri)) {
      return;
    }
    const elapsed = Math.round(this.positionNow(report).ms / 1000);
    if (elapsed > 0) {
      this.controller?.updateTiming(zoneId, elapsed, track.durationSec ?? this.durations.get(zoneId) ?? 0);
    }
  }

  /** Hand the app's queue over to the zone, so a room shows the album someone put on. */
  private publishQueue(zoneId: number, runner: ZoneRunner, event: SoloistStateEvent): void {
    const current = runner.currentTrack;
    if (!current) {
      return;
    }
    const { tracks, currentIndex } = buildMirroredQueue(current, event.previous, event.upcoming);
    this.log.debug('mirroring the spotify app queue', {
      zoneId,
      items: tracks.length,
      currentIndex,
    });
    this.controller?.updateQueue(zoneId, tracks, currentIndex);
  }

  /**
   * Shuffle and repeat, as the Spotify app has them.
   *
   * Only for a room the app is driving. A room playing this server's own queue has shuffle and
   * repeat of its own, and the `--single-track` run under it accepts both and changes nothing.
   */
  private onModesReported(
    zoneId: number,
    runner: ZoneRunner,
    options: { shuffle?: boolean; repeat?: SoloistRepeat },
  ): void {
    const next = {
      shuffle: options.shuffle ?? runner.modes?.shuffle ?? false,
      repeat: options.repeat ?? runner.modes?.repeat ?? 'off',
    };
    const changed =
      !runner.modes || runner.modes.shuffle !== next.shuffle || runner.modes.repeat !== next.repeat;
    runner.modes = next;
    if (changed) {
      runner.modesPublished = false;
    }
    this.publishModes(zoneId, runner);
  }

  private publishModes(zoneId: number, runner: ZoneRunner, force = false): void {
    if (!runner.modes || runner.owner !== 'connect' || (runner.modesPublished && !force)) {
      return;
    }
    runner.modesPublished = true;
    const { shuffle, repeat } = runner.modes;
    this.controller?.updateModes?.(zoneId, {
      shuffle,
      repeat: repeat === 'context' ? 'all' : repeat === 'track' ? 'one' : 'off',
    });
  }

  /**
   * Shuffle the Spotify app's queue, for a zone the app is driving.
   *
   * The queue on screen is a mirror, so shuffling it here would reorder a copy and change nothing
   * that plays. Spotify shuffles its own, and the new order comes back as a `queue_changed`.
   * False when the app is not driving this room.
   */
  public setShuffle(zoneId: number, enabled: boolean): boolean {
    const runner = this.runners.get(zoneId);
    if (!runner || runner.owner !== 'connect' || !runner.ws.isActive) {
      return false;
    }
    this.log.info('passing shuffle to the spotify app', { zoneId, enabled });
    return runner.ws.setShuffle(enabled);
  }

  /** Repeat for a zone the app is driving; the same reasoning as {@link setShuffle}. */
  public setRepeat(zoneId: number, mode: 'off' | 'all' | 'one'): boolean {
    const runner = this.runners.get(zoneId);
    if (!runner || runner.owner !== 'connect' || !runner.ws.isActive) {
      return false;
    }
    this.log.info('passing repeat to the spotify app', { zoneId, mode });
    return runner.ws.setRepeat(mode === 'all' ? 'context' : mode === 'one' ? 'track' : 'off');
  }

  private publishTrack(zoneId: number, track: ReturnType<typeof readTrack>): void {
    const metadata = this.metadataFor(track);
    this.controller?.updateMetadata(zoneId, metadata);
    if (typeof track.durationSec === 'number') {
      this.durations.set(zoneId, track.durationSec);
      this.controller?.updateTiming(zoneId, 0, track.durationSec);
    }
  }

  private metadataFor(track: ReturnType<typeof readTrack>): PlaybackMetadata {
    return {
      title: track.title ?? '',
      artist: track.artist ?? '',
      album: track.album ?? '',
      coverurl: track.coverUrl,
      duration: track.durationSec,
      audiopath: track.uri,
    };
  }

  /**
   * End the room's view of what is playing, whichever of the two was playing it.
   *
   * A track run is put down here rather than left to finish: it holds the account, and an account
   * held by a room that has stopped listening is an account the next room cannot have.
   */
  private finishTrack(zoneId: number): void {
    this.playedOut.delete(zoneId);
    this.finishes.set(zoneId, (this.finishes.get(zoneId) ?? 0) + 1);
    const runner = this.runners.get(zoneId);
    // A room playing without a Connect daemon of its own still has a run to put down, so this is
    // read before the runner is: there is nothing to look the run up on otherwise.
    const track = runner?.track ?? this.orphanRuns.get(zoneId) ?? null;
    if (runner) {
      runner.track = null;
    }
    this.orphanRuns.delete(zoneId);
    if (track) {
      // Kept so the next track can wait for the store rather than being refused it — under the
      // account, since that is whose directory is being let go of.
      this.draining.set(track.accountId, track.stop());
      this.letGo.set(track.accountId, Date.now());
    }
    // The stream goes with the track, and so does what it was handed over in.
    this.streamSpecs.delete(zoneId);
    if (!runner) {
      this.audio.discardPending(zoneId);
      return;
    }
    const stream = runner.stream;
    runner.stream = null;
    stream?.destroy();
    // What the app was playing described the stream that just went, so it goes with it. Left
    // behind, it makes the room claim a track it is not playing: the app resuming that same track
    // reads as "already current", and the room stays silent under a perfectly correct display.
    runner.currentUri = null;
    runner.currentTrack = null;
    runner.paused = false;
    // Whatever arrives from here on belongs to the track that is over.
    this.audio.discardPending(zoneId);
  }

  /**
   * Start a track and hand back the FIFO the engine should read.
   *
   * Not `realTime`: the sink is clocked, so the pacing is already upstream, and adding ffmpeg's
   * `-re` puts a second timer on the same stream — which stutters against a pipe buffer far too
   * small to absorb the disagreement.
   */
  public async getPlaybackSource(
    zoneId: number,
    uri: string,
    seekPositionMs = 0,
    accountId?: string,
  ): Promise<PlaybackSource | null> {
    const account = accountId ?? (await this.defaultAccount());
    const device = await this.playingElsewhere(zoneId, account);
    if (device !== null) {
      throw new SpotifyPlayingElsewhereError(device);
    }
    const followsRefusal = this.refusedAtOnce.has(account);
    let played = await this.playTrack(zoneId, uri, seekPositionMs, account, followsRefusal);
    if (played === 'refused_at_once' && followsRefusal) {
      // Once more is enough: what was measured is one run failing after a refusal, not two.
      this.log.info('spotify refused this track right after another refusal; trying it again', { zoneId, uri });
      played = await this.playTrack(zoneId, uri, seekPositionMs, account, false);
    }
    if (played === 'refused_at_once') {
      this.refusedAtOnce.add(account);
      return null;
    }
    if (played) {
      this.refusedAtOnce.delete(account);
    }
    return played;
  }

  /**
   * Play the next track on in the stream the room is hearing, the moment the current one is over.
   *
   * Between two tracks the room used to wait for its own clock to reach the end of the first — the
   * length plus however far the output runs behind — before the second was even asked for, and then
   * every output was given a new stream. Measured on AirPlay: three seconds of nothing, of which the
   * engine needed a third; on a NAS that is slow to sign in, thirteen. The account is free as soon as
   * the run has exited, though, and the room is still hearing the end of the track at that point.
   * Starting the next run there, into the same card and the same stream, leaves the room with only
   * the start-up of one run to wait for, while it is still playing out what it holds.
   *
   * Settles with how long the stream went without audio, from the end of one track to the first of
   * the next, which is what the room hears as a gap: the caller moves the zone over that much later.
   * Null when the next track will not play on: the current one did not play out, the room was
   * stopped or moved on, the account is wanted elsewhere, or the next run plays in another format.
   * The next track then starts the ordinary way when the clock gets there.
   */
  public async lineUpNext(
    zoneId: number,
    uri: string,
    accountId?: string,
  ): Promise<{ gapMs: number } | null> {
    const current = this.trackRunFor(zoneId);
    const expected = this.streamSpecs.get(zoneId);
    if (!current?.alive || !expected || !this.ownsQueue(zoneId)) {
      return null;
    }
    const ticket = (this.lineUps.get(zoneId) ?? 0) + 1;
    this.lineUps.set(zoneId, ticket);
    const finishes = this.finishes.get(zoneId);
    const asked = this.startsAsked.get(zoneId);
    // Anything else deciding what the room plays since this was asked makes it moot: a stop, a
    // skip, another track, a pick in the app, or the line-up itself being dropped.
    const wanted = (): boolean =>
      this.lineUps.get(zoneId) === ticket &&
      this.finishes.get(zoneId) === finishes &&
      this.startsAsked.get(zoneId) === asked &&
      this.ownsQueue(zoneId);

    const end = await current.ending;
    if (end.reason !== 'ended' || !wanted() || this.trackRunFor(zoneId)) {
      return null;
    }
    const endedAt = Date.now();
    const account = accountId || (await this.defaultAccount());
    if (!(await this.readiness(account)).ready || !(await this.audio.ensure(zoneId))) {
      return null;
    }
    this.queueStarts.set(zoneId, (this.queueStarts.get(zoneId) ?? 0) + 1);
    try {
      return await this.playOn(zoneId, uri, account, expected, endedAt, wanted, current);
    } finally {
      const left = (this.queueStarts.get(zoneId) ?? 1) - 1;
      if (left > 0) this.queueStarts.set(zoneId, left);
      else this.queueStarts.delete(zoneId);
    }
  }

  /** Forget a line-up that is no longer wanted; one already playing on is the room's track now. */
  public dropLineUp(zoneId: number): void {
    if (this.lineUps.has(zoneId)) {
      this.lineUps.set(zoneId, (this.lineUps.get(zoneId) ?? 0) + 1);
    }
  }

  /** Whether the room is playing this server's queue, the only thing a line-up continues. */
  private ownsQueue(zoneId: number): boolean {
    const runner = this.runners.get(zoneId);
    return runner ? runner.owner === 'queue' : this.orphanRuns.has(zoneId) || this.streamSpecs.has(zoneId);
  }

  /** The start of a line-up, once the track before it has played out. */
  private async playOn(
    zoneId: number,
    uri: string,
    account: string,
    expected: SampleSpec,
    endedAt: number,
    wanted: () => boolean,
    previous: SoloistTrackRun,
  ): Promise<{ gapMs: number } | null> {
    const endTurn = await this.takeStartTurn(account);
    let held: Readable | null = null;
    let run: SoloistTrackRun | null = null;
    let mine: SoloistTrackRun | null = null;
    try {
      // A track of this account playing in another room is a listener there, and following on here
      // would take it from them: the ordinary start makes that call, not a line-up.
      const elsewhere =
        this.outside.holds(account) ||
        [...this.trackRuns()].some(([zone, r]) => zone !== zoneId && r.accountId === account);
      if (elsewhere || !wanted()) {
        return null;
      }
      // The run said it ended in the moment before it exits, and the store is one lock.
      await previous.exited();
      if (!wanted()) {
        return null;
      }
      held = this.audio.holdStream(zoneId);
      if (!held) {
        return null;
      }
      this.audio.forgetSpec(zoneId);
      const start = async (): Promise<Awaited<ReturnType<typeof SoloistTrackRun.start>>> =>
        SoloistTrackRun.start({
          zoneId,
          uri,
          accountId: account,
          apiKey: this.settings.apiKey?.trim() ?? '',
          deviceName: this.zoneName(zoneId),
          lossless: this.settings.lossless !== false,
          normalize: this.settings.normalize !== false,
          seekPositionMs: 0,
          env: await this.audio.childEnv(zoneId),
          // Only once it is the room's run: a line-up put down before then is nobody's business,
          // and read by its URI it could be taken for an ordinary start of the same track.
          onEnd: (end) => {
            if (mine && this.trackRunFor(zoneId) === mine) {
              this.onTrackEnded(zoneId, uri, end);
            }
          },
        });
      let started = await start();
      if (!started.ok && started.failure === 'store_busy') {
        await new Promise((resolve) => setTimeout(resolve, STORE_WAIT_MS));
        started = await start();
      }
      endTurn();
      if (!started.ok) {
        this.log.info('the next spotify track did not start ahead; it starts when the room gets there', {
          zoneId,
          uri,
          reason: started.failure,
        });
        if (started.failure === 'expired') {
          void this.updateBuild('expired');
        }
        return null;
      }
      run = started.run;
      if (!wanted()) {
        return null;
      }
      const runner = this.runners.get(zoneId);
      if (runner) {
        runner.track = run;
      } else {
        this.orphanRuns.set(zoneId, run);
      }
      mine = run;
      await Promise.race([this.audio.waitForSpec(zoneId, STREAM_WAIT_MS), run.gone]);
      if (this.trackRunFor(zoneId) !== run || !wanted()) {
        return null;
      }
      const spec = this.audio.specFor(zoneId);
      if (!spec || !sameSpec(spec, expected)) {
        // Joined on anyway, the engine would read the new format as the old one: noise.
        this.log.info('the next spotify track plays in another format; it starts on its own', {
          zoneId,
          uri,
          spec,
          expected,
        });
        return null;
      }
      if (!this.audio.carryOn(zoneId, held)) {
        return null;
      }
      const gapMs = Date.now() - endedAt;
      this.log.info('the next spotify track plays on in the same stream', { zoneId, uri, gapMs });
      held = null;
      run = null;
      this.markPlayed();
      return { gapMs };
    } finally {
      endTurn();
      if (run) {
        // Started, and then not wanted after all. Nothing of it went into the stream the room is
        // hearing, which was held all along; the store has to come free for whatever is next.
        if (this.trackRunFor(zoneId) === run) {
          const runner = this.runners.get(zoneId);
          if (runner) runner.track = null;
          this.orphanRuns.delete(zoneId);
        }
        this.audio.discardPending(zoneId);
        this.draining.set(account, run.stop());
      }
      if (held && !run) {
        // Nothing started: the stream goes back to the card as it was.
        this.audio.carryOn(zoneId, held);
      }
    }
  }

  /**
   * One go at a track, telling a run that failed at once, before a sound, apart from other failures.
   * `willRetry` marks a go that is tried again if it fails that way: its failure stops nothing, since
   * the same track is about to start again.
   */
  private async playTrack(
    zoneId: number,
    uri: string,
    seekPositionMs: number,
    account: string,
    willRetry: boolean,
  ): Promise<PlaybackSource | null | 'refused_at_once'> {
    const ready = await this.readiness(account);
    if (!ready.ready) {
      this.log.warn('soloist cannot play this track yet', { zoneId, reason: ready.reason, account });
      return null;
    }
    if (!(await this.audio.ensure(zoneId))) {
      return null;
    }

    this.queueStarts.set(zoneId, (this.queueStarts.get(zoneId) ?? 0) + 1);
    const asked = (this.startsAsked.get(zoneId) ?? 0) + 1;
    this.startsAsked.set(zoneId, asked);
    try {
      const endTurn = await this.takeStartTurn(account);
      if (this.startsAsked.get(zoneId) !== asked) {
        // A later start for this room is waiting behind this one and would put it down the moment
        // it played. With a slow engine each start waited out the one before it, only to be
        // replaced: eight in a row held a playlist for 105 s (#457).
        endTurn();
        this.log.debug('spotify track start skipped; a later one for this room is waiting', { zoneId, uri });
        return null;
      }
      try {
        return await this.startTrack(zoneId, uri, seekPositionMs, account, willRetry, endTurn);
      } finally {
        endTurn();
      }
    } finally {
      const left = (this.queueStarts.get(zoneId) ?? 1) - 1;
      if (left > 0) this.queueStarts.set(zoneId, left);
      else this.queueStarts.delete(zoneId);
    }
  }

  /** Wait for the start in progress on `account`; the function returned ends this one's turn. */
  private async takeStartTurn(account: string): Promise<() => void> {
    const previous = this.startTurns.get(account) ?? Promise.resolve();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turn = previous.then(() => released);
    this.startTurns.set(account, turn);
    await previous;
    return () => {
      release();
      if (this.startTurns.get(account) === turn) this.startTurns.delete(account);
    };
  }

  /**
   * Start the run, in this start's turn on the account. The turn ends once the engine plays the
   * track or has failed to, so a start asked for while this one waits for its stream replaces it.
   */
  private async startTrack(
    zoneId: number,
    uri: string,
    seekPositionMs: number,
    account: string,
    willRetry: boolean,
    endTurn: () => void,
  ): Promise<PlaybackSource | null | 'refused_at_once'> {
    // Whatever was sounding is over, and this server is deciding again — even if the app had taken
    // the zone over a moment ago. The Connect daemon is left running: it is what keeps the room
    // pickable in the app, and from here on nothing it says is about this room's music.
    const runner = this.runners.get(zoneId);
    this.finishTrack(zoneId);
    const finishes = this.finishes.get(zoneId);
    // The store this run needs is the account's, and its lock outlives the kill by a moment —
    // whether the room letting go is this one or another. Waiting here is what makes a skip work,
    // and what makes an account follow a listener from one room to the next.
    await this.releaseAccount(account, zoneId);
    if (runner) {
      runner.owner = 'queue';
      runner.currentTrack = null;
      runner.currentUri = null;
      if (runner.ws.isActive) {
        // Only when it holds the account: a room the app was playing into has to let go, or two
        // players end up talking to one sound card and the first one to have connected is dropped
        // mid-track without ever being told.
        runner.ws.pause();
        runner.ws.deactivate();
      }
    }
    // The player behind this card is replaced on every track, so what the last one played in says
    // nothing about the next: without forgetting it, the format is answered before its player has
    // even connected.
    this.audio.forgetSpec(zoneId);

    // When the run started and when its engine said it was playing, and whether it failed before
    // its stream was taken: what makes a failure a refusal (see `refusedAtOnce`).
    let startedAt = 0;
    let playingAt = 0;
    let handedOver = false;
    let refused = false;
    const start = async (): Promise<Awaited<ReturnType<typeof SoloistTrackRun.start>>> => {
      startedAt = Date.now();
      return SoloistTrackRun.start({
        zoneId,
        uri,
        accountId: account,
        apiKey: this.settings.apiKey?.trim() ?? '',
        deviceName: this.zoneName(zoneId),
        lossless: this.settings.lossless !== false,
        // Nobody else is normalizing this audio, and the engine is the only thing in the path that
        // knows what Spotify measured for the track — so on by default here too. Read per track,
        // which is why the queue path needs no restart to follow the setting.
        normalize: this.settings.normalize !== false,
        seekPositionMs,
        env: await this.audio.childEnv(zoneId),
        onEnd: (end) => {
          // Not set yet when the engine went in the same moment as it said it was playing.
          const sincePlaying = playingAt ? Date.now() - playingAt : 0;
          const refusal = end.reason === 'failed' && !handedOver && sincePlaying < REFUSED_AT_ONCE_MS;
          refused ||= refusal;
          this.onTrackEnded(zoneId, uri, end, refusal && willRetry);
        },
      });
    };
    let started = await start();
    if (!started.ok && started.failure === 'store_busy') {
      // Every run this server knows of has been put down and waited for by now, so a store still
      // held is one taking longer to let go than its budget allowed — or a stray process from a
      // previous life of this server. One more try, and then the room is told rather than left
      // retrying a directory that may never come free.
      await new Promise((resolve) => setTimeout(resolve, STORE_WAIT_MS));
      started = await start();
    }
    endTurn();
    if (!started.ok) {
      this.log.warn('soloist would not play this track', {
        zoneId,
        uri,
        account,
        reason: started.failure,
      });
      this.lastFailure = started.failure;
      if (started.failure === 'expired') {
        // A build past its ninety days exits the moment it starts, and the daily check may be
        // hours away. Fetching now is what makes the next track work instead of every track until
        // tomorrow — and there is no point retrying this one: the room has already waited.
        void this.updateBuild('expired');
      }
      return started.failure === 'no_start' && Date.now() - startedAt < REFUSED_AT_ONCE_MS
        ? 'refused_at_once'
        : null;
    }
    this.lastFailure = null;
    if (this.finishes.get(zoneId) !== finishes) {
      // The room was stopped, or went to another source, while this run was starting. Nothing put
      // it down because it was not the room's yet, so it would play into a card nobody reads and,
      // once it failed minutes later, stop whatever the room had gone on to play (#479).
      this.log.info('spotify track start dropped; the room stopped while it was starting', { zoneId, uri });
      this.draining.set(account, started.run.stop());
      return null;
    }
    playingAt = Date.now();
    if (runner) {
      runner.track = started.run;
    } else {
      // A room with no Connect daemon still plays: the daemon is what makes it appear in the app,
      // not what makes it sound. Kept here so stopping and pausing still find the run.
      this.orphanRuns.set(zoneId, started.run);
    }

    // The player opens its stream a moment after it starts sounding, and every track brings a new
    // one, so this waits on every track rather than only the first of a session.
    await Promise.race([
      this.audio.waitForSpec(zoneId, STREAM_WAIT_MS),
      started.run.gone,
    ]);
    if (this.trackRunFor(zoneId) !== started.run) {
      // Another track was asked for while this one was still loading. Its stream is not ours to
      // take, and this run has already been put down by whoever replaced it. Or the run failed
      // before a sound.
      return refused ? 'refused_at_once' : null;
    }
    const opened = this.openAudio(zoneId);
    if (!opened) {
      started.run.stop();
      return null;
    }
    handedOver = true;
    if (runner) {
      runner.stream = opened.stream;
    }
    this.markPlayed();
    return opened.source;
  }

  /**
   * What became of a track this server put on.
   *
   * `ended` is left alone on purpose. The room is still hearing the last of the track out of the
   * output's buffer, and it finishes it on its own clock the way it finishes every track — the
   * next track's `getPlaybackSource` is what closes the stream, once the room has had what was in
   * it. The other endings are not endings at all: the room would sit in silence for the rest of a
   * track that has stopped arriving, so it is told.
   */
  private onTrackEnded(zoneId: number, uri: string, end: TrackRunEnd, willRetry = false): void {
    const runner = this.runners.get(zoneId);
    const current = runner?.track ?? this.orphanRuns.get(zoneId) ?? null;
    if (current && current.uri !== uri) {
      // A later track already replaced this one; its ending says nothing about what is playing.
      return;
    }
    if (runner) {
      runner.track = null;
    }
    this.orphanRuns.delete(zoneId);
    if (current) {
      // Taken is the one ending after which the account is somebody else's, so the next start here
      // is a new one and asks where it is playing.
      if (end.reason === 'taken') this.letGo.delete(current.accountId);
      else this.letGo.set(current.accountId, Date.now());
    }
    if (end.reason === 'ended' && current) {
      this.playedOut.set(zoneId, { account: current.accountId, at: Date.now() });
    }
    if (end.reason === 'ended' || end.reason === 'stopped') {
      this.log.debug('the soloist run for this track is done', { zoneId, uri, reason: end.reason });
      return;
    }
    if (end.reason === 'released') {
      // The room stays paused on this track; with no run to take the resume, play starts it again
      // where it was paused (#479).
      return;
    }
    if (end.reason === 'taken') {
      // Somebody picked this room, or another one, in their Spotify app. Either way the account is
      // theirs now — and if it was this room they picked, its daemon is the one holding it, so the
      // room goes back to being adoptable rather than staying pinned to a queue it cannot play.
      if (runner) {
        runner.owner = 'idle';
      }
      this.controller?.transport(zoneId, 'stop');
      return;
    }
    if (willRetry) {
      // Nothing has sounded and the same track is about to start again: stopping the zone here
      // would stop it under that start (#468).
      this.log.debug('spotify refused this track before a sound; it is tried again', {
        zoneId,
        uri,
        detail: end.detail,
      });
      return;
    }
    this.log.warn('spotify playback stopped for this room', { zoneId, uri, detail: end.detail });
    this.controller?.transport(zoneId, 'stop');
  }

  /**
   * Free an account's store, wherever it is being held, and wait until it is actually free.
   *
   * A store belongs to an account and not to a room: one directory, one lock, one run at a time.
   * So a room asking for an account another room is holding is a move, not a second stream — the
   * same thing the Spotify app does when you pick another speaker — and the only way to honour it
   * is to put the other room's run down first. A paused room in particular holds its run for as
   * long as it stays paused, which is how starting the same account elsewhere used to sit there
   * being refused the directory until something else happened to end it.
   *
   * The waiting is the point: the lock outlives the kill, so letting go and having let go are not
   * the same moment.
   */
  private async releaseAccount(accountId: string, forZoneId: number): Promise<void> {
    for (const [zoneId, run] of this.trackRuns()) {
      if (zoneId === forZoneId || run.accountId !== accountId) {
        continue;
      }
      this.log.info('an account is moving to another room', {
        account: accountId,
        from: zoneId,
        to: forZoneId,
      });
      this.finishTrack(zoneId);
      // The room that lost the account is left showing a track nothing is sending it any more, so
      // it is told. Nobody else is going to: this is not a stop it asked for.
      this.controller?.transport(zoneId, 'stop');
    }
    // A listener outside the rooms gives way to one.
    this.outside.release(accountId);
    await this.drained(accountId);
  }

  /** Until the last run of this account that was put down has let go of its store. */
  private async drained(accountId: string): Promise<void> {
    const draining = this.draining.get(accountId);
    if (draining) {
      this.draining.delete(accountId);
      await draining;
    }
  }

  /**
   * One track for a listener that is not a room, such as an app or a DLNA renderer.
   *
   * Refused while a room plays on the account: an app fetches tracks on its own, and that must not
   * stop the music in the house. The other way round a room does take the account.
   */
  public async openOutsideTrack(
    uri: string,
    accountId: string | undefined,
    signal: AbortSignal,
    startAtSec = 0,
  ): Promise<OutsideTrack> {
    return this.outside.open(uri, accountId ?? (await this.defaultAccount()), signal, startAtSec);
  }

  /** The room playing on this account, whoever started it there; null when none is. */
  private async roomPlaying(account: string): Promise<string | null> {
    for (const [zoneId, run] of this.trackRuns()) {
      if (run.accountId === account) return this.zoneName(zoneId);
    }
    for (const [zoneId, last] of this.playedOut) {
      if (last.account === account && Date.now() - last.at < LET_GO_RECENTLY_MS) {
        return this.zoneName(zoneId);
      }
    }
    const fromApp = [...this.runners].filter(([, runner]) => runner.owner === 'connect' && !runner.paused);
    const [first] = fromApp;
    if (!first) {
      return null;
    }
    // A room driven from the Spotify app does not say whose account it is on, so Spotify is asked
    // where this one plays. Without an answer the room is taken to be on it.
    const playback = await this.lookUpPlayback(account);
    if (!playback) {
      return this.zoneName(first[0]);
    }
    if (!playback.isPlaying) {
      return null;
    }
    const name = playback.deviceName.trim().toLowerCase();
    for (const [zoneId] of fromApp) {
      if (
        this.zoneName(zoneId).toLowerCase() === name ||
        (await this.deviceIdIn(zoneStore(zoneId).data)) === playback.deviceId
      ) {
        return this.zoneName(zoneId);
      }
    }
    return null;
  }

  /** Every track run this server is holding, whichever of the two places it is kept in. */
  private *trackRuns(): Iterable<[number, SoloistTrackRun]> {
    for (const [zoneId, runner] of this.runners) {
      if (runner.track) {
        yield [zoneId, runner.track];
      }
    }
    yield* this.orphanRuns;
  }

  /** The run carrying this room's queue, wherever it is being kept. */
  private trackRunFor(zoneId: number): SoloistTrackRun | null {
    return this.runners.get(zoneId)?.track ?? this.orphanRuns.get(zoneId) ?? null;
  }

  /**
   * Which account plays when nothing said.
   *
   * A queue item normally carries the account it was browsed from, and that is the one that plays.
   * Absent one — a bare `spotify:track:…` from somewhere older — the first account that has been
   * paired stands in, which is the only answer that is right on a server with one account and
   * defensible on a server with several.
   */
  private async defaultAccount(): Promise<string> {
    for (const account of this.configPort.getConfig()?.content?.spotify?.accounts ?? []) {
      const id = account.id?.trim();
      if (id && (await hasStoredSession(accountStore(id)))) {
        return id;
      }
    }
    return '';
  }

  /**
   * The zone's audio, however playback came about.
   *
   * Whatever Soloist asked to play in, we take: it decodes to float and says so when it opens the
   * stream, and passing that on untouched is one conversion fewer than pinning a format and having
   * something meet it. Not `realTime` — reading this stream is what releases the next grant, so the
   * pacing is already ours and a second timer would only fight it.
   */
  private openAudio(zoneId: number): { stream: Readable; source: PlaybackSource } | null {
    const stream = this.audio.takeStream(zoneId);
    const spec = this.audio.specFor(zoneId);
    if (!stream || !spec) {
      if (this.audio.heardFrom(zoneId)) {
        this.log.warn('no audio stream for this zone yet', { zoneId });
      } else {
        // Nothing connected at all. Soloist opens the card only once a track is actually sounding,
        // so this is an engine that never got the track going in time — or one playing into its
        // other driver, which discards everything and still reports the track as playing. It
        // picks that one whenever libpulse cannot be loaded.
        this.log.warn('soloist did not start sounding this track in time', { zoneId });
      }
      return null;
    }
    this.streamSpecs.set(zoneId, spec);
    return {
      stream,
      source: {
        kind: 'pipe',
        path: `soloist-${zoneId}`,
        format: spec.format as 's16le' | 's24le' | 's32le' | 'f32le',
        sampleRate: spec.rate,
        channels: spec.channels,
        realTime: false,
        stream,
      },
    };
  }

  public async stopZone(zoneId: number, reason = 'stop'): Promise<void> {
    const runner = this.runners.get(zoneId);
    if (!runner) {
      // A room can be playing without a Connect daemon of its own, and its run still has to go:
      // it holds the account, and an account held for a room that stopped listening is one the
      // next room cannot have.
      this.finishTrack(zoneId);
      return;
    }
    this.log.debug('stopping soloist playback for zone', { zoneId, reason });
    if (runner.owner === 'connect') {
      runner.ws.pause();
    }
    // Hand the account's playback back rather than keeping it pinned to a room that stopped
    // listening; the process stays up so the zone remains pickable in the Spotify app.
    runner.ws.deactivate();
    // An idle device's volume can be moved in the app without this room hearing about it, so what
    // the two last agreed on stops being true. Forgetting it makes the next session say its level
    // out loud instead of assuming the slider is already right.
    runner.volume = null;
    runner.volumeLatch = null;
    // Back to nobody driving, which is what makes the room adoptable again: while this server was
    // driving it, everything its daemon reported was deliberately ignored.
    runner.owner = 'idle';
    this.finishTrack(zoneId);
  }

  /**
   * Step the Spotify app's own queue, for a zone the app is driving.
   *
   * When the app owns the queue this server cannot walk it: the list belongs to Spotify, and the
   * room is showing a mirror of it. So the zone's own next and previous are passed on to the thing
   * that does own it, which is the only way those buttons can mean anything at all.
   */
  public skip(zoneId: number, direction: 'next' | 'previous'): boolean {
    const runner = this.runners.get(zoneId);
    if (!runner || runner.owner !== 'connect') {
      return false;
    }
    this.log.info('passing a queue step to the spotify app', { zoneId, direction });
    return direction === 'next' ? runner.ws.skipNext() : runner.ws.skipPrevious();
  }

  /**
   * Hold or release the player along with its room.
   *
   * A zone paused in the app used to pause only what this server sends: Soloist played on to the
   * end of the track, and Spotify then moved to the next — so a room resumed a minute later came
   * back somewhere else entirely, if it came back at all.
   *
   * Returns false when this backend is not the one holding that room, so the caller can look
   * elsewhere.
   */
  public setPaused(zoneId: number, paused: boolean): boolean {
    const run = this.trackRunFor(zoneId);
    if (!run) {
      return this.holdConnectPlayer(zoneId, paused);
    }
    this.log.debug('holding the player with its zone', { zoneId, paused });
    // Nothing to mark as ours any more: a `--single-track` run is in no Spotify app, so a pause it
    // reports can only be the one just asked for.
    if (paused) {
      run.pause();
    } else {
      run.resume();
    }
    return true;
  }

  /**
   * Hold or release Soloist for a room the Spotify app is driving.
   *
   * The same reason as a run of our own: paused only at this end, Soloist played on into the room's
   * card, reached the end of the track and Spotify moved on to the next one. Marked before it is
   * sent, so the `paused` or `playing` that comes back is recognised as this one and not passed back
   * to the zone as the app asking for something.
   */
  private holdConnectPlayer(zoneId: number, paused: boolean): boolean {
    const runner = this.runners.get(zoneId);
    if (!runner || runner.owner !== 'connect' || !runner.ws.isActive) {
      return false;
    }
    if (runner.paused === paused) {
      // The zone following the app, which already did this.
      return true;
    }
    this.log.debug('holding the spotify app with its zone', { zoneId, paused });
    runner.paused = paused;
    return paused ? runner.ws.pause() : runner.ws.resume();
  }

  /** Move within the track that is playing, for a room this server is driving. */
  public seek(zoneId: number, positionMs: number): boolean {
    const run = this.trackRunFor(zoneId);
    if (!run) {
      return false;
    }
    return run.seek(positionMs);
  }

  /** Whether a run of ours still holds the room's track, to be resumed in place. */
  public holdsTrack(zoneId: number): boolean {
    return this.trackRunFor(zoneId)?.alive === true;
  }

  public isPlaying(zoneId: number): boolean {
    return Boolean(this.runners.get(zoneId)?.stream) || this.orphanRuns.has(zoneId);
  }

  /** Keep the reported expiry fresh so the admin screen can warn before a build stops working. */
  private async recordExpiry(daysAtCheck: number): Promise<void> {
    const existing = this.settings.expiry;
    if (existing && existing.daysAtCheck === daysAtCheck && Date.now() - existing.checkedAt < 12 * 3600_000) {
      return;
    }
    try {
      await this.configPort.updateConfig((cfg) => {
        const spotify = cfg.content?.spotify;
        if (!spotify) {
          return;
        }
        spotify.soloist = { ...(spotify.soloist ?? {}), expiry: { daysAtCheck, checkedAt: Date.now() } };
      });
    } catch {
      /* best effort; the figure is a convenience, not state anything depends on */
    }
  }

  public async shutdown(): Promise<void> {
    if (this.buildTimer) {
      clearInterval(this.buildTimer);
      this.buildTimer = null;
    }
    this.outside.releaseAll();
    for (const run of this.orphanRuns.values()) {
      run.stop();
    }
    this.orphanRuns.clear();
    for (const [zoneId, runner] of [...this.runners]) {
      this.finishTrack(zoneId);
      runner.ws.close();
      runner.handle.stop();
    }
    this.runners.clear();
    await this.audio.stop();
  }

  /**
   * Follow a renamed room into the Spotify app.
   *
   * The name is fixed at spawn, so the process has to start again for a rename to show up in
   * anybody's device list. A room that is playing is left alone: a new label is not worth cutting
   * the music for, and the next start picks it up anyway.
   */
  public async renameZone(zoneId: number, name: string): Promise<void> {
    const runner = this.runners.get(zoneId);
    if (!runner || runner.owner !== 'idle' || runner.track) {
      return;
    }
    this.log.info('restarting a room\'s soloist under its new name', { zoneId, name });
    this.stopRunner(zoneId, runner);
    if (!(await this.ensureRunner(zoneId).catch(() => null))) {
      // The room is now missing from the Spotify app, so this is not an aside.
      this.log.warn('a renamed room did not come back in the spotify app', { zoneId, name });
    }
  }

  /**
   * The device the account is playing on, when a room may not take it from there; null to start.
   *
   * Only asked when taking over is switched off, and only for a new start: a run of this server's
   * holding the account, or having let go of it a moment ago, is this server's own listening going
   * on, whichever room it moves to. Spotify not answering in time starts the room, as it would have
   * without the setting: a room that stays silent because a lookup was slow is the worse mistake.
   */
  private async playingElsewhere(zoneId: number | null, account: string): Promise<string | null> {
    const lookup = this.playbackLookup;
    if (this.settings.takeOver !== false || !lookup) {
      return null;
    }
    for (const [, run] of this.trackRuns()) {
      if (run.accountId === account) return null;
    }
    if (this.outside.holds(account)) {
      return null;
    }
    const letGoAt = this.letGo.get(account);
    if (letGoAt !== undefined && Date.now() - letGoAt < LET_GO_RECENTLY_MS) {
      return null;
    }
    const kept = this.elsewhere.get(account);
    if (kept && Date.now() - kept.at < ELSEWHERE_KEPT_MS) {
      return kept.device;
    }
    const playback = await this.lookUpPlayback(account);
    if (!playback?.isPlaying || (await this.isOwnDevice(account, playback))) {
      this.elsewhere.delete(account);
      return null;
    }
    this.log.info('spotify is playing on another device; this room does not take it over', {
      zoneId,
      account,
      device: playback.deviceName,
      deviceId: playback.deviceId,
    });
    this.elsewhere.set(account, { device: playback.deviceName, at: Date.now() });
    return playback.deviceName;
  }

  /** Where Spotify says the account is playing; null when it does not say, or not in time. */
  private async lookUpPlayback(account: string): ReturnType<SpotifyPlaybackLookup> {
    if (!this.playbackLookup) {
      return null;
    }
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      this.playbackLookup(account).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PLAYBACK_LOOKUP_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * Whether the device Spotify names is one of this server's rooms: by the id a store keeps, or by
   * name, since every room plays under its zone's name whether through its daemon or a track run.
   */
  private async isOwnDevice(account: string, device: { deviceId: string; deviceName: string }): Promise<boolean> {
    const zones = this.configPort.getConfig()?.zones ?? [];
    const name = device.deviceName.trim().toLowerCase();
    if (zones.some((zone) => this.zoneName(zone.id).toLowerCase() === name)) {
      return true;
    }
    const stores = [accountStore(account).data, ...zones.map((zone) => zoneStore(zone.id).data)];
    for (const dir of stores) {
      if ((await this.deviceIdIn(dir)) === device.deviceId) return true;
    }
    return false;
  }

  private async deviceIdIn(dir: string): Promise<string | null> {
    if (this.deviceIds.has(dir)) {
      return this.deviceIds.get(dir) ?? null;
    }
    const id = await readFile(path.join(dir, '.device_id'), 'utf8')
      .then((text) => text.trim() || null)
      .catch(() => null);
    // A store not made yet gets its id later, so only an id that was found is kept.
    if (id) this.deviceIds.set(dir, id);
    return id;
  }

  /** Where a room's Connect device keeps its identity, for anything that has to look at it. */
  public dataDirFor(zoneId: number): string {
    return zoneStore(zoneId).data;
  }
}

/** Whether two streams are the same shape of audio, byte for byte. */
function sameSpec(a: SampleSpec, b: SampleSpec): boolean {
  return a.format === b.format && a.rate === b.rate && a.channels === b.channels;
}
