import type { ZoneContext } from '@/application/zones/internal/zoneTypes';
import {
  clamp,
  clampVolumeForZone,
  getZoneDefaultVolume,
} from '@/application/zones/helpers/stateHelpers';
import { isQueueDrivenInput } from '@/application/zones/playback/guards';
import { mapZoneCommandToIntent } from '@/application/zones/playback/commandIntents';
import type { VolumeCommandIntent } from '@/application/zones/playback/types';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { ZoneOutput } from '@/ports/OutputsTypes';
import type { QueueAuthority } from '@/application/zones/internal/zoneTypes';
import type { PlaybackMetadata, PlaybackSession } from '@/ports/types/playback';
import type { AirplayRemoteCommand, LineInControlCommand } from '@/ports/InputsPort';
import { parseLineInInputId } from '@/application/zones/internal/zoneAudioHelpers';
import type { ZoneAudioHelpers } from '@/application/zones/internal/zoneAudioHelpers';

type CommandCoordinator = {
  log: ComponentLogger;
  applyPatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  dispatchOutputs: (
    ctx: ZoneContext,
    outputs: ZoneOutput[],
    action: 'play' | 'pause' | 'resume' | 'stop',
    payload: PlaybackSession | null | undefined,
  ) => void;
  dispatchVolume: (ctx: ZoneContext, outputs: ZoneOutput[], volume: number) => void;
  setRoomVolume: (zoneId: number, level: number) => void;
  setInputMode: (ctx: ZoneContext | undefined, mode: ZoneContext['inputMode']) => void;
  setShuffle: (zoneId: number, enabled: boolean) => void;
  stepQueue: (zoneId: number, delta: number) => void;
  isLocalQueueAuthority: (authority: QueueAuthority | undefined | null) => boolean;
  startQueuePlayback: (
    ctx: ZoneContext,
    audiopath: string,
    metadata?: PlaybackMetadata,
    options?: { skipExternalStop?: boolean; startAtSec?: number },
  ) => Promise<PlaybackSession | null>;
  /** Drop a queue row nothing can ever play, so the zone is not stuck on it; see PlaybackCoordinator. */
  dropUnplayableQueueItem: (ctx: ZoneContext, audiopath: string) => boolean;
  audioHelpers: ZoneAudioHelpers;
  remoteControl: (zoneId: number, command: AirplayRemoteCommand) => void;
  /** To the B&O product a room goes along with; `stop` takes only the room out. */
  controlBeolink: (zoneId: number, command: 'play' | 'pause' | 'next' | 'previous' | 'stop') => void;
  remoteVolume: (zoneId: number, volume: number) => void;
  playerCommand: (zoneId: number, command: string, args?: Record<string, unknown>) => Promise<boolean>;
  requestLineInControl: (inputId: string, command: LineInControlCommand) => boolean;
  requestLineInStart: (zoneId: number, inputId: string) => void;
  requestLineInStop: (inputId: string) => void;
  /** Announce that a zone has stopped playing Spotify, whether it was an input or just a source. */
  stopSpotifySession: (zoneId: number, reason: string) => void;
  /** Move the Spotify track the zone plays in its running engine; false when that cannot be done. */
  seekSpotifyTrack: (zoneId: number, positionMs: number) => boolean;
  /** Whether a run still holds the Spotify track the zone plays; false once it let go. */
  holdsSpotifyTrack: (zoneId: number) => boolean;
  /** Whether another room plays a music of its own from this line-in, which a stop here leaves on. */
  lineInPlaysElsewhere: (ctx: ZoneContext, inputId: string) => boolean;
  /** The music no longer comes in through another room's input: it was stopped, inputs released. */
  endInputFeed: (ctx: ZoneContext) => void;
  /**
   * Moves within the Radio Paradise song a zone plays; false when the zone plays none that can be
   * moved within.
   */
  seekRadioParadise: (ctx: ZoneContext, positionSec: number) => boolean;
  /** Whether the zone plays a Radio Paradise song it can go back into after a pause. */
  inRadioParadiseSong: (ctx: ZoneContext) => boolean;
  /**
   * Plays the paused Radio Paradise song again from `positionSec`; false when there is none to go
   * back into. `onFail` runs when its start does not come through.
   */
  resumeRadioParadise: (ctx: ZoneContext, positionSec: number, onFail: () => void) => boolean;
};

