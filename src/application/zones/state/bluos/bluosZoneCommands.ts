import { mapZoneCommandToIntent } from '@/application/zones/playback/commandIntents';
import type { BluOsCommand } from '@/shared/bluos/bluosCommands';
import type { BluOsRepeat, BluOsStatus } from '@/shared/bluos/bluosStatus';
import type { BluOsOwner } from './bluosOwnership';

/**
 * What a BluOS zone does with a command from Loxone (or the public API), before anything is
 * planned or sent.
 *
 * - `forward`  the controller takes it and sends these intents, in order, each planned against
 *              the player's latest `/Status` (`planBluOsCommand`), which may still find it a no-op
 *              or refuse it. Returned as handled.
 * - `consume`  the controller takes it and sends nothing. Returned as handled all the same: a
 *              command handed back would reach sonn's own playback, which can start sonn's queue on
 *              top of the player's session (#451).
 * - `decline`  handed back to sonn's own playback (returned as not handled). Only for what is
 *              sonn's business: a local queue item picked to play, the transport of sonn's own
 *              stream on the player, or *play* on a player with nothing to resume.
 *
 * See `docs/bluos.md`.
 */
export type BluOsZoneCommandDecision =
  | { action: 'forward'; intents: BluOsCommand[]; notes: string[] }
  | { action: 'consume'; reason: BluOsConsumeReason; detail: string }
  | { action: 'decline'; reason: string };

export type BluOsConsumeReason =
  /** No current reading of the player: nothing is sent blind, and nothing is kept for later. */
  | 'offline'
  /** A command this zone knows, with a payload it does not. */
  | 'invalid-payload'
  /** A toggle whose current value the player has not reported. */
  | 'unknown-state';

export type BluOsZoneCommandInput = {
  command: string;
  payload?: string;
  owner: BluOsOwner;
  /** The player's last `/Status`; null when `owner` is `offline`. */
  status: BluOsStatus | null;
  /** The zone's volume step (`volumes.volstep`), in percent; relative steps land on its grid. */
  volumeStepPercent?: number;
};

/** The commands `mapZoneCommandToIntent` understands; anything else is not this zone's to take. */
const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  'play',
  'resume',
  'pause',
  'stop',
  'off',
  'position',
  'volume',
  'volume_set',
  'mute',
  'queueplus',
  'next',
  'queueminus',
  'previous',
  'queueplaycurrent',
  'shuffle',
  'repeat',
]);

/** sonn's repeat values (`plrepeat`): 0 off, 1 the whole queue, 3 one track. */
const REPEAT_FROM_SONN: Readonly<Record<number, BluOsRepeat>> = { 0: 'off', 1: 'queue', 3: 'track' };
/** The order sonn cycles repeat in (`handleRepeat`): off → queue → track → off. */
const REPEAT_CYCLE: Readonly<Record<BluOsRepeat, BluOsRepeat>> = { off: 'queue', queue: 'track', track: 'off' };

