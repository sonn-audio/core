import type { ExternalTakeover } from '@/application/zones/state/StateController';
import { isIdle, type BluOsStatus } from '@/shared/bluos/bluosStatus';

/**
 * Who has the BluOS player right now, as far as this zone is concerned.
 *
 * Derived from the player's last `/Status` alone, every time it is needed. There is no stored
 * state machine to fall out of step with the player: the player is the authority on what it is
 * playing, and sonn's own side (a local session) is already known to the zone manager, which
 * routes commands on it before the controller is asked (`authorityPolicies.ts`).
 *
 * - `offline`  no current reading: not read yet, or the player stopped answering.
 * - `idle`     nothing loaded (stopped, no service, no title; see `isIdle`).
 * - `external` the player plays, pauses or holds something of its own — the BluOS app, AirPlay,
 *              Spotify/TIDAL Connect, an input, a preset. sonn must never replace it.
 * - `sonn`     the player plays sonn's own stream (`/Play?url=` from the `bluos` output), as told
 *              by `isOwnStream`; without it nothing is recognised as ours.
 *
 * See `docs/bluos.md`.
 */
export type BluOsOwner = 'offline' | 'idle' | 'external' | 'sonn';

export type BluOsOwnershipOptions = {
  /**
   * Whether what the player plays is sonn's own stream. Absent when sonn's stream cannot be
   * recognised (no stream address): then nothing the player plays is taken for ours, which is the
   * safe reading.
   */
  isOwnStream?: (status: BluOsStatus) => boolean;
};

export function deriveBluOsOwner(status: BluOsStatus | null, options: BluOsOwnershipOptions = {}): BluOsOwner {
  if (!status) {
    return 'offline';
  }
  if (isIdle(status)) {
    return 'idle';
  }
  if (options.isOwnStream?.(status) === true) {
    return 'sonn';
  }
  return 'external';
}

/**
 * The player left sonn's stream for a source of its own: the zone has to give it up, as it does
 * for Sonos (`ExternalStateRouter.onExternalTakeover`), so that sonn's next track does not take
 * the player back. Only a move from `sonn` to `external` is one; nothing else hands anything over.
 * `previous` is who had the player at the last reading that showed something on it: a reboot or a
 * stop in between (`offline`, `idle`) does not make AirPlay afterwards any less of a takeover.
 *
 * `mediaUrl` names the BluOS service rather than carrying the player's stream URL: the router
 * logs it, and a service URL can hold account or partner identifiers.
 */
export function detectBluOsTakeover(previous: BluOsOwner, next: BluOsOwner, status: BluOsStatus | null): ExternalTakeover | null {
  if (previous !== 'sonn' || next !== 'external' || !status) {
    return null;
  }
  const service = status.service.trim();
  return {
    mediaUrl: service ? `bluos:${service}` : 'bluos:',
    sourceName: status.serviceName.trim() || service || 'BluOS',
  };
}