export function handleZoneCommand(args: {
  coordinator: CommandCoordinator;
  ctx: ZoneContext;
  zoneId: number;
  command: string;
  payload?: string;
}): void {
  const { coordinator, ctx, zoneId, command, payload } = args;
  const mode = ctx.inputMode ?? null;
  const intent = mapZoneCommandToIntent({
    command,
    payload,
    mode,
    stateVolume: ctx.state.volume ?? 0,
    config: {
      maxVolume: ctx.config.volumes?.maxVolume,
      volstep: ctx.config.volumes?.volstep,
    },
    queueShuffle: ctx.queue.shuffle,
    queueRepeat: ctx.queue.repeat,
  });
  if (!intent) {
    return;
  }
  switch (intent.kind) {
    case 'PlayResume':
      handlePlayResume(coordinator, ctx, zoneId, mode);
      break;
    case 'Pause':
      handlePause(coordinator, ctx, zoneId, mode);
      break;
    case 'StopOff':
      handleStopOff(coordinator, ctx, zoneId, mode);
      break;
    case 'Position':
      handlePosition(coordinator, ctx, zoneId, mode, intent.posSeconds);
      break;
    case 'Volume':
      handleVolume(coordinator, ctx, zoneId, mode, intent.volume);
      break;
    case 'Mute':
      handleMute(coordinator, ctx, zoneId, mode, intent.muted);
      break;
    case 'QueueStep':
      handleQueueStep(coordinator, ctx, zoneId, mode, intent.delta);
      break;
    case 'QueuePlayCurrent':
      handleQueuePlayCurrent(coordinator, ctx, zoneId);
      break;
    case 'Shuffle':
      handleShuffle(coordinator, ctx, zoneId, intent.enabled);
      break;
    case 'Repeat':
      handleRepeat(coordinator, ctx, zoneId, intent.value);
      break;
    default:
      break;
  }
}

