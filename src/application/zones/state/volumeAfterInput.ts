import type { ZoneState } from '@/domain/zones/zoneState';
import { AudioType } from '@/domain/zones/enums';

/** How long a speaker gets to leave its input; one that does not is still on the TV. */
const LEAVE_TIMEOUT_MS = 10_000;
/** How long after leaving it the speaker's own level is kept off: Sonos jumped within 0.2 s. */
const SETTLE_MS = 2_000;

/**
 * Keeps a room at its own volume as its speaker goes from an input of its own back to the music.
 *
 * A Sonos soundbar sets a level of its own the moment it leaves the TV, over the one just set on
 * it. Loxone sent volume 10 with the radio, the soundbar took that while still on TV, and jumped
 * to 25 as it joined its group again (#545). So what it reports in that moment is not taken for
 * the room's volume, and the room's volume is set on it again. The room's state says what that is,
 * so one set meanwhile counts too.
 */
export class VolumeAfterInput {
  private readonly rooms = new Map<number, { until: number; left: boolean }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The room's speaker, on an input of its own now, is about to be taken off it. */
  public expect(zoneId: number): void {
    this.rooms.set(zoneId, { until: this.now() + LEAVE_TIMEOUT_MS, left: false });
  }

  /**
   * What to take of a report of the speaker, and whether to set the room's volume on it again.
   * Several reports of one jump come in, so this holds for a while and not for the first only.
   */
  public onReport(
    zoneId: number,
    patch: Partial<ZoneState>,
    roomVolume: number,
  ): { patch: Partial<ZoneState>; setAgain: boolean } {
    const room = this.rooms.get(zoneId);
    if (!room) return { patch, setAgain: false };
    if (this.now() > room.until) {
      this.rooms.delete(zoneId);
      return { patch, setAgain: false };
    }
    if (!room.left && 'mode' in patch && patch.audiotype !== AudioType.LineIn) {
      room.left = true;
      room.until = this.now() + SETTLE_MS;
    }
    if (patch.volume === undefined || patch.volume === roomVolume) return { patch, setAgain: false };
    const rest = { ...patch };
    delete rest.volume;
    delete rest.muted;
    return { patch: rest, setAgain: room.left };
  }
}
