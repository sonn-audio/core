import { deriveTransportCapabilities, isIdle, type BluOsRepeat, type BluOsStatus } from '@/shared/bluos/bluosStatus';

/**
 * What to send a BluOS player for a given intent, decided from what the player last reported.
 *
 * Pure: no I/O, no clock. The API leaves a lot to the client — which controls a source allows,
 * that `/Play` does not resume a stopped player, that relative volume exists only in dB — so each
 * intent is checked against the observed state here, once, and the result says plainly whether
 * to send, that there is nothing to do, or why it will not be done.
 *
 * Intents that put something else on the player (a URL, a preset) replace whatever it is
 * playing. They are refused unless the caller says, for that call, that replacing the session
 * is what it wants.
 */

export type BluOsCommand =
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'stop' }
  | { kind: 'next' }
  | { kind: 'previous' }
  | { kind: 'seek'; seconds: number }
  | { kind: 'shuffle'; enabled: boolean }
  | { kind: 'repeat'; mode: BluOsRepeat }
  /** Absolute volume, percent of the player's scale. */
  | { kind: 'volume'; percent: number }
  /** Relative volume in percent points, from the level last observed. */
  | { kind: 'volumeStep'; deltaPercent: number }
  | { kind: 'mute'; muted: boolean }
  | { kind: 'preset'; id: number }
  | { kind: 'playUrl'; url: string };

export type BluOsCommandKind = BluOsCommand['kind'];

/** A request exactly as it will be sent: a path on the player and its query parameters. */
export type BluOsCommandRequest = {
  path: string;
  params: Readonly<Record<string, string>>;
  /**
   * `api`: a documented endpoint, checked parameter by parameter before it is sent.
   * `action`: a URL the player itself handed out in `/Status` `<actions>` (API 4.8).
   */
  origin: 'api' | 'action';
};

export type BluOsRefusal =
  /** Nothing has been read from the player yet. */
  | 'no-status'
  /** The player reports a state the command cannot be judged against. */
  | 'unknown-state'
  /** API 2.1: "/Play can be used to resume when in a pause state but not when in stop state". */
  | 'cannot-resume-from-stop'
  /** What plays now does not offer this control (stream without the action, no seek, no queue). */
  | 'unsupported-by-source'
  /** `volume` is -1: the player's level is fixed. */
  | 'fixed-volume'
  /** The player reported no usable level to step from. */
  | 'volume-unknown'
  /** Would replace what the player is playing, and the caller did not ask for that. */
  | 'replaces-session'
  | 'invalid-argument';

export type BluOsCommandPlan =
  | {
      outcome: 'send';
      command: BluOsCommand;
      request: BluOsCommandRequest;
      /** The player will stop playing what it plays now. */
      replacesSession: boolean;
      /** Side effects worth knowing before sending, e.g. a seek also starts playback. */
      notes: string[];
    }
  | { outcome: 'noop'; command: BluOsCommand; reason: string }
  | { outcome: 'refused'; command: BluOsCommand; refusal: BluOsRefusal; detail: string };

export type BluOsPlanContext = {
  /** The player's last `/Status`. */
  status: BluOsStatus | null;
  /**
   * Highest level sonn will set, in percent. Default 100. A level set higher from elsewhere is
   * left alone by a step up, and a step down goes no higher than this either.
   */
  maxVolumePercent?: number;
  /** True for a call that is meant to replace the player's session (a URL, a preset). */
  allowSessionReplacement?: boolean;
};

const REPEAT_STATE: Record<BluOsRepeat, string> = { queue: '0', track: '1', off: '2' };

/** An `/Action` URL carries `service` and a few parameters of its own (API 4.8). */
export const BLUOS_MAX_ACTION_PARAMS = 4;

export function planBluOsCommand(command: BluOsCommand, context: BluOsPlanContext): BluOsCommandPlan {
  const status = context.status;
  if (!status) {
    return refuse(command, 'no-status', 'the player has not been read yet');
  }
  switch (command.kind) {
    case 'pause':
      return planPause(command, status);
    case 'resume':
      return planResume(command, status);
    case 'stop':
      if (status.playback === 'stopped') return noop(command, 'already stopped');
      if (status.playback === 'unknown') return refuse(command, 'unknown-state', `state '${status.state}'`);
      return send(command, api('/Stop'));
    case 'next':
    case 'previous':
      return planTrackStep(command, status);
    case 'seek':
      return planSeek(command, status);
    case 'shuffle':
      return planShuffle(command, status);
    case 'repeat':
      return planRepeat(command, status);
    case 'volume':
    case 'volumeStep':
      return planVolume(command, status, context);
    case 'mute':
      return planMute(command, status);
    case 'preset':
      return planPreset(command, context);
    case 'playUrl':
      return planPlayUrl(command, context);
  }
}