function handlePlayResume(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
): void {
  // Keyed off the audiopath, not inputMode: a line-in that was selected but has not started
  // streaming yet (hardware still coming up) never reached inputMode 'linein', and it is exactly
  // then that a transport command has to reach the source rather than the local queue.
  const lineIn = lineInOf(ctx);
  if (lineIn) {
    if (ctx.state.mode === 'stop' || !routeLineInCommand(coordinator, ctx, 'play')) {
      if (ctx.state.mode !== 'play') coordinator.requestLineInStart(zoneId, lineIn);
    }
    return;
  }
  if (mode === 'airplay') {
    coordinator.remoteControl(zoneId, 'Play');
    return;
  }
  if (mode === 'beolink') {
    coordinator.controlBeolink(zoneId, 'play');
    return;
  }
  if (mode === 'musicassistant') {
    void coordinator.playerCommand(zoneId, 'play');
    const session = ctx.player.resume();
    if (!session) {
      coordinator.dispatchOutputs(ctx, ctx.outputs, 'resume', ctx.player.getSession());
    }
    coordinator.applyPatch(zoneId, { mode: 'play', clientState: 'on', power: 'on' });
    return;
  }
  // A play is somebody asking for this zone's music: a queue held after the speaker went to a
  // source of its own walks again from here (#452).
  ctx.queueHeld = false;
  const queueDriven = isQueueDrivenInput(mode) && coordinator.isLocalQueueAuthority(ctx.queue.authority);
  // A paused Spotify track whose run has let go (Soloist gives a paused run up after 60 s) has
  // nothing left to resume: the paused session would come back silent. It is started again below,
  // at the position it was paused at (#479).
  const spotifyLetGo =
    queueDriven &&
    /^spotify[:@]/i.test(ctx.state.audiopath ?? '') &&
    ctx.player.getSession()?.state === 'paused' &&
    !coordinator.holdsSpotifyTrack(zoneId);
  if (!spotifyLetGo) holdSpotify(coordinator, ctx, false);
  const session = spotifyLetGo ? null : ctx.player.resume();
  if (!session && queueDriven) {
    const current = ctx.queueController.current();
    const fallbackAudiopath = current?.audiopath ?? ctx.state.audiopath ?? '';
    if (fallbackAudiopath) {
      const pausedAt = Number.isFinite(ctx.state.time) ? Math.max(0, ctx.state.time) : 0;
      const restartFromQueue = (): void => {
        const isRadio = current
          ? coordinator.audioHelpers.isRadioAudiopath(current.audiopath, current.audiotype)
          : coordinator.audioHelpers.isRadioAudiopath(fallbackAudiopath, ctx.state.audiotype);
        const rawStartAt = Number.isFinite(ctx.state.time) ? Math.max(0, ctx.state.time) : 0;
        const duration = current?.duration ?? ctx.state.duration ?? 0;
        const boundedStartAt = duration > 0 ? Math.min(rawStartAt, Math.max(0, duration - 1)) : rawStartAt;
        const resumeStartAt = !isRadio && boundedStartAt > 0 ? boundedStartAt : undefined;
        const metadata: PlaybackMetadata = current
          ? {
              title: current.title,
              artist: current.artist,
              album: current.album,
              coverurl: current.coverurl,
              audiopath: current.audiopath,
              duration: current.duration,
              station: current.station,
              isRadio,
            }
          : {
              title: ctx.state.title,
              artist: ctx.state.artist,
              album: ctx.state.album,
              coverurl: ctx.state.coverurl,
              audiopath: fallbackAudiopath,
              duration: ctx.state.duration,
              station: ctx.state.station,
              isRadio,
            };
        void (async () => {
          const restored = await coordinator.startQueuePlayback(ctx, fallbackAudiopath, metadata, {
            startAtSec: resumeStartAt,
          });
          if (!restored) {
            coordinator.log.debug('resume fallback failed', { zoneId, audiopath: fallbackAudiopath });
            if (current) {
              coordinator.dropUnplayableQueueItem(ctx, current.audiopath);
            }
          }
        })();
      };
      // A Radio Paradise song from a block is a file: play goes back into it where it was paused,
      // and the station starts live only when that song can no longer be had (#479).
      // Only while nothing else came of the zone in the meantime: a stop, or another pick.
      const stopsAtResume = ctx.stopCount ?? 0;
      const fallBackToStation = (): void => {
        const still = (ctx.queueController.current()?.audiopath ?? '') === (current?.audiopath ?? '');
        if (still && (ctx.stopCount ?? 0) === stopsAtResume) restartFromQueue();
      };
      if (ctx.state.mode === 'pause' && coordinator.resumeRadioParadise(ctx, pausedAt, fallBackToStation)) {
        coordinator.log.debug('radio paradise resumes the paused song', { zoneId, positionSec: pausedAt });
        return;
      }
      restartFromQueue();
    }
    // Don't synchronously set mode='play' here: onPlayerStarted relies on
    // ctx.state.mode === 'stop' to detect a fresh start and apply the
    // configured default volume. The 'started' event from startQueuePlayback
    // runs buildStartedPatch which sets mode='play' itself.
    return;
  }
  // A session that resumed has told its outputs already: the player's `resumed` event dispatches
  // to them. Sending it again here played the stream to a Sonos twice at once (#501).
  if (!session) {
    coordinator.dispatchOutputs(ctx, ctx.outputs, 'resume', ctx.player.getSession());
  }
  coordinator.applyPatch(zoneId, { mode: 'play', clientState: 'on', power: 'on' });
}

