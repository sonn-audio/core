import type { InputStartDecision } from '@/application/zones/playback/types';
import { resolveAirplayInputStart } from '@/application/zones/playback/providerHandlers/airplay';
import { resolveSpotifyInputStart } from '@/application/zones/playback/providerHandlers/spotify';
import { resolveMusicAssistantInputStart } from '@/application/zones/playback/providerHandlers/musicAssistant';
import { resolveLineInInputStart } from '@/application/zones/playback/providerHandlers/linein';
import { resolveDlnaInputStart } from '@/application/zones/playback/providerHandlers/dlna';
import { resolveBluetoothInputStart } from '@/application/zones/playback/providerHandlers/bluetooth';

export function resolveInputStartDecision(label: string): InputStartDecision | null {
  const normalized = label.toLowerCase();
  switch (normalized) {
    case 'airplay':
      return resolveAirplayInputStart();
    case 'spotify':
      return resolveSpotifyInputStart();
    case 'musicassistant':
      return resolveMusicAssistantInputStart();
    case 'linein':
      return resolveLineInInputStart();
    case 'dlna':
      return resolveDlnaInputStart();
    case 'bluetooth':
      return resolveBluetoothInputStart();
    case 'beolink':
      // The B&O product decides what plays; the room goes along.
      return { mode: 'beolink', queueAuthority: 'local' };
    default:
      return null;
  }
}
