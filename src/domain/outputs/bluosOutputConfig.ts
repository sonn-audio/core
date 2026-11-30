import type { ZoneConfig } from '@/domain/config/types';

/**
 * The `bluos` output's settings, read once for both halves of a BluOS zone: the output (which
 * holds them) and the state controller (which follows the player and sends it the zone's commands).
 *
 * Read defensively, as every output reads its config: the stored values are strings or numbers
 * depending on how they were entered. Anything that cannot be read falls back to the safe side —
 * an unknown command mode is `disabled`, an unreadable maximum volume is ignored in favour of the
 * zone's own — and is named in `problems` so that it can be logged once.
 */

export const BLUOS_OUTPUT_ID = 'bluos';
export const BLUOS_STATE_CONTROLLER_ID = 'bluos';

/**
 * Whether the zone's commands reach the player.
 *
 * - `disabled` (the default): the zone shows what the player does and sends it nothing.
 * - `dry-run`: every request the zone would send is logged, and not sent.
 * - `live`: requests are sent.
 */
export type BluOsCommandModeSetting = 'disabled' | 'dry-run' | 'live';

export type BluOsOutputSettings = {
  host: string;
  /** Absent: the API's default port (11000). */
  port?: number;
  /** The highest level, in percent, sonn sets on the player; null when the output sets none. */
  maxVolumePercent: number | null;
  commandMode: BluOsCommandModeSetting;
  /** Values that were present and could not be used, for the log. */
  problems: string[];
};

const COMMAND_MODES: ReadonlySet<string> = new Set(['disabled', 'dry-run', 'live']);

/** The zone's primary output, when it is a `bluos` one; null otherwise. */
export function bluOsOutputEntry(zone: ZoneConfig): Record<string, unknown> | null {
  const entry =
    zone.output && typeof zone.output === 'object'
      ? zone.output
      : Array.isArray(zone.transports) && zone.transports[0] && typeof zone.transports[0] === 'object'
        ? zone.transports[0]
        : null;
  if (!entry) return null;
  const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
  return id === BLUOS_OUTPUT_ID ? (entry as Record<string, unknown>) : null;
}

/** The zone's BluOS settings; null when its output is not `bluos` or names no host. */
export function readBluOsOutputSettings(zone: ZoneConfig): BluOsOutputSettings | null {
  const entry = bluOsOutputEntry(zone);
  if (!entry) return null;
  const host = typeof entry.host === 'string' ? entry.host.trim() : '';
  if (!host) return null;

  const problems: string[] = [];
  const port = readInteger(entry.port);
  let resolvedPort: number | undefined;
  if (port === undefined) {
    resolvedPort = undefined;
  } else if (port !== null && port >= 1 && port <= 65535) {
    resolvedPort = port;
  } else {
    problems.push('port');
  }

  const maxVolume = readInteger(entry.maxVolume);
  let maxVolumePercent: number | null = null;
  if (maxVolume !== undefined) {
    // 0 is "not set", as the zone's own `volumes.maxVolume` reads it: a maximum of 0 would only
    // ever silence the room.
    if (maxVolume !== null && maxVolume >= 1 && maxVolume <= 100) {
      maxVolumePercent = maxVolume;
    } else if (maxVolume !== 0) {
      problems.push('maxVolume');
    }
  }

  const rawMode = typeof entry.commands === 'string' ? entry.commands.trim().toLowerCase() : '';
  let commandMode: BluOsCommandModeSetting = 'disabled';
  if (rawMode) {
    if (COMMAND_MODES.has(rawMode)) {
      commandMode = rawMode as BluOsCommandModeSetting;
    } else {
      problems.push('commands');
    }
  } else if (entry.commands !== undefined && entry.commands !== null && entry.commands !== '') {
    problems.push('commands');
  }

  return { host, ...(resolvedPort !== undefined ? { port: resolvedPort } : {}), maxVolumePercent, commandMode, problems };
}

/**
 * The highest level sonn may set on the player: the lower of the output's own maximum and the
 * zone's (`volumes.maxVolume`, where a value of 0 or less means "not set", as `clampVolumeForZone`
 * reads it). 100 when neither sets one.
 */
export function bluOsMaxVolumePercent(zone: ZoneConfig, settings: Pick<BluOsOutputSettings, 'maxVolumePercent'>): number {
  const zoneMax = typeof zone.volumes?.maxVolume === 'number' && zone.volumes.maxVolume > 0 ? Math.min(100, zone.volumes.maxVolume) : 100;
  return settings.maxVolumePercent === null ? zoneMax : Math.min(zoneMax, settings.maxVolumePercent);
}

/** undefined when absent or blank; null when present but not a whole number. */
function readInteger(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return /^-?\d+$/.test(trimmed) ? Number(trimmed) : null;
  }
  return null;
}