function handlePause(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
): void {
  const lineIn = lineInOf(ctx);
  if (lineIn) {
    // One that takes no commands plays on by itself, and there is nothing to hold: pause ends it.
    if (!routeLineInCommand(coordinator, ctx, 'pause')) handleStopOff(coordinator, ctx, zoneId, mode);
    return;
  }
  // The product stops sending, and the room pauses with it.
  if (mode === 'beolink') {
    coordinator.controlBeolink(zoneId, 'pause');
    return;
  }
  if (mode === 'airplay') {
    coordinator.remoteControl(zoneId, 'Pause');
    coordinator.applyPatch(zoneId, { mode: 'pause', clientState: 'on', power: 'on' });
    return;
  }
  if (mode === 'musicassistant') {
    void coordinator.playerCommand(zoneId, 'pause');
    const session = ctx.player.pause();
    if (!session) {
      coordinator.dispatchOutputs(ctx, ctx.outputs, 'pause', ctx.player.getSession());
    }
    coordinator.applyPatch(zoneId, { mode: 'pause', clientState: 'on', power: 'on' });
    return;
  }
  // Live radio has no resumable position, so "pause" tears the stream down instead
  // of freezing it: keeping the stalled engine + the output's retained buffer around
  // only replays stale pause-point audio on resume (#299). Play restarts the station
  // live via the fresh-play fallback in handlePlayResume — a radio start is fast. Only
  // do this when the local queue can actually restart it; otherwise pause normally.
  const pauseCurrent = ctx.queueController.current();
  const pauseAudiopath = pauseCurrent?.audiopath ?? ctx.state.audiopath ?? '';
  const isLiveRadio =
    isQueueDrivenInput(mode) &&
    coordinator.isLocalQueueAuthority(ctx.queue.authority) &&
    Boolean(pauseAudiopath) &&
    (pauseCurrent
      ? coordinator.audioHelpers.isRadioAudiopath(pauseCurrent.audiopath, pauseCurrent.audiotype)
      : coordinator.audioHelpers.isRadioAudiopath(pauseAudiopath, ctx.state.audiotype));
  if (isLiveRadio) {
    // Stop the engine and tear down the output (RTSP), but keep the input + queue so
    // play can restart the station. Report 'pause' to the client so the play/pause
    // toggle keeps working normally.
    //
    // A Radio Paradise song from a block keeps its place: play goes back into it, so the app keeps
    // the song's progress bar instead of a live station's (#479). Read before the stop zeroes it.
    const songPlace =
      coordinator.inRadioParadiseSong(ctx) && (ctx.state.duration ?? 0) > 0
        ? { time: Math.max(0, ctx.state.time ?? 0), duration: ctx.state.duration }
        : {};
    const stopped = ctx.player.stop('command_stop');
    coordinator.dispatchOutputs(ctx, ctx.outputs, 'stop', stopped ?? ctx.player.getSession());
    coordinator.applyPatch(zoneId, { mode: 'pause', clientState: 'on', power: 'on', ...songPlace });
    return;
  }
  holdSpotify(coordinator, ctx, true);
  const session = ctx.player.pause();
  // As with resume: a session that paused has told its outputs through the player's `paused`
  // event. A second pause sent two Stops to a Sonos at once, each waiting out its timeout (#457).
  if (!session) {
    coordinator.dispatchOutputs(ctx, ctx.outputs, 'pause', ctx.player.getSession());
  }
  coordinator.applyPatch(zoneId, { mode: 'pause', clientState: 'on', power: 'on' });
}

function handleStopOff(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
): void {
  // Keyed off the audiopath rather than inputMode: a selected line-in that never produced audio
  // (a source still waiting to be switched on) never reached inputMode 'linein', and it is exactly
  // that case which must be released here -- otherwise the source stays powered after the zone is
  // off, with nothing left to turn it back down.
  releaseLineInOnStop(coordinator, ctx);
  releaseSpotifyOnStop(coordinator, ctx);
  if (mode === 'airplay') {
    coordinator.remoteControl(zoneId, 'Stop');
    coordinator.setInputMode(ctx, null);
  } else {
    if (mode === 'musicassistant') {
      void coordinator.playerCommand(zoneId, 'stop');
    }
    if (mode === 'beolink') {
      coordinator.controlBeolink(zoneId, 'stop');
    }
    const session = ctx.player.stop('command_stop');
    coordinator.dispatchOutputs(ctx, ctx.outputs, 'stop', session ?? ctx.player.getSession());
    coordinator.setInputMode(ctx, null);
  }
  coordinator.endInputFeed(ctx);
  // Without a sound there was no session to end, and a room that waits for one is not on stop.
  if (lineInOf(ctx)) coordinator.applyPatch(zoneId, { mode: 'stop' });
}

