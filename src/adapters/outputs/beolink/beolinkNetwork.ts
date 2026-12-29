import { Beolink, type AppLeader, type Playback, type Choice, type PlaybackCommand, type PlaybackOptions, type RoomOptions, type Signal, type Source } from '@sonn-audio/node-beolink';
import type { BeolinkRoomQueues } from '@/adapters/outputs/beolink/beolinkQueue';
import type { BeolinkSession } from '@/adapters/outputs/beolink/beolinkSession';
import { listenAlong, listenForSignal, type ListeningRoom } from '@/adapters/outputs/beolink/beolinkListener';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { SessionKey } from '@/ports/types/SessionKey';
import { isSonnRoomJid, roomSerial } from '@/domain/outputs/beolinkOutputConfig';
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
  volume: { level: number; muted: boolean };
  /** True when it had to write. */
  register(): Promise<boolean>;
  unregister(): Promise<void>;
  play(options?: PlaybackOptions): Promise<BeolinkPlayback>;
  setSources(sources: Source[]): void;
};
export type BeolinkPlayback = Pick<Playback, 'invite' | 'dismiss' | 'write' | 'nowPlaying' | 'setPaused' | 'stop' | 'on'>;

/** The part of the library used here; injectable for tests. */
export type BeolinkLink = {
  start(): Promise<void>;
  stop(): Promise<void>;
  addRoom(product: { name: string; serial: string; type?: string; item?: string }, options?: RoomOptions): BeolinkRoom;
  removeRoom(room: BeolinkRoom): Promise<void>;
  addressOf(jid: string): string | undefined;
  products(): string[];
  readonly clock: { readonly state: unknown };
};

/** Keeps a place for an output, for as long as there is one. */
export type BeolinkLease = { release(): void };

/** A place on the network that some music has to itself. */
export type BeolinkPlace = { readonly room: BeolinkRoom; release(): void };

/** A room other products can play to, for as long as it is not released. */
export type BeolinkReceiver = {
  release(): Promise<void>;
  /** What the room listens to for a group of ours. Its session and audio are then not for the input. */
  leader(): AppLeader | null;
};
export type BeolinkReceiverProduct = { zoneId: number; name: string; serial: string; sourceManager?: boolean };
export type BeolinkReceiverEvents = {
  /** Gets the room before anything can come in. */
  onRoom: (room: BeolinkRoom) => void;
  onLeader: () => void;
};

/** Sources of ours that the products can choose by themselves, for as long as they are not released. */
export type BeolinkShare = { setSources(sources: Source[]): void; release(): Promise<void> };

/** What a product chose from those: its room plays to this instead of asking the product along. */
export type BeolinkChosen = { playback: BeolinkPlayback; radio: boolean };
type Waiting = BeolinkChosen & { timer: NodeJS.Timeout };

/** A room whose product has its queue. */
export type BeolinkQueueRoom = {
  readonly jid: string;
  /** Something in a queue has changed. */
  queueChanged(): void;
  /** An item is about to be asked for. */
  choosing(): void;
  /** Resolves to whether the product plays it, from us. */
  choose(id: string): Promise<boolean>;
  /** While something was chosen on the product, which may be of our queue: whether it was. */
  isChoosing(): Promise<boolean> | null;
  /** The level the room last gave the product, and when. */
  askedLevel(): { level: number; at: number } | null;
};

type Receiving = BeolinkReceiverEvents & {
  /** Without a room of the house it only shares sources. */
  product: Omit<BeolinkReceiverProduct, 'zoneId'> & { zoneId?: number };
  shares?: Source[];
  room: BeolinkRoom | null;
  registered: boolean;
  registering: boolean;
  /** Other sources than those that are being registered. */
  changed: boolean;
  leader: AppLeader | null;
  released: boolean;
};

/** In the B&O app a room is a BeoSound Core, or a Beoconnect Core; it is one here as well, as the app goes by the number. */
const RECEIVER_MODEL = { type: '3051', item: '1293042' };
const SOURCE_MANAGER_MODEL = { type: '3058', item: '1454530' };
const REGISTER_AGAIN_MS = 30_000;
/** The products can lose an entry, as when they rebuild their configuration while this server is away. */
const CHECK_MS = 5 * 60_000;
/** A product that chose something waits this long for its room to play it, as when a record still has to be put on. */
const CHOSEN_MS = 60_000;