function planPause(command: BluOsCommand, status: BluOsStatus): BluOsCommandPlan {
  switch (status.playback) {
    case 'paused':
      return noop(command, 'already paused');
    case 'stopped':
      return noop(command, 'stopped, nothing to pause');
    case 'playing':
    case 'connecting':
      // Not `/Pause?toggle=1`: a toggle sent on a reading that is a moment old can do the opposite.
      return send(command, api('/Pause'));
    default:
      return refuse(command, 'unknown-state', `state '${status.state}'`);
  }
}

function planResume(command: BluOsCommand, status: BluOsStatus): BluOsCommandPlan {
  switch (status.playback) {
    case 'paused':
      return send(command, api('/Play'));
    case 'playing':
    case 'connecting':
      return noop(command, 'already playing');
    case 'stopped':
      return refuse(command, 'cannot-resume-from-stop', 'BluOS /Play does not resume a stopped player');
    default:
      return refuse(command, 'unknown-state', `state '${status.state}'`);
  }
}

function planTrackStep(command: BluOsCommand & { kind: 'next' | 'previous' }, status: BluOsStatus): BluOsCommandPlan {
  const queuePath = command.kind === 'next' ? '/Skip' : '/Back';
  const actionName = command.kind === 'next' ? 'skip' : 'back';
  if (isIdle(status)) {
    return refuse(command, 'unsupported-by-source', 'nothing is loaded on the player');
  }
  if (status.streamUrl === null) {
    const notes = command.kind === 'previous' ? ['restarts the current track if it has played for more than 4 seconds'] : [];
    return send(command, api(queuePath), { notes });
  }
  const action = status.actions.find((entry) => entry.name === actionName && entry.url !== null);
  if (!action?.url) {
    return refuse(command, 'unsupported-by-source', `the current stream offers no '${actionName}' action`);
  }
  const request = actionRequest(action.url);
  if (!request) {
    return refuse(command, 'unsupported-by-source', `the '${actionName}' action URL is not an /Action request`);
  }
  return send(command, request);
}

function planSeek(command: BluOsCommand & { kind: 'seek' }, status: BluOsStatus): BluOsCommandPlan {
  if (!Number.isFinite(command.seconds) || command.seconds < 0) {
    return refuse(command, 'invalid-argument', 'seek position must be a non-negative number of seconds');
  }
  if (!deriveTransportCapabilities(status).seek || status.totlen === null) {
    return refuse(command, 'unsupported-by-source', 'the current track cannot be scrubbed');
  }
  // Whole seconds, as the player takes them; a length reported with a fraction is rounded down.
  const seconds = Math.min(Math.round(command.seconds), Math.floor(status.totlen));
  const notes = status.playback === 'playing' ? [] : ['/Play?seek also starts playback'];
  return send(command, api('/Play', { seek: String(seconds) }), { notes });
}

function planShuffle(command: BluOsCommand & { kind: 'shuffle' }, status: BluOsStatus): BluOsCommandPlan {
  if (status.streamUrl !== null || isIdle(status)) {
    return refuse(command, 'unsupported-by-source', 'shuffle only applies to the play queue');
  }
  if (status.shuffle === command.enabled) {
    return noop(command, `shuffle already ${command.enabled ? 'on' : 'off'}`);
  }
  return send(command, api('/Shuffle', { state: command.enabled ? '1' : '0' }));
}

function planRepeat(command: BluOsCommand & { kind: 'repeat' }, status: BluOsStatus): BluOsCommandPlan {
  if (!Object.hasOwn(REPEAT_STATE, command.mode)) {
    return refuse(command, 'invalid-argument', `unknown repeat mode '${String(command.mode)}'`);
  }
  if (status.streamUrl !== null || isIdle(status)) {
    return refuse(command, 'unsupported-by-source', 'repeat only applies to the play queue');
  }
  if (status.repeat === command.mode) {
    return noop(command, `repeat already '${command.mode}'`);
  }
  return send(command, api('/Repeat', { state: REPEAT_STATE[command.mode] }));
}