function handlePosition(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
  posSeconds: number,
): void {
  if (!isQueueDrivenInput(mode)) {
    return;
  }
  if (mode === 'musicassistant') {
    void coordinator.playerCommand(zoneId, 'seek', { position: posSeconds });
    return;
  }
  const current = ctx.queueController.current();
  const audiopath = current?.audiopath ?? ctx.state.audiopath ?? '';
  // Radio Paradise is a station by its path and a run of songs by what plays: each song is a file,
  // and the position bar the zone shows for it was taken and then ignored (#488).
  if (coordinator.seekRadioParadise(ctx, posSeconds)) {
    coordinator.log.debug('position seek requested in the radio paradise song', { zoneId, requestedSeconds: posSeconds });
    return;
  }
  if (!audiopath || coordinator.audioHelpers.isRadioAudiopath(audiopath, current?.audiotype ?? ctx.state.audiotype)) {
    return;
  }
  const duration = current?.duration ?? ctx.player.getSession()?.duration ?? ctx.state.duration ?? 0;
  const clamped = Math.max(0, duration > 0 ? Math.min(posSeconds, duration) : posSeconds);
  if (
    mode === 'spotify' &&
    ctx.player.getSession()?.state === 'playing' &&
    coordinator.seekSpotifyTrack(zoneId, clamped * 1000)
  ) {
    // The engine that plays the track moves within it, and the stream to the speaker goes on. A new
    // run for every seek was ten to fifteen seconds of silence (#479).
    ctx.player.seekInPlace(clamped, duration);
    coordinator.log.debug('position seek done in the running spotify track', {
      zoneId,
      requestedSeconds: posSeconds,
      clampedSeconds: clamped,
    });
    return;
  }
  const metadata: PlaybackMetadata = {
    title: current?.title || ctx.state.title || ctx.name,
    artist: current?.artist || ctx.state.artist || '',
    album: current?.album || ctx.state.album || '',
    coverurl: current?.coverurl || ctx.state.coverurl,
    duration: current?.duration ?? ctx.state.duration,
    audiopath,
    station: current?.station || ctx.state.station,
    stationIndex: ctx.queueController.currentIndex(),
    isRadio: false,
  };
  void coordinator.startQueuePlayback(ctx, audiopath, metadata, {
    skipExternalStop: true,
    startAtSec: clamped,
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    coordinator.log.warn('position seek failed', {
      zoneId,
      audiopath,
      requestedSeconds: posSeconds,
      clampedSeconds: clamped,
      message,
    });
  });
  coordinator.log.debug('position seek requested', {
    zoneId,
    audiopath,
    requestedSeconds: posSeconds,
    clampedSeconds: clamped,
  });
}

