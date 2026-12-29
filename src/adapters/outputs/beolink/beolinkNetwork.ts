import { Beolink, type Playback, type PlaybackOptions, type RoomOptions } from '@sonn-audio/node-beolink';
import type { ConfigPort } from '@/ports/ConfigPort';
import { roomSerial } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';

/** How long the products get to make themselves known, and their clock to be measured. */
const FIND_TIMEOUT_MS = 12_000;
/** How long a room stays registered after its output went: a change of settings makes a new output. */
const LEAVE_AFTER_MS = 30_000;

/** What a room offers the products. A television only plays along with a room that offers something. */
const SOURCE_NAME = 'Music';

/** The part of a library room used here. */
export type BeolinkRoom = {
  readonly jid: string;
  register(): Promise<void>;
  unregister(): Promise<void>;
  play(options?: PlaybackOptions): Promise<BeolinkPlayback>;
};
export type BeolinkPlayback = Pick<Playback, 'invite' | 'write' | 'nowPlaying' | 'stop' | 'on'>;

/** The part of the library used here; injectable for tests. */
export type BeolinkLink = {
  start(): Promise<void>;
  stop(): Promise<void>;
  addRoom(product: { name: string; serial: string }, options?: RoomOptions): BeolinkRoom;
  removeRoom(room: BeolinkRoom): Promise<void>;
  addressOf(jid: string): string | undefined;
  readonly clock: { readonly state: unknown };
};

/** An output's hold on its room. */
export type BeolinkLease = {
  /** The room, once the products know it. Tries again after a failure. */
  room(): Promise<BeolinkRoom>;
  release(): void;
};

type Entry = {
  name: string;
  serial: string;
  leases: Set<BeolinkLease>;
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
 * Each such room is a product of its own there, since a product plays one thing at a time. It is
 * entered in the configuration the B&O products share, and taken out when the room gets another output. A
 * server that merely stops leaves it in: it comes back.
 */
export class BeolinkNetwork {
  private readonly log = createLogger('Output', 'BeoLink');
  private readonly entries = new Map<number, Entry>();
  private link: BeolinkLink | null = null;
  private starting: Promise<BeolinkLink> | null = null;
  private stopped = false;

  constructor(
    private readonly config: Pick<ConfigPort, 'getSystemConfig'>,
    private readonly createLink: (address: string) => BeolinkLink = (address) => new Beolink({ address }) as unknown as BeolinkLink,
    private readonly timing = { findMs: FIND_TIMEOUT_MS, leaveMs: LEAVE_AFTER_MS },
  ) {}

  public open(zoneId: number, name: string): BeolinkLease {
    // The server restarts its services without a new process.
    this.stopped = false;
    let entry = this.entries.get(zoneId);
    if (!entry) {
      const taken = new Set([...this.entries.values()].map((other) => other.serial));
      const { uuid, macId } = this.config.getSystemConfig().audioserver;
      entry = { name, serial: roomSerial(macId || uuid, zoneId, taken), leases: new Set(), room: null, ready: null, leaving: null };
      this.entries.set(zoneId, entry);
    }
    const held = entry;
    if (held.leaving) clearTimeout(held.leaving);
    held.leaving = null;
    if (held.name !== name) {
      held.name = name;
      held.ready = null;
    }
    const lease: BeolinkLease = {
      room: () => this.ready(held),
      release: () => {
        if (!held.leases.delete(lease) || held.leases.size || this.stopped) return;
        held.leaving = setTimeout(() => void this.leave(zoneId, held), this.timing.leaveMs);
        held.leaving.unref?.();
      },
    };
    held.leases.add(lease);
    // Ahead of the first play: the clock of the products takes a few seconds to measure.
    this.ready(held).catch((err: unknown) => {
      this.log.warn('BeoLink room not ready; tried again when it plays', { zoneId, message: message(err) });
    });
    return lease;
  }

  /** Where a product is now, or undefined when the network has not named it. */
  public addressOf(jid: string): string | undefined {
    return this.link?.addressOf(jid);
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
    await this.close();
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
    const room = link.addRoom({ name: entry.name, serial: entry.serial }, { listens: false, source: SOURCE_NAME });
    entry.room = room;
    // The product that keeps the shared configuration is found a moment after the start.
    const deadline = Date.now() + this.timing.findMs;
    for (;;) {
      try {
        await room.register();
        this.log.info('BeoLink room registered', { name: entry.name, serial: entry.serial });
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
        this.log.info('BeoLink room unregistered', { zoneId });
      } catch (err) {
        this.log.warn('BeoLink room could not be taken off the list of the products', { zoneId, message: message(err) });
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
