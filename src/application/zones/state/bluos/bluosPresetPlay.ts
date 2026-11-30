import { bluOsZonePlayback, parseBluOsPresetAudiopath, type BluOsZonePlayback } from '@/shared/bluos/bluosOwnStream';

export type BluOsPresetPlayResult = { played: true } | { played: false; reason: string };

export type BluOsPresetPlayContext = {
  /** The zone follows a group leader's stream: grouping with a BluOS player is not handled yet. */
  followsLeader: boolean;
  /** Injected for tests; defaults to the controllers' registry. */
  playbackFor?: (zoneId: number) => BluOsZonePlayback | null;
};

/**
 * A BluOS player's preset chosen in sonn's radio menu: the player plays it
 * itself, so it never enters sonn's queue or audio engine. Returns null when `uri` names no preset,
 * and sonn plays it as usual.
 *
 * A preset plays on the zone whose player holds it, alone (not in a group), with commands live.
 * Anything else is refused: the reason goes to the log, and the zone shows a playback error.
 */
export async function playBluOsPreset(zoneId: number, uri: string, context: BluOsPresetPlayContext): Promise<BluOsPresetPlayResult | null> {
  const target = parseBluOsPresetAudiopath(uri);
  if (!target) {
    return null;
  }
  if (target.zoneId !== zoneId) {
    return { played: false, reason: "This preset is another room's BluOS player's" };
  }
  if (context.followsLeader) {
    return { played: false, reason: 'BluOS presets do not play in a group yet' };
  }
  const playback = (context.playbackFor ?? bluOsZonePlayback)(zoneId);
  if (!playback || !playback.acceptsPlayback()) {
    return { played: false, reason: 'BluOS player unavailable' };
  }
  try {
    await playback.playPreset(target.presetId);
    return { played: true };
  } catch (error) {
    return { played: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