function handleVolume(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
  volume: VolumeCommandIntent,
): void {
  const current = ctx.state.volume ?? 0;
  const maxVol =
    typeof ctx.config.volumes?.maxVolume === 'number' && ctx.config.volumes.maxVolume > 0
      ? ctx.config.volumes.maxVolume
      : 100;
  const step =
    typeof ctx.config.volumes?.volstep === 'number' && ctx.config.volumes.volstep > 0
      ? ctx.config.volumes.volstep
      : null;
  let target = clamp(volume.isRelative ? current + volume.parsed : volume.parsed, 0, maxVol);
  if (step) {
    if (volume.isRelative) {
      if (target > current) {
        target = Math.min(maxVol, Math.ceil(target / step) * step);
      } else if (target < current) {
        target = Math.max(0, Math.floor(target / step) * step);
      } else {
        target = current;
      }
    } else {
      target = clamp(Math.round(target / step) * step, 0, maxVol);
    }
  }
  coordinator.log.spam('zone volume command', {
    zoneId,
    command: volume.command,
    payload: volume.rawPayload,
    target,
  });

  // A volume step on a zone that is not playing also starts it. That is not our invention: a real
  // Loxone Audioserver does exactly this, verified against a Loxone test server, and it is what both
  // the app's volume buttons and a T5 single click rely on (#381). The Miniserver sends nothing but
  // the volume step, so if we only move the level the room stays silent and the button looks broken.
  //
  // A stopped zone counts as much as a paused one, because after a restart every zone comes up
  // stopped with its first room favourite loaded, and starting from cold is exactly what the wall
  // switch is for (#281). What it takes is something to start: with no audiopath there is nothing a
  // resume could reach for.
  //
  // Narrow on purpose. Only a relative step counts: dragging a slider to a level is setting a level,
  // not pressing a button. And only the client-facing `volume` command, never `volume_set` — that is
  // what the fade controller ramps with, and a fade-in that restarted the zone it is fading would
  // never end.
  //
  // Which level it starts at depends on where it starts from. A paused zone picks up where it was,
  // so the step moves that level as it would during playback. A stopped zone is a cold start and
  // takes the zone's start volume like any other cold start: the step is only the switch. Carrying
  // the step over instead made every stop and press of a T5 start the room one step louder than
  // the time before (#413).
  const startsIdleZone =
    volume.command === 'volume' && volume.isRelative && ctx.state.mode !== 'play' && !!ctx.state.audiopath;
  if (startsIdleZone && ctx.state.mode === 'stop') {
    coordinator.log.debug('volume step starts stopped zone at its start volume', { zoneId });
    handlePlayResume(coordinator, ctx, zoneId, mode);
    return;
  }
  applyVolumeLevel(coordinator, zoneId, mode, target);
  if (startsIdleZone) {
    coordinator.log.debug('volume step resumes idle zone', { zoneId, volume: target, mode: ctx.state.mode });
    handlePlayResume(coordinator, ctx, zoneId, mode);
  }
}

/**
 * Silence the zone while remembering what to come back to, or hand that level back.
 *
 * Mute is not a separate signal to the outputs — an output that is handed zero is
 * silent, which is the whole of it. What mute adds is the reason and the way back,
 * so a client can draw a crossed-out speaker and pressing it again returns the zone
 * to the level it had rather than to some default.
 */
function handleMute(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
  requested: boolean | null,
): void {
  const currentlyMuted = ctx.state.muted === true;
  const muted = requested ?? !currentlyMuted;
  if (muted === currentlyMuted) {
    return;
  }
  if (muted) {
    // A zone already at zero has nothing worth remembering, and remembering it would
    // make unmute restore silence. Unmute falls back to the configured default there.
    const level = ctx.state.volume ?? 0;
    ctx.volumeBeforeMute = level > 0 ? level : undefined;
    applyVolumeLevel(coordinator, zoneId, mode, 0, { muted: true });
    coordinator.log.debug('zone muted', { zoneId, restoreTo: ctx.volumeBeforeMute ?? null });
    return;
  }
  const restore = clampVolumeForZone(
    ctx.config,
    ctx.volumeBeforeMute ?? getZoneDefaultVolume(ctx.config),
  );
  ctx.volumeBeforeMute = undefined;
  applyVolumeLevel(coordinator, zoneId, mode, restore, { muted: false });
  coordinator.log.debug('zone unmuted', { zoneId, volume: restore });
}

/**
 * Put a level on the zone: the input that owns its volume, the local player, the
 * state and the outputs. Shared by the volume command and by mute, so silencing a
 * zone travels exactly as far as turning it down to zero by hand does.
 */
