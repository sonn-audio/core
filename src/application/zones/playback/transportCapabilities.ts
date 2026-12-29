import type { QueueAuthority, ZoneContext } from '@/application/zones/internal/zoneTypes';
import { isQueueDrivenInput } from '@/application/zones/playback/guards';

/**
 * What the transport controls of a zone will actually do right now.
 *
 * Not a setting and not a promise about the source — a reading of `commandHandlers.ts`. Each
 * flag is false exactly where the handler for that command returns without doing anything, so
 * a client can grey out a button instead of offering one that is ignored. Keep the two in
 * step: a handler that learns to forward a command to a new input makes a flag here true.
 */
export type ZoneTransportCapabilities = {
  /** Next and previous. */
  skip: boolean;
  /** Jumping to a position in the track. */
  seek: boolean;
  shuffle: boolean;
  repeat: boolean;
};

export function zoneTransportCapabilities(
  zone: { inputMode: ZoneContext['inputMode']; queue: { authority?: QueueAuthority | null } },
  isLocalQueueAuthority: (authority: QueueAuthority | undefined | null) => boolean,
): ZoneTransportCapabilities {
  const mode = zone.inputMode;
  const queueDriven = isQueueDrivenInput(mode);
  const ownQueue = queueDriven && isLocalQueueAuthority(zone.queue.authority);
  return {
    // `handleQueueStep`: a line-in passes the step to its device, AirPlay, BeoLink and Music Assistant
    // to their sender, Spotify Connect to the app; a queue of our own is stepped here. Any
    // other input — Bluetooth, DLNA, a mixed group — has nobody to pass it to.
    skip:
      mode === 'linein' ||
      mode === 'airplay' ||
      mode === 'beolink' ||
      mode === 'musicassistant' ||
      ownQueue ||
      (queueDriven && mode === 'spotify'),
    // `handlePosition`: only a queue-driven input is ever repositioned.
    seek: queueDriven,
    // `handleShuffle` / `handleRepeat` reorder and loop the queue we hold. When someone else
    // decides what plays next, that queue is a mirror and reordering it changes nothing.
    shuffle: ownQueue,
    repeat: ownQueue,
  };
}
