import type { BluOsStatus } from '@/shared/bluos/bluosStatus';
import type { BluOsOwner } from '@/application/zones/state/bluos/bluosOwnership';

export type BluOsOwnStreamTimings = {
  /** How long `/Play?url=` has to show up in a reading before the play is given up. */
  playConfirmMs: number;
  /**
   * After sonn's own `/Play?url=` or `/Stop`, readings that are not sonn's stream follow from that
   * command (the previous source still reported, the play queue shown after a stop): not a takeover.
   */
  ownCommandGraceMs: number;
  /** How long the player may stay on sonn's stream with no sonn session before it is stopped. */
  orphanGraceMs: number;
  /**
   * sonn was asked to play while the player plays something of its own: for this long at most, until
   * sonn's stream reaches the player, the zone shows what sonn starts rather than the player's
   * previous source (seen live: the previous radio came back for a second over a Spotify track).
   */
  handOverHoldMs: number;
};

export const BLUOS_OWN_STREAM_TIMINGS: BluOsOwnStreamTimings = {
  playConfirmMs: 10_000,
  ownCommandGraceMs: 8_000,
  orphanGraceMs: 5_000,
  handOverHoldMs: 10_000,
};

/** A `/Play?url=` of sonn's, from the moment it goes out. */
export type BluOsOwnPlay = { url: string; sentAt: number };

/**
 * What the controller keeps about sonn's own stream on the player: its last play and stop, the rest
 * after a stop, an orphaned stream and a hand-over. Every answer is given for a moment `now`; nothing
 * here sends anything or reads the clock.
 */
export class BluOsOwnStreamState {
  /** sonn's last `/Play?url=`, until a reading shows it or the grace runs out. */
  private play: BluOsOwnPlay | null = null;
  private stopAt: number | null = null;
  /**
   * sonn stopped its own stream and the player has played nothing since. A stopped player then shows
   * its play queue, which is not what the zone is: the zone stays sonn's, at rest, until the
   * player plays something of its own.
   */
  private resting = false;
  private orphanSince: number | null = null;
  private orphanStopSent = false;
  /** Whether sonn's own session (or a play request) was there at the last look. */
  private sessionSeen = false;
  /** When sonn's play began while the player showed a source of its own; null when not handing over. */
  private handOverSince: number | null = null;

  constructor(private readonly timings: BluOsOwnStreamTimings) {}

  /** `/Play?url=` about to go out: marked first, since the reading that shows it can come before the reply. */
  public markPlay(url: string, now: number): BluOsOwnPlay {
    const play = { url, sentAt: now };
    this.play = play;
    this.stopAt = null;
    this.resting = false;
    return play;
  }

  /** The marked play did not go out after all. */
  public playNotSent(play: BluOsOwnPlay): void {
    if (this.play === play) this.play = null;
  }

  /** sonn's play of `url` is over with, shown or not. */
  public playSettled(url: string): void {
    if (this.play?.url === url) this.play = null;
  }

  /** Whether `url` was just sent and is not shown yet. */
  public isPlaying(url: string): boolean {
    return this.play?.url === url;
  }

  /** The player is asked to play something of its own: whatever sonn had pending is dropped. */
  public clear(): void {
    this.play = null;
    this.stopAt = null;
    this.resting = false;
  }

  /** `/Stop` about to go out, marked like a play; the mark goes back to `stopNotSent`. */
  public markStop(now: number): number {
    this.play = null;
    this.stopAt = now;
    this.resting = true;
    return now;
  }

  public stopNotSent(stopAt: number): void {
    if (this.stopAt === stopAt) {
      this.stopAt = null;
      this.resting = false;
    }
  }

  /** sonn stopped its stream and nothing was played since: a second stop has nothing to do. */
  public isStopped(): boolean {
    return this.resting && this.play === null;
  }

  /** The player stopped after sonn's own stop, and nothing of its own has played since. */
  public isAtRest(status: BluOsStatus): boolean {
    return this.resting && status.playback === 'stopped';
  }

  /** A reading came in, `owner` being who has the player by it. */
  public onReading(status: BluOsStatus, owner: BluOsOwner, now: number): void {
    if (this.play && (status.streamUrl === this.play.url || now - this.play.sentAt >= this.timings.ownCommandGraceMs)) {
      this.play = null;
    }
    if (this.resting && status.playback !== 'stopped' && owner !== 'sonn') {
      // The player plays something of its own: the zone follows it again.
      this.resting = false;
    }
  }

  /** Just after sonn's own `/Play?url=`, before the player reports it. */
  public followsOwnPlay(now: number): boolean {
    return this.play !== null && now - this.play.sentAt < this.timings.ownCommandGraceMs;
  }

  /** Readings that are not sonn's stream follow from sonn's own play or stop for a short while. */
  public followsOwnCommand(now: number): boolean {
    return this.followsOwnPlay(now) || (this.stopAt !== null && now - this.stopAt < this.timings.ownCommandGraceMs);
  }

  /**
   * Whether an orphaned stream is to be stopped now: the player has been on sonn's stream with no
   * session of sonn's behind it for the grace, and no stop was sent for it yet. True once.
   */
  public orphanStopDue(onOwnStream: boolean, hasOwnSession: boolean, now: number): boolean {
    if (!onOwnStream || this.play !== null || hasOwnSession) {
      this.orphanSince = null;
      this.orphanStopSent = false;
      return false;
    }
    this.orphanSince ??= now;
    if (this.orphanStopSent || now - this.orphanSince < this.timings.orphanGraceMs) return false;
    this.orphanStopSent = true;
    return true;
  }

  /**
   * sonn was asked to play while the player played a source of its own, and its stream has not
   * reached the player yet: sonn's start is what the zone shows (`handOverHoldMs` at most). Only from
   * the moment sonn's session or play request appears; a player that leaves sonn's stream later is
   * a takeover, not a hand-over.
   */
  public handingOver(hasOwnSession: boolean, onOwnStream: boolean, now: number): boolean {
    if (!hasOwnSession) {
      this.sessionSeen = false;
      this.handOverSince = null;
      return false;
    }
    if (!this.sessionSeen) {
      this.sessionSeen = true;
      this.handOverSince = now;
    }
    // Ends once the player is on sonn's stream (at once, when it already was), or after the hold.
    if (this.handOverSince !== null && (onOwnStream || now - this.handOverSince >= this.timings.handOverHoldMs)) {
      this.handOverSince = null;
    }
    return this.handOverSince !== null;
  }
}
