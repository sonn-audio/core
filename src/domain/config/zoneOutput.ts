import type { ZoneConfig, ZoneTransportConfig } from '@/domain/config/types';

/**
 * The zone's primary output: `output`, or the first of the older `transports` list; null when the
 * zone names none.
 */
export function primaryZoneOutput(zone: Pick<ZoneConfig, 'output' | 'transports'>): ZoneTransportConfig | null {
  if (zone.output && typeof zone.output === 'object') {
    return zone.output;
  }
  const first = Array.isArray(zone.transports) ? zone.transports[0] : undefined;
  return first && typeof first === 'object' ? first : null;
}
