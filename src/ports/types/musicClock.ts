import type { Readable } from 'node:stream';

/** One that has not said when it plays for this long has stopped. */
const GONE_MS = 3000;

/**
 * When the music of one engine session sounds, shared by the outputs of different kinds that play it. Each kind keeps
 * its own rooms in step; the one that plays already says which part of the music sounds when, and the others keep to
 * that. With one kind of output nobody follows, and nothing changes for it.
 */
export class MusicClock {
  private leader: object | null = null;
  private position = 0;
  private at = 0;
  private saidAt = 0;
  private followedAt = -Infinity;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** `who` has the music at `position` seconds sound at `at`, on `performance.now()`. No effect while another leads. */
  public lead(who: object, position: number, at: number): void {
    if (this.isLedByOther(who)) return;
    this.leader = who;
    this.position = position;
    this.at = at;
    this.saidAt = this.now();
  }

  /** When the music at `position` seconds has to sound for `who`; null when it decides that itself. */
  public momentOf(who: object, position: number): number | null {
    if (!this.isLedByOther(who)) return null;
    this.followedAt = this.now();
    return this.at + (position - this.position) * 1000;
  }

  /** Whether another output keeps to this one. */
  public get isFollowed(): boolean {
    return this.now() - this.followedAt < GONE_MS;
  }

  /** `who` pauses or stops; the next to play leads. */
  public leave(who: object): void {
    if (this.leader === who) this.leader = null;
  }

  private isLedByOther(who: object): boolean {
    return this.leader !== null && this.leader !== who && this.now() - this.saidAt < GONE_MS;
  }
}

/** Where in the music of a session a stream of it begins, in seconds. */
export type MusicPlace = { clock: MusicClock; start: number };

const places = new WeakMap<Readable, MusicPlace>();

export const setPlaceOf = (stream: Readable, place: MusicPlace): void => void places.set(stream, place);
export const placeOf = (stream: Readable): MusicPlace | null => places.get(stream) ?? null;
