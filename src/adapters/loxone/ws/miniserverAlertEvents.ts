import { createLogger } from '@/shared/logging/logger';
import { AudioEventType } from '@/domain/zones/enums';
import type { ConnectionRegistry } from '@/adapters/loxone/ws/connectionRegistry';

/** The event types the Miniserver knows by name; any other it reads as "no event". */
const MINISERVER_EVENT_TYPES: Partial<Record<AudioEventType, string>> = {
  [AudioEventType.Bell]: 'bell',
  [AudioEventType.Buzzer]: 'buzzer',
  [AudioEventType.TTS]: 'tts',
  [AudioEventType.Alarm]: 'alarm',
  [AudioEventType.Fire]: 'firealarm',
};

/**
 * Tells the Miniserver which alert a zone is playing, as `event_event`.
 *
 * An Audio Player block that starts an alarm remembers it as its running event, and only a block
 * with a running event sends `audio/grouped/<type>/off/<zone>` when its input drops. On its next
 * cycle the block compares that event with the one the Audioserver reports for the player and
 * takes the Audioserver's word: with nothing reported the event was forgotten again, so the
 * input going to 0 sent nothing at all and a looped alarm never ended (#494, #115). Read from
 * the Miniserver firmware 17.3.11.12: `CControlObjectMusicPlayer::CheckStateChanges`,
 * `CheckStopEvent` and `CMultiMediaServer2::OnEventEvent`.
 *
 * The end is reported as well. The block keeps its other inputs locked while it has a running
 * event, and for a bell or an announcement nothing else ever clears it.
 */
export class MiniserverAlertEvents {
  private readonly log = createLogger('LoxoneHttp', 'AlertEvents');
  private readonly reported = new Map<number, string>();

  /** `registry` holds the Miniserver's own connections; the app has no use for this event. */
  constructor(private readonly registry: ConnectionRegistry) {}

  /** The alert `zoneId` plays now, or null when it plays none. Only a change is sent. */
  public report(zoneId: number, alert: AudioEventType | null): void {
    const type = alert != null ? MINISERVER_EVENT_TYPES[alert] : undefined;
    const previous = this.reported.get(zoneId);
    if (type === previous) {
      return;
    }
    if (type) {
      this.reported.set(zoneId, type);
    } else {
      this.reported.delete(zoneId);
    }
    const item = type
      ? { playerid: zoneId, mode: 'play', type }
      : { playerid: zoneId, mode: 'stop', type: previous };
    try {
      this.registry.broadcastMessage(JSON.stringify({ event_event: [item] }));
      this.log.debug('event_event sent', item);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('failed to send event_event', { zoneId, message });
    }
  }
}