export function routeBluOsZoneCommand(input: BluOsZoneCommandInput): BluOsZoneCommandDecision {
  const command = input.command.trim().toLowerCase();
  if (!KNOWN_COMMANDS.has(command)) {
    return { action: 'decline', reason: `'${command}' is not a transport or volume command` };
  }
  const intent = mapZoneCommandToIntent({ command, payload: input.payload, mode: null });
  if (intent?.kind === 'QueuePlayCurrent') {
    // Somebody picked an item of sonn's own queue to play: that is a request for sonn's music,
    // not a control of what the player plays. sonn's playback decides what becomes of it.
    return { action: 'decline', reason: 'plays an item of the zone queue kept by sonn' };
  }
  if (input.owner === 'offline' || !input.status) {
    return { action: 'consume', reason: 'offline', detail: 'the player has not been read' };
  }
  if (!intent) {
    return { action: 'consume', reason: 'invalid-payload', detail: `'${command}' with payload '${input.payload ?? ''}'` };
  }
  const status = input.status;
  const isVolumeIntent = intent.kind === 'Volume' || intent.kind === 'Mute';
  if (input.owner === 'sonn' && !isVolumeIntent) {
    // sonn's own stream: its playback owns the transport and drives the player through the output.
    return { action: 'decline', reason: 'the player plays the stream sonn sent it' };
  }

  switch (intent.kind) {
    case 'PlayResume':
      // From pause only: BluOS `/Play` does not resume a stopped player (verified on hardware), and a
      // stopped AirPlay session is gone. A player that is idle or stopped has nothing to protect,
      // so *play* goes to sonn's queue, which plays on the player.
      if (input.owner === 'idle' || status.playback === 'stopped') {
        return { action: 'decline', reason: 'the player has nothing to resume; sonn plays its queue there' };
      }
      return forward([{ kind: 'resume' }]);
    case 'Pause':
      return forward([{ kind: 'pause' }]);
    case 'StopOff':
      // Not `/Stop`: on the player it ends an AirPlay session for good, so a stop from Loxone
      // could never be undone from Loxone. A pause silences the room and leaves the session for
      // play to resume.
      return forward([{ kind: 'pause' }], ['stop is sent as a pause, so play can resume the session']);
    case 'Position':
      return forward([{ kind: 'seek', seconds: intent.posSeconds }]);
    case 'QueueStep':
      return forward([{ kind: intent.delta > 0 ? 'next' : 'previous' }]);
    case 'Shuffle': {
      const enabled = intent.enabled ?? (status.shuffle === null ? null : !status.shuffle);
      if (enabled === null) {
        return { action: 'consume', reason: 'unknown-state', detail: 'shuffle toggle, shuffle not reported' };
      }
      return forward([{ kind: 'shuffle', enabled }]);
    }
    case 'Repeat': {
      const mode = intent.value === null ? (status.repeat === null ? null : REPEAT_CYCLE[status.repeat]) : REPEAT_FROM_SONN[intent.value];
      if (!mode) {
        return intent.value === null
          ? { action: 'consume', reason: 'unknown-state', detail: 'repeat toggle, repeat not reported' }
          : { action: 'consume', reason: 'invalid-payload', detail: `repeat value ${intent.value}` };
      }
      return forward([{ kind: 'repeat', mode }]);
    }
    case 'Mute': {
      // A remote's mute key is a toggle. BluOS is never sent one; it is resolved here against
      // the latest reading, which the long poll keeps within about a second of the player.
      const muted = intent.muted ?? !status.volume.muted;
      return forward([{ kind: 'mute', muted }]);
    }
    case 'Volume':
      return routeVolume(intent.volume, status, input.volumeStepPercent, input.owner);
  }
}

function routeVolume(
  volume: { command: string; parsed: number; isRelative: boolean },
  status: BluOsStatus,
  volumeStepPercent: number | undefined,
  owner: BluOsOwner,
): BluOsZoneCommandDecision {
  const step = typeof volumeStepPercent === 'number' && volumeStepPercent > 0 ? volumeStepPercent : null;
  if (!volume.isRelative) {
    const target = step ? Math.round(volume.parsed / step) * step : volume.parsed;
    return forward([{ kind: 'volume', percent: target }]);
  }
  // A step is sent as a step: the planner applies it to the level the player reports (the level
  // it comes back to while muted), caps it at the maximum and never lets "up" lower a level set
  // higher elsewhere. The grid only adjusts how far it goes, as `handleVolume` does.
  const base = status.volume.muted ? status.volume.unmutedPercent : status.volume.percent;
  let delta = volume.parsed;
  if (step && base !== null && delta !== 0) {
    const target = base + delta;
    delta = (delta > 0 ? Math.ceil(target / step) * step : Math.floor(target / step) * step) - base;
  }
  const intents: BluOsCommand[] = [{ kind: 'volumeStep', deltaPercent: delta }];
  const notes: string[] = [];
  // A real Loxone Audioserver starts a paused zone on a volume step, and the app's volume buttons
  // and a T5 single click rely on it (#381). On the player that is a resume of its own paused
  // session. Only the client-facing `volume`, never `volume_set`. On sonn's own stream (paused, or
  // at rest after sonn's stop) a step only moves the level: the zone hands volume to this
  // controller while sonn has a session, so sonn's music is not started by it here.
  if (volume.command === 'volume' && status.playback === 'paused' && owner !== 'sonn') {
    intents.push({ kind: 'resume' });
    notes.push('a volume step resumes a paused player, as on a Loxone Audioserver');
  }
  return forward(intents, notes);
}

function forward(intents: BluOsCommand[], notes: string[] = []): BluOsZoneCommandDecision {
  return { action: 'forward', intents, notes };
}