function applyVolumeLevel(
  coordinator: CommandCoordinator,
  zoneId: number,
  mode: ZoneContext['inputMode'],
  target: number,
  extraPatch?: Partial<ZoneState>,
): void {
  if (mode === 'airplay') {
    coordinator.remoteVolume(zoneId, target);
  }
  if (mode === 'musicassistant') {
    void coordinator.playerCommand(zoneId, 'volume_set', {
      volume_level: target,
    });
  }
  /*
   * `setRoomVolume` is the whole dispatch: it applies the volume patch and pushes to `ctx.outputs`
   * before it returns. Dispatching again here sent every volume change to every output twice, which
   * on a sendspin client meant two encrypted round trips and two mixer writes per change.
   *
   * The follow-up patch is only needed when there is something the volume-only patch cannot carry
   * — the mute flag. For a plain volume change it was a second patch of a value already applied,
   * and so a second state notification to every consumer.
   */
  coordinator.setRoomVolume(zoneId, target);
  if (extraPatch && Object.keys(extraPatch).length > 0) {
    coordinator.applyPatch(zoneId, { volume: target, ...extraPatch });
  }
}

function handleQueueStep(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  mode: ZoneContext['inputMode'],
  delta: 1 | -1,
): void {
  if (lineInOf(ctx)) {
    routeLineInCommand(coordinator, ctx, delta === 1 ? 'next' : 'previous');
    return;
  }
  if (mode === 'airplay') {
    coordinator.remoteControl(zoneId, delta === 1 ? 'Next' : 'Previous');
    return;
  }
  if (mode === 'beolink') {
    coordinator.controlBeolink(zoneId, delta === 1 ? 'next' : 'previous');
    return;
  }
  if (mode === 'musicassistant') {
    void coordinator.playerCommand(zoneId, delta === 1 ? 'next' : 'previous');
    return;
  }
  if (!isQueueDrivenInput(mode)) {
    coordinator.log.debug('queue step ignored; mode not queue-driven', { zoneId, mode, delta });
    return;
  }
  coordinator.log.debug('queue step', {
    zoneId,
    delta,
    mode,
    authority: ctx.queue.authority,
    queueSize: ctx.queue.items.length,
    currentIndex: ctx.queue.items.length > 0 ? ctx.queueController.currentIndex() : -1,
    outputTypes: ctx.outputs.map((o) => o.type),
  });
  if (coordinator.isLocalQueueAuthority(ctx.queue.authority)) {
    coordinator.stepQueue(zoneId, delta);
    return;
  }
  if (mode === 'spotify') {
    // The queue on screen is a mirror of the app's, and only the app can walk it. Passing the step
    // on is what keeps the button honest — the alternative is a room full of tracks and a next
    // that does nothing.
    void coordinator.playerCommand(zoneId, delta === 1 ? 'next' : 'previous');
    return;
  }
  coordinator.log.debug('queue step skipped; non-local authority', {
    zoneId,
    authority: ctx.queue.authority,
  });
}

