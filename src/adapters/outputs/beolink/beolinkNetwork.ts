import { Beolink, type Playback, type PlaybackOptions, type RoomOptions } from '@sonn-audio/node-beolink';
import type { BeolinkSession } from '@/adapters/outputs/beolink/beolinkSession';
import { listenAlong, type ListeningRoom } from '@/adapters/outputs/beolink/beolinkListener';
import type { HeardSource } from '@/ports/types/heardSource';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { SessionKey } from '@/ports/types/SessionKey';
import { roomSerial } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';

/** How long the products get to make themselves known, and their clock to be measured. */
const FIND_TIMEOUT_MS = 12_000;
/** How long a place stays registered after its output went. */
const LEAVE_AFTER_MS = 30_000;

/** How long music waits for a place on the network that is still being cleared. */
const PLACE_TIMEOUT_MS = 10_000;
/** Every place has this name: it belongs to the music it is taken for, not to a room. */
const NAME = 'Sonn';
/** What a place offers the products. A television only plays along with one that offers something. */
const SOURCE_NAME = 'Music';

/** The part of a library room used here. */
export type BeolinkRoom = ListeningRoom & {
  readonly jid: string;
  register(): Promise<void>;
  unregister(): Promise<void>;
  play(options?: PlaybackOptions): Promise<BeolinkPlayback>;
};
export type BeolinkPlayback = Pick<Playback, 'invite' | 'dismiss' | 'write' | 'nowPlaying' | 'stop' | 'on'>;

/** The part of the library used here; injectable for tests. */
export type BeolinkLink = {
  start(): Promise<void>;
  stop(): Promise<void>;
  addRoom(product: { name: string; serial: string }, options?: RoomOptions): BeolinkRoom;
  removeRoom(room: BeolinkRoom): Promise<void>;
  addressOf(jid: string): string | undefined;
  readonly clock: { readonly state: unknown };
};

/** Keeps a place for an output, for as long as there is one. */
export type BeolinkLease = { release(): void };

/** A place on the network that some music has to itself. */
export type BeolinkPlace = { readonly room: BeolinkRoom; release(): void };

type Entry = {
  serial: string;
  leases: Set<BeolinkLease>;
  taken: boolean;
  room: BeolinkRoom | null;
  ready: Promise<BeolinkRoom> | null;
  leaving: NodeJS.Timeout | null;
};

const until = async (done: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
};

/**
 * This server on the BeoLink network, shared by the rooms that play there: the ports and the clock
 * exist once for an address. Nothing is opened until a room has a BeoLink output.
 *
 * To the products, music comes from a product that plays it, and a product plays one thing at a time. So there is
 * a place for every room with such an output, which is always enough, and music takes a free one when it starts.
 * No place belongs to a room: rooms join and leave the music while it plays. The places are entered in the
 * configuration the B&O products share, and taken out when there are more than rooms. A server that merely
 * stops leaves them in: it comes back.
 */
export class BeolinkNetwork {
  private readonly log = createLogger('Output', 'BeoLink');
  private readonly entries = new Map<number, Entry>();
  private link: BeolinkLink | null = null;
  private starting: Promise<BeolinkLink> | null = null;
  private stopped = false;
  /** The music that plays on the network, by its key. */
  public readonly sessions = new Map<SessionKey, BeolinkSession>();

  constructor(
    private readonly config: Pick<ConfigPort, 'getSystemConfig'>,
    private readonly createLink: (address: string) => BeolinkLink = (address) => new Beolink({ address }) as unknown as BeolinkLink,
    private readonly timing = { findMs: FIND_TIMEOUT_MS, leaveMs: LEAVE_AFTER_MS },
  ) {}

  public open(zoneId: number): BeolinkLease {
    // The server restarts its services without a new process.
    this.stopped = false;
    let entry = this.entries.get(zoneId);
    if (!entry) {
      const taken = new Set([...this.entries.values()].map((other) => other.serial));
      const { uuid, macId } = this.config.getSystemConfig().audioserver;
      entry = { serial: roomSerial(macId || uuid, zoneId, taken), leases: new Set(), taken: false, room: null, ready: null, leaving: null };
      this.entries.set(zoneId, entry);
    }
    const held = entry;
    if (held.leaving) clearTimeout(held.leaving);
    held.leaving = null;
    const lease: BeolinkLease = {
      release: () => {
        if (held.leases.delete(lease)) this.clearAway(zoneId, held);
      },
    };
    held.leases.add(lease);
    // Ahead of the first play: the clock of the products takes a few seconds to measure.
    this.ready(held).catch((err: unknown) => {
      this.log.warn('BeoLink place not ready; tried again when music starts', { zoneId, message: message(err) });
    });
    return lease;
  }

