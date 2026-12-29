import type { ZoneConfig } from '@/domain/config/types';
import { beolinkOutputOf } from '@/domain/outputs/beolinkOutputConfig';
import { bluOsOutputEntry } from '@/domain/outputs/bluosOutputConfig';

export type ZoneStateControllerId = 'internal' | string;

const STATE_CONTROLLER_IDS = new Set(['internal', 'beolink', 'sonos', 'musicassistant', 'bluos']);

/** Outputs that bring a controller: the output holds the target's address, the controller follows it. */
export const OUTPUT_STATE_CONTROLLERS: Readonly<Record<string, string>> = {
  musicassistant: 'musicassistant',
  bluos: 'bluos',
  beolink: 'beolink',
};

/** Controllers that only work with the output that brings them. */
export const CONTROLLERS_OF_ONE_OUTPUT: ReadonlySet<string> = new Set(['musicassistant', 'bluos']);

/** The controller a configured name stands for, in any case or spacing (`ma` too); null for none. */
export function knownStateControllerId(raw: unknown): string | null {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s_-]+/g, '') : '';
  if (normalized === 'ma') return 'musicassistant';
  return STATE_CONTROLLER_IDS.has(normalized) ? normalized : null;
}

export function resolveZoneStateControllerId(zone: ZoneConfig): ZoneStateControllerId {
  // A BluOS output is only ever driven through its own controller, whatever the zone's state
  // setting says: without it the zone would neither follow the player nor keep sonn off it.
  if (bluOsOutputEntry(zone)) return 'bluos';
  // The level of a product on BeoLink is only told on the product's own interface.
  if (beolinkOutputOf(zone)) return 'beolink';
  const raw = typeof zone.state?.controller === 'string' ? zone.state.controller.trim().toLowerCase() : '';
  if (!raw) return 'internal';
  return knownStateControllerId(raw) ?? raw;
}

type StateControllerAuthorityPolicy = {
  ownsVolumeState?: boolean;
  /** The player keeps its own level when sonn starts playing on it: no start volume is applied. */
  keepsPlayerVolumeAtStart?: boolean;
  commandAuthorityWhenLocalSessionActive?: (command: string) => boolean;
  /**
   * What the player plays of its own carries its own station line, or none: sonn's radio name from
   * an earlier session of its own is not put on it (see `ExternalStateRouter`).
   */
  namesItsOwnSources?: boolean;
  /**
   * The controller tells the zone itself when the player goes to another source, and the zone's
   * session ends there. So while sonn's session plays, what the player says it is playing is sonn's
   * stream or the item it played before, and its title and cover are not put on the zone (see
   * `ExternalStateRouter`).
   */
  reportsItsTakeovers?: boolean;
};

const isVolumeCommand = (command: string): boolean => {
  const normalized = command.trim().toLowerCase();
  return normalized === 'volume' || normalized === 'volume_set';
};

const isVolumeOrMuteCommand = (command: string): boolean => isVolumeCommand(command) || command.trim().toLowerCase() === 'mute';

// Per-controller authority hints. The state controller itself is the source of
// truth for what the speaker is doing; these flags only govern command routing
// and volume ownership. Patch filtering used to live here too, but that was an
// overcorrection — it silenced legitimate external updates (e.g. AirPlay
// commandeering an MA-fed Sonos) along with the time-jitter it was meant to
// suppress. Time/duration suppression is now a narrow rule in ExternalStateRouter.
const CONTROLLER_AUTHORITY_POLICIES: Record<string, StateControllerAuthorityPolicy> = {
  beolink: {
    ownsVolumeState: true,
    commandAuthorityWhenLocalSessionActive: isVolumeCommand,
  },
  musicassistant: {
    ownsVolumeState: true,
    commandAuthorityWhenLocalSessionActive: () => true,
  },
  sonos: {
    // The speaker keeps its own level and the controller reports it (#447), so a restart or a
    // configuration reload has no level to push: pushing the default there put every Sonos
    // speaker in the house at another volume, at 0 while -1 still read as a level (#458).
    ownsVolumeState: true,
    reportsItsTakeovers: true,
  },
  // The player's volume is the player's: sonn never pushes a default level to it at start, on a
  // configuration change or when it starts its own stream there, and volume and mute go
  // to the player whoever is playing — sonn's stream itself stays at full scale.
  bluos: {
    ownsVolumeState: true,
    keepsPlayerVolumeAtStart: true,
    commandAuthorityWhenLocalSessionActive: isVolumeOrMuteCommand,
    namesItsOwnSources: true,
  },
};

export function stateControllerNamesItsOwnSources(controllerId: string): boolean {
  return CONTROLLER_AUTHORITY_POLICIES[controllerId]?.namesItsOwnSources === true;
}

export function stateControllerReportsItsTakeovers(controllerId: string): boolean {
  return CONTROLLER_AUTHORITY_POLICIES[controllerId]?.reportsItsTakeovers === true;
}

export function shouldUseStateControllerForCommand(
  controllerId: string,
  hasActiveLocalSession: boolean,
  command: string,
): boolean {
  if (controllerId === 'internal') return false;
  if (!hasActiveLocalSession) return true;
  const policy = CONTROLLER_AUTHORITY_POLICIES[controllerId];
  return policy?.commandAuthorityWhenLocalSessionActive?.(command) === true;
}

/** True when a fresh start of sonn's playback must leave the player's level as it is. */
export function keepsPlayerVolumeAtStart(controllerId: string): boolean {
  if (controllerId === 'internal') return false;
  return CONTROLLER_AUTHORITY_POLICIES[controllerId]?.keepsPlayerVolumeAtStart === true;
}

export function isVolumeOwnedByStateController(controllerId: string): boolean {
  if (controllerId === 'internal') return false;
  const policy = CONTROLLER_AUTHORITY_POLICIES[controllerId];
  return policy?.ownsVolumeState === true;
}

/**
 * The speaker system whose own source a zone plays, or null when what plays is this server's.
 *
 * A zone with a state controller follows a speaker that can play by itself: a television on one of
 * its inputs, a Sonos started from its own app. The zone then plays or holds a pause with nothing
 * of this server's behind it: no session in the engine and no input of its own. Everything else a
 * zone with such a controller does is this server playing on that speaker.
 *
 * A queue that ran out leaves the zone on its queue input until something else is played, so that
 * input alone does not say the queue plays. What it plays has a path; a source the speaker named has
 * replaced that path, with none where the speaker has none to give.
 */
export function speakerSourceSystem(zone: {
  controllerId: ZoneStateControllerId;
  mode: string | undefined;
  hasSession: boolean;
  input: string | null | undefined;
  audiopath: string | undefined;
}): string | null {
  if (zone.controllerId === 'internal') return null;
  if (zone.mode !== 'play' && zone.mode !== 'pause') return null;
  if (zone.hasSession) return null;
  const queueRanOut = zone.input === 'queue' && !zone.audiopath?.trim();
  if (zone.input && !queueRanOut) return null;
  return zone.controllerId;
}
