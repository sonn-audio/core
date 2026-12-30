import { slugFromBridgeId } from '@/domain/media/serviceIdentity';
import { bridgeIdForAudiopath } from '@/domain/zones/bridgeIdentity';

const DEFAULT_USER_ID = 'musicassistant';
const PREFIX = 'spotify@';

/** The bridge ids of the enabled Music Assistant servers, in config order; never empty. */
let userIds: readonly string[] = [DEFAULT_USER_ID];

export function setMusicAssistantProviderIds(providerIds: readonly string[]): void {
  const ids = providerIds
    .map((id) => id.trim())
    .map((id) => (id.toLowerCase().startsWith(PREFIX) ? id.slice(PREFIX.length) : id))
    .filter(Boolean);
  userIds = ids.length ? ids : [DEFAULT_USER_ID];
}

/** The server an audiopath belongs to, or the first one when it names none. */
export function getMusicAssistantUserId(audiopath?: string | null): string {
  return bridgeIdForAudiopath(audiopath, 'musicassistant', userIds) ?? userIds[0] ?? DEFAULT_USER_ID;
}

/** What opens the path up to its kind: another path with it belongs to the same server. */
export function getMusicAssistantPrefix(audiopath: string): string {
  const [service, account] = audiopath.split(':');
  const slug = slugFromBridgeId(getMusicAssistantUserId(audiopath), 'musicassistant');
  if (account && account === slug) {
    return `${service}:${account}`;
  }
  return service || `${PREFIX}${getMusicAssistantUserId(audiopath)}`;
}

/** Whether a path carries the Loxone name of one of the servers, whatever its bridge id looks like. */
export function namesMusicAssistantServer(audiopath: string): boolean {
  const lower = audiopath.toLowerCase();
  return userIds.some((id) => {
    const user = id.toLowerCase();
    return lower.startsWith(`${PREFIX}${user}`) || lower.startsWith(`musicassistant@${user}`);
  });
}