  /** A place for music that starts, the one kept for `zoneId` when it is free. */
  public async take(zoneId: number): Promise<BeolinkPlace> {
    const free = (): [number, Entry] | undefined => {
      const all = [...this.entries].filter(([, { taken, leaving }]) => !taken && !leaving);
      return all.find(([id]) => id === zoneId) ?? all[0];
    };
    if (!(await until(() => free() !== undefined, PLACE_TIMEOUT_MS))) throw new Error('every place on the network is taken');
    const [id, entry] = free()!;
    entry.taken = true;
    const release = (): void => {
      if (!entry.taken) return;
      entry.taken = false;
      this.clearAway(id, entry);
    };
    try {
      return { room: await this.ready(entry), release };
    } catch (err) {
      release();
      throw err;
    }
  }

  /** Where a product is now, or undefined when the network has not named it. */
  public addressOf(jid: string): string | undefined {
    return this.link?.addressOf(jid);
  }

  /** Whether a product plays our music, at the level of its room. */
  public hasRoomLevel(jid: string): boolean {
    return [...this.sessions.values()].some((session) => session.hasRoomLevel(jid));
  }

  /** A product says its level, before it has that of its room. */
  public saysLevel(jid: string, level: number): void {
    for (const session of this.sessions.values()) session.saysLevel(jid, level);
  }

  /** The sound of a source a product plays. It takes a place, as music of our own does: the one kept for the room is free. */
  public async listenAlong(zoneId: number, jid: string, source: string, onEnd: () => void): Promise<HeardSource> {
    await this.reach(jid);
    const place = await this.take(zoneId);
    try {
      const { playbackSource, stop } = await listenAlong(place.room, jid, source, () => {
        place.release();
        onEnd();
      });
      return { playbackSource, stop: () => stop().finally(() => place.release()) };
    } catch (err) {
      place.release();
      throw err;
    }
  }

  /** Waits for a product to be found and for the clock its audio is timed on. */
  public async reach(jid: string): Promise<void> {
    if (!(await until(() => this.addressOf(jid) !== undefined, this.timing.findMs))) throw new Error('the product is not on the network');
    if (!(await until(() => Boolean(this.link?.clock.state), this.timing.findMs))) throw new Error('the clock of the products was not heard');
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    for (const { leaving } of this.entries.values()) if (leaving) clearTimeout(leaving);
    this.entries.clear();
    this.sessions.clear();
    await this.close();
  }

  /** Takes a place off the network when no output keeps it and no music plays there. A change of settings makes a new output. */
  private clearAway(zoneId: number, entry: Entry): void {
    if (entry.leases.size || entry.taken || entry.leaving || this.stopped) return;
    entry.leaving = setTimeout(() => void this.leave(zoneId, entry), this.timing.leaveMs);
    entry.leaving.unref?.();
  }

  private ready(entry: Entry): Promise<BeolinkRoom> {
    if (entry.ready) return entry.ready;
    const ready = this.enter(entry);
    entry.ready = ready;
    ready.catch(() => {
      if (entry.ready === ready) entry.ready = null;
    });
    return ready;
  }

  private async enter(entry: Entry): Promise<BeolinkRoom> {
    const link = await this.started();
    if (entry.room) await link.removeRoom(entry.room);
    const room = link.addRoom({ name: NAME, serial: entry.serial }, { listens: false, source: SOURCE_NAME });
    entry.room = room;
    // The product that keeps the shared configuration is found a moment after the start.
    const deadline = Date.now() + this.timing.findMs;
    for (;;) {
      try {
        await room.register();
        this.log.info('BeoLink place registered', { serial: entry.serial });
        return room;
      } catch (err) {
        if (this.link !== link || Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private started(): Promise<BeolinkLink> {
    if (this.stopped) return Promise.reject(new Error('BeoLink has stopped'));
    if (this.starting) return this.starting;
    const starting = (async () => {
      const address = this.config.getSystemConfig().audioserver.ip;
      if (!address) throw new Error('this server has no address set');
      const link = this.createLink(address);
      await link.start();
      this.link = link;
      return link;
    })();
    this.starting = starting;
    starting.catch(() => {
      if (this.starting === starting) this.starting = null;
    });
    return starting;
  }

  private async leave(zoneId: number, entry: Entry): Promise<void> {
    if (this.entries.get(zoneId) !== entry || entry.leases.size) return;
    this.entries.delete(zoneId);
    const { room, link } = { room: entry.room, link: this.link };
    if (room && link) {
      try {
        await room.unregister();
        this.log.info('BeoLink place unregistered', { zoneId });
      } catch (err) {
        this.log.warn('BeoLink place could not be taken off the list of the products', { zoneId, message: message(err) });
      }
      await link.removeRoom(room);
    }
    if (!this.entries.size) await this.close();
  }

  private async close(): Promise<void> {
    const { starting } = this;
    this.starting = null;
    this.link = null;
    const link = await starting?.catch(() => null);
    await link?.stop();
  }
}

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
