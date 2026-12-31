import type { AudioServerConfig, ZoneConfig } from '@/domain/config/types';

/** Who says which rooms there are: the admin here, the Miniserver, or Home Assistant. */
export type RoomOwner = 'sonn' | 'loxone' | 'homeassistant';

export function roomOwner(config: AudioServerConfig): RoomOwner {
  if (config.system?.audioserver?.loxoneEnabled === true) return 'loxone';
  const home = config.system?.homeAssistant;
  return home?.enabled === true && home.playersOnly !== true ? 'homeassistant' : 'sonn';
}

/** As many rooms as Loxone's AudioServer can have. */
export const MAX_ROOMS = 24;

/** Lowest free zone id in the config range (1..8999); 9000+ is reserved for browser zones. */
export function nextZoneId(zones: ZoneConfig[]): number {
  const used = new Set(zones.map((z) => z.id));
  let id = 1;
  while (used.has(id) && id < 9000) id += 1;
  return id;
}