function handleQueuePlayCurrent(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
): void {
  const current = ctx.queueController.current();
  if (!current?.audiopath) {
    coordinator.log.debug('queue play-current ignored; no current item', { zoneId });
    return;
  }
  ctx.queueHeld = false;
  const isRadio = coordinator.audioHelpers.isRadioAudiopath(current.audiopath, current.audiotype);
  const metadata: PlaybackMetadata = {
    title: current.title,
    artist: current.artist,
    album: current.album,
    coverurl: current.coverurl,
    audiopath: current.audiopath,
    duration: current.duration,
    station: current.station,
    stationIndex: ctx.queueController.currentIndex(),
    isRadio,
  };
  void coordinator.startQueuePlayback(ctx, current.audiopath, metadata).then((session) => {
    if (!session) {
      coordinator.dropUnplayableQueueItem(ctx, current.audiopath);
    }
  }).catch((error) => {
    coordinator.log.warn('queue play-current failed', {
      zoneId,
      audiopath: current.audiopath,
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Tell Spotify the zone is done, when the zone was on it.
 *
 * Keyed off the audiopath for the same reason as the line-in above: a zone playing Spotify from its
 * own queue has no `inputMode` — Spotify is its source, not an input — so nothing else here would
 * announce the stop, and the backend went on believing it still owed the room a track. Which meant
 * that anything the Spotify app played afterwards was read as a skip of a track this zone had long
 * finished with, and the room started its old queue up again.
 */
/**
 * Hold or release the Spotify player along with the room, when the room is on it.
 *
 * Pausing a zone used to pause only what this server sends onwards: the player kept going, reached
 * the end of the track and Spotify moved to the next one — so a room picked up a minute later came
 * back somewhere else entirely. Whoever is playing has to be paused too, and it is the same
 * audiopath test as the stop above, for the same reason: a zone playing Spotify from its own queue
 * has no input mode to key off.
 */
function holdSpotify(coordinator: CommandCoordinator, ctx: ZoneContext, paused: boolean): void {
  if (!/^spotify[:@]/i.test(ctx.state.audiopath ?? '')) {
    return;
  }
  void coordinator.playerCommand(ctx.id, paused ? 'pause' : 'resume');
}

function releaseSpotifyOnStop(coordinator: CommandCoordinator, ctx: ZoneContext): void {
  const audiopath = ctx.state.audiopath ?? '';
  if (!/^spotify[:@]/i.test(audiopath)) {
    return;
  }
  coordinator.stopSpotifySession(ctx.id, 'zone_stopped');
}

function releaseLineInOnStop(coordinator: CommandCoordinator, ctx: ZoneContext): void {
  const inputId = parseLineInInputId(ctx.state.audiopath);
  if (!inputId || coordinator.lineInPlaysElsewhere(ctx, inputId)) {
    return;
  }
  coordinator.requestLineInStop(inputId);
}

/** The line-in the zone is on. One that waits for its sound still has what it played before in its queue. */
function lineInOf(ctx: ZoneContext): string | null {
  return parseLineInInputId(ctx.state.audiopath ?? '') || parseLineInInputId(ctx.queueController.current()?.audiopath ?? '') || null;
}

/**
 * Send a transport command to the line-in source of the zone, and report whether it took it.
 *
 * The server is the only place that knows which source a zone is on, so this is where the decision
 * belongs, and the local queue is left alone.
 */
function routeLineInCommand(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  command: LineInControlCommand,
): boolean {
  const inputId = lineInOf(ctx);
  const sent = inputId !== null && coordinator.requestLineInControl(inputId, command);
  // A source that took the command is now doing what it was told, and the zone has to say so: a
  // one-key play/pause reads the mode to pick its half, and a zone left on 'play' after a pause
  // sent pause again on every press.
  if (sent && (command === 'play' || command === 'pause')) {
    coordinator.applyPatch(ctx.id, { mode: command });
  }
  return sent;
}

function handleShuffle(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  enabled: boolean | null,
): void {
  const next = enabled ?? !ctx.queue.shuffle;
  if (ctx.queue.authority === 'spotify') {
    // The queue on screen is the Spotify app's, mirrored. Spotify shuffles its own and says so;
    // the zone shows the result when it does. Shuffling the mirror here would reorder a copy.
    void coordinator.playerCommand(zoneId, 'shuffle', { enabled: next }).then((passed) => {
      if (!passed) {
        coordinator.setShuffle(zoneId, next);
      }
    });
    return;
  }
  coordinator.setShuffle(zoneId, next);
}

function handleRepeat(
  coordinator: CommandCoordinator,
  ctx: ZoneContext,
  zoneId: number,
  next: number | null,
): void {
  let resolved = next;
  if (resolved === null) {
    const current = ctx.queue.repeat ?? 0;
    if (current === 0) {
      resolved = 1;
    } else if (current === 1) {
      resolved = 3;
    } else {
      resolved = 0;
    }
  }
  if (ctx.queue.authority === 'spotify') {
    // As with shuffle: the app's queue, so the app's repeat. The zone shows it once Spotify reports it.
    const mode = resolved === 3 ? 'one' : resolved === 0 ? 'off' : 'all';
    const local = resolved;
    void coordinator.playerCommand(zoneId, 'repeat', { mode }).then((passed) => {
      if (!passed) {
        coordinator.applyPatch(zoneId, { plrepeat: local });
        ctx.queue.repeat = local;
      }
    });
    return;
  }
  coordinator.applyPatch(zoneId, { plrepeat: resolved });
  ctx.queue.repeat = resolved;
}