function planVolume(
  command: BluOsCommand & { kind: 'volume' | 'volumeStep' },
  status: BluOsStatus,
  context: BluOsPlanContext,
): BluOsCommandPlan {
  const volume = status.volume;
  if (volume.fixed) {
    return refuse(command, 'fixed-volume', 'the player volume is fixed');
  }
  const max = clampPercent(context.maxVolumePercent ?? 100);
  // While muted the player reports level 0; the level the room comes back to is muteVolume.
  const base = volume.muted ? volume.unmutedPercent : volume.percent;
  let target: number;
  if (command.kind === 'volume') {
    if (!Number.isFinite(command.percent)) {
      return refuse(command, 'invalid-argument', 'volume must be a number');
    }
    target = Math.min(clampPercent(command.percent), max);
  } else {
    if (!Number.isFinite(command.deltaPercent) || Math.round(command.deltaPercent) === 0) {
      return refuse(command, 'invalid-argument', 'volume step must be a non-zero number');
    }
    if (base === null) {
      return refuse(command, 'volume-unknown', 'no level to step from');
    }
    const delta = Math.round(command.deltaPercent);
    if (delta > 0) {
      // Up never lowers: a player set above the maximum from elsewhere stays where it is.
      target = Math.min(base + delta, max);
      if (target <= base) return noop(command, `at or above the maximum of ${max}%`);
    } else {
      // Down never goes above the maximum either: from a level set higher elsewhere, it lands there.
      target = Math.min(Math.max(base + delta, 0), max);
    }
  }
  if (!volume.muted && volume.percent === target) {
    return noop(command, `volume already ${target}%`);
  }
  const notes = volume.muted ? ['the player is muted; whether a level change unmutes it is not verified'] : [];
  return send(command, api('/Volume', { level: String(target) }), { notes });
}

function planMute(command: BluOsCommand & { kind: 'mute' }, status: BluOsStatus): BluOsCommandPlan {
  if (status.volume.fixed) {
    return refuse(command, 'fixed-volume', 'the player volume is fixed');
  }
  if (status.volume.muted === command.muted) {
    return noop(command, `already ${command.muted ? 'muted' : 'unmuted'}`);
  }
  // mute=1 mutes, mute=0 unmutes: sections 3.4/3.5 and the replies, verified on an M10 V3
  // (firmware 4.18.26). The parameter table of section 3.1 says the opposite and is wrong.
  return send(command, api('/Volume', { mute: command.muted ? '1' : '0' }));
}

function planPreset(command: BluOsCommand & { kind: 'preset' }, context: BluOsPlanContext): BluOsCommandPlan {
  if (!Number.isInteger(command.id) || command.id < 1 || command.id > 9999) {
    return refuse(command, 'invalid-argument', 'preset id must be a whole number from 1');
  }
  return replacing(command, context, api('/Preset', { id: String(command.id) }));
}

function planPlayUrl(command: BluOsCommand & { kind: 'playUrl' }, context: BluOsPlanContext): BluOsCommandPlan {
  if (!isAbsoluteHttpUrl(command.url)) {
    return refuse(command, 'invalid-argument', 'only an absolute http(s) URL can be played');
  }
  return replacing(command, context, api('/Play', { url: command.url }));
}

function replacing(command: BluOsCommand, context: BluOsPlanContext, request: BluOsCommandRequest): BluOsCommandPlan {
  if (!context.allowSessionReplacement) {
    return refuse(command, 'replaces-session', 'would replace what the player is playing');
  }
  return send(command, request, { replacesSession: true });
}

// --- helpers ------------------------------------------------------------------------------------

function api(path: string, params: Record<string, string> = {}): BluOsCommandRequest {
  return { path, params, origin: 'api' };
}

/**
 * Turn an `<action url>` into a request, or null. The API allows "any URI"; only a relative
 * `/Action?…` on the player itself is accepted, which is the only form the API describes.
 */
export function actionRequest(rawUrl: string): BluOsCommandRequest | null {
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://player.invalid');
  } catch {
    return null;
  }
  if (parsed.host !== 'player.invalid' || parsed.pathname !== '/Action' || parsed.hash) {
    return null;
  }
  const params: Record<string, string> = {};
  for (const [key, value] of parsed.searchParams) {
    if (Object.hasOwn(params, key)) return null;
    params[key] = value;
  }
  if (!params.service || Object.keys(params).length > BLUOS_MAX_ACTION_PARAMS) {
    return null;
  }
  return { path: '/Action', params, origin: 'action' };
}

function send(
  command: BluOsCommand,
  request: BluOsCommandRequest,
  extra: { replacesSession?: boolean; notes?: string[] } = {},
): BluOsCommandPlan {
  return { outcome: 'send', command, request, replacesSession: extra.replacesSession ?? false, notes: extra.notes ?? [] };
}

function noop(command: BluOsCommand, reason: string): BluOsCommandPlan {
  return { outcome: 'noop', command, reason };
}

function refuse(command: BluOsCommand, refusal: BluOsRefusal, detail: string): BluOsCommandPlan {
  return { outcome: 'refused', command, refusal, detail };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** An absolute http(s) URL: the only kind of stream sonn asks a player to play. */
export function isAbsoluteHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}