type Entry = {
  serial: string;
  leases: Set<BeolinkLease>;
  taken: boolean;
  room: BeolinkRoom | null;
  ready: Promise<BeolinkRoom> | null;
  registered: boolean;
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
 * exist once for an address. Nothing is opened until a room has a BeoLink output or
 * input.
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
  private readonly receivers = new Set<Receiving>();
  private readonly chosen = new Map<string, Waiting>();
  /** Gets the keys that are pressed on a product first. True when it did something with them. */
  private keys: (zoneId: number, command: PlaybackCommand) => boolean = () => false;
  private readonly queueRooms = new Map<number, BeolinkQueueRoom>();
  /** The queues of the rooms, for the products to show. */
  public queues: BeolinkRoomQueues | null = null;
  private link: BeolinkLink | null = null;
  private starting: Promise<BeolinkLink> | null = null;
  private checks: NodeJS.Timeout | null = null;
  private checking: Promise<void> | null = null;
  private stopped = false;
  /** The music that plays on the network, by its key. */
  public readonly sessions = new Map<SessionKey, BeolinkSession>();

  constructor(
    private readonly config: Pick<ConfigPort, 'getSystemConfig'>,
    private readonly createLink: (address: string) => BeolinkLink = (address) => new Beolink({ address }) as unknown as BeolinkLink,
    private readonly timing: { findMs: number; leaveMs: number; checkMs?: number } = { findMs: FIND_TIMEOUT_MS, leaveMs: LEAVE_AFTER_MS },
  ) {}

  public open(zoneId: number): BeolinkLease {
    // The server restarts its services without a new process.
    this.stopped = false;
    let entry = this.entries.get(zoneId);
    if (!entry) {
      const taken = new Set([...this.entries.values()].map((other) => other.serial));
      const { uuid, macId } = this.config.getSystemConfig().audioserver;
      entry = { serial: roomSerial(macId || uuid, zoneId, taken), leases: new Set(), taken: false, room: null, ready: null, registered: false, leaving: null };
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

  /**
   * Has a room of ours on the network that other products can play to.
   * Without a product that keeps the shared configuration it is tried again now and then.
   */
  public receive(product: BeolinkReceiverProduct, events: BeolinkReceiverEvents): BeolinkReceiver {
    this.stopped = false;
    const receiving: Receiving = { ...events, product, room: null, registered: false, registering: false, changed: false, leader: null, released: false };
    this.receivers.add(receiving);
    void this.admit(receiving);
    return { release: () => this.dismiss(receiving, product.serial), leader: () => receiving.leader };
  }

  /** Has sources on the network that a product shows among its own, once it is linked to them on its own settings page. */
  public share(name: string, sources: Source[], onChoose: (choice: Choice) => void): BeolinkShare {
    this.stopped = false;
    const { uuid, macId } = this.config.getSystemConfig().audioserver;
    const taken = new Set([...[...this.entries.values()].map(({ serial }) => serial), ...[...this.receivers].map(({ product }) => product.serial)]);
    const serial = roomSerial(`${macId || uuid}:sources`, 0, taken);
    const sharing: Receiving = {
      onRoom: (room) => void room.on('choose', onChoose),
      onLeader: () => undefined,
      product: { name, serial },
      shares: sources,
      room: null,
      registered: false,
      registering: false,
      changed: false,
      leader: null,
      released: false,
    };
    this.receivers.add(sharing);
    void this.admit(sharing);
    return {
      setSources: (next) => {
        sharing.shares = next;
        sharing.room?.setSources(next);
        sharing.changed = true;
        void this.admit(sharing);
      },
      release: () => this.dismiss(sharing, serial),
    };
  }

  /** Keeps what a product chose until its room plays, or the product goes. */
  public keepChosen(jid: string, chosen: BeolinkChosen, onGone: () => void): void {
    this.dropChosen(jid);
    const waiting: Waiting = { ...chosen, timer: setTimeout(() => this.chosen.get(jid) === waiting && this.dropChosen(jid), CHOSEN_MS) };
    waiting.timer.unref();
    this.chosen.set(jid, waiting);
    chosen.playback.on('leave', () => {
      if (this.chosen.get(jid) !== waiting) return;
      this.dropChosen(jid);
      onGone();
    });
  }

  public takeChosen(jid: string): BeolinkChosen | null {
    const waiting = this.chosen.get(jid);
    if (!waiting) return null;
    clearTimeout(waiting.timer);
    this.chosen.delete(jid);
    return waiting;
  }

  public hasChosen(jid: string): boolean {
    return this.chosen.has(jid);
  }

  public dropChosen(jid: string): void {
    void this.takeChosen(jid)?.playback.stop().catch(() => undefined);
  }

  public onKey(keys: (zoneId: number, command: PlaybackCommand) => boolean): void {
    this.keys = keys;
  }

  public pressed(zoneId: number, command: PlaybackCommand): boolean {
    return this.keys(zoneId, command);
  }

  private async admit(receiving: Receiving): Promise<void> {
    if (receiving.registering) return;
    receiving.registering = true;
    try {
      await this.register(receiving);
    } finally {
      receiving.registering = false;
    }
  }

  private async register(receiving: Receiving): Promise<void> {
    const { zoneId: _zoneId, sourceManager, ...product } = receiving.product;
    const gone = (): boolean => receiving.released || !this.receivers.has(receiving);
    for (let warned = false; !gone(); ) {
      try {
        const link = await this.started();
        if (gone()) return;
        if (!receiving.room) {
          const { shares } = receiving;
          receiving.room = shares ? link.addRoom(product, { listens: false, sources: shares }) : link.addRoom({ ...product, ...(sourceManager ? SOURCE_MANAGER_MODEL : RECEIVER_MODEL) });
          receiving.onRoom(receiving.room);
        }
        if (!(await until(() => gone() || Boolean(link.clock.state), this.timing.findMs))) throw new Error('the clock of the products was not heard');
        if (gone()) return;
        receiving.changed = false;
        await receiving.room.register();
        receiving.registered = true;
        if (receiving.changed) continue;
        this.log.info(receiving.shares ? 'sources shared over BeoLink' : 'BeoLink receiver registered', product);
        return;
      } catch (err) {
        if (gone()) return;
        if (!warned) this.log.warn('BeoLink receiver not registered; tried again', { ...product, message: message(err) });
        warned = true;
        await new Promise((resolve) => setTimeout(resolve, REGISTER_AGAIN_MS).unref());
      }
    }
  }

  private async dismiss(receiving: Receiving, serial: string): Promise<void> {
    if (receiving.released) return;
    receiving.released = true;
    const { link } = this;
    if (receiving.room && link && this.receivers.has(receiving)) {
      try {
        await this.checking;
        await receiving.room.leave();
        await receiving.room.unregister();
        this.log.info('BeoLink receiver unregistered', { serial });
      } catch (err) {
        this.log.warn('BeoLink receiver could not be taken off the list of the products', { serial, message: message(err) });
      }
      await link.removeRoom(receiving.room);
    }
    this.receivers.delete(receiving);
    await this.closeIfUnused();
  }

  /** Until the function it gives is called. */
  public showQueueOf(zoneId: number, room: BeolinkQueueRoom): () => void {
    this.queueRooms.set(zoneId, room);
    return () => void (this.queueRooms.get(zoneId) === room && this.queueRooms.delete(zoneId));
  }

  /** Told to all: the rooms of a group play from one queue. */
  public queueChanged(): void {
    for (const room of this.queueRooms.values()) room.queueChanged();
  }

  public choosing(zoneId: number): void {
    this.queueRooms.get(zoneId)?.choosing();
  }

  public async choose(zoneId: number, id: string): Promise<boolean> {
    return (await this.queueRooms.get(zoneId)?.choose(id)) ?? false;
  }

  public isChoosing(jid: string): Promise<boolean> | null {
    for (const room of this.queueRooms.values()) if (room.jid === jid) return room.isChoosing();
    return null;
  }

  /** The level a room last gave its product, and when. */
  public askedLevel(jid: string): { level: number; at: number } | null {
    for (const room of this.queueRooms.values()) if (room.jid === jid) return room.askedLevel();
    return null;
  }

  /** Where a product is now, or undefined when the network has not named it. */
  public addressOf(jid: string): string | undefined {
    return this.link?.addressOf(jid);
  }

  /** The products of B&O on the network. */
  public products(): string[] {
    return (this.link?.products() ?? []).filter((jid) => !isSonnRoomJid(jid));
  }

  /** Whether a product plays our music, at the level of its room. */
  public hasRoomLevel(jid: string): boolean {
    return [...this.sessions.values()].some((session) => session.hasRoomLevel(jid));
  }

  /** A product says its level, before it has that of its room. */
  public saysLevel(jid: string, level: number): void {
    for (const session of this.sessions.values()) session.saysLevel(jid, level);
  }

  /**
   * The sound of a source a product plays, for `rooms`. One of them that is a product itself listens under its own
   * name, so the products and the app show who plays along. Of several on this address a product names only one.
   * Without such a room it takes a place, as music of our own does: the one kept for `zoneId` is free.
   */
  public async listenAlong(zoneId: number, leader: AppLeader, rooms: number[], onEnd: HeardEnd): Promise<HeardSource> {
    const { jid, source: { id: source } } = leader;
    await this.reach(jid);
    const receiving = [...this.receivers].find((one) => one.registered && !one.released && !one.leader && one.product.zoneId !== undefined && rooms.includes(one.product.zoneId));
    if (receiving) return this.listenAs(receiving, leader, onEnd);
    const place = await this.take(zoneId);
    try {
      const { playbackSource, stop } = await listenAlong(place.room, jid, source, (...how) => {
        place.release();
        onEnd(...how);
      });
      return { playbackSource, stop: () => stop().finally(() => place.release()) };
    } catch (err) {
      place.release();
      throw err;
    }
  }

  /** A source of a product for as long as the caller wants it, sound or not. See `listenForSignal`. */
  public async listenForSignal(place: number, { jid, source }: AppLeader, signal: Signal | null, onSignal: (sound: PlaybackSource | null) => void, onEnd: HeardEnd): Promise<() => Promise<void>> {
    await this.reach(jid);
    const { room, release } = await this.take(place);
    try {
      const stop = await listenForSignal(room, jid, source.id, signal, onSignal, (...how) => {
        release();
        onEnd(...how);
      });
      return () => stop().finally(release);
    } catch (err) {
      release();
      throw err;
    }
  }

  private async listenAs(receiving: Receiving, leader: AppLeader, onEnd: HeardEnd): Promise<HeardSource> {
    const name = (now: AppLeader | null): void => {
      receiving.leader = now;
      receiving.onLeader();
    };
    name(leader);
    try {
      const { playbackSource, stop } = await listenAlong(receiving.room!, leader.jid, leader.source.id, (...how) => {
        name(null);
        onEnd(...how);
      });
      return { playbackSource, listener: receiving.product.zoneId, stop: () => stop().finally(() => receiving.leader === leader && name(null)) };
    } catch (err) {
      name(null);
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
    this.receivers.clear();
    for (const { timer } of this.chosen.values()) clearTimeout(timer);
    this.chosen.clear();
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
    entry.registered = false;
    // The product that keeps the shared configuration is found a moment after the start.
    const deadline = Date.now() + this.timing.findMs;
    for (;;) {
      try {
        await room.register();
        entry.registered = true;
        this.log.info('BeoLink place registered', { serial: entry.serial });
        return room;
      } catch (err) {
        if (this.link !== link || Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  /** Puts back what the products lost of us. A room with music is left alone: its connections are in use, and its turn comes later. */
  private async check(): Promise<void> {
    const places = [...this.entries.values()].map((entry) => ({ serial: entry.serial, room: entry.room, idle: () => !entry.taken && !entry.leaving && this.entered(entry) }));
    const rooms = [...this.receivers].map((one) => ({ serial: one.product.serial, room: one.room, idle: () => one.registered && !one.registering && !one.released && !one.leader && this.receivers.has(one) }));
    for (const { serial, room, idle } of [...places, ...rooms]) {
      if (!room || room.session || !idle()) continue;
      try {
        if (await room.register()) this.log.info('BeoLink entry was gone or changed; put back', { serial });
      } catch (err) {
        this.log.debug('BeoLink entry not checked', { serial, message: message(err) });
      }
    }
  }

  private entered(entry: Entry): boolean {
    return entry.registered && [...this.entries.values()].includes(entry);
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
    this.checks ??= setInterval(() => (this.checking ??= this.check().finally(() => (this.checking = null))), this.timing.checkMs ?? CHECK_MS).unref();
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
        // It could write the entry again right after it went.
        await this.checking;
        await room.unregister();
        this.log.info('BeoLink place unregistered', { zoneId });
      } catch (err) {
        this.log.warn('BeoLink place could not be taken off the list of the products', { zoneId, message: message(err) });
      }
      await link.removeRoom(room);
    }
    await this.closeIfUnused();
  }

  private async closeIfUnused(): Promise<void> {
    if (!this.entries.size && !this.receivers.size) await this.close();
  }

  private async close(): Promise<void> {
    const { starting } = this;
    if (this.checks) clearInterval(this.checks);
    this.checks = null;
    this.starting = null;
    this.link = null;
    const link = await starting?.catch(() => null);
    await link?.stop();
  }
}

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
