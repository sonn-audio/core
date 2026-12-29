import {
  AppProduct,
  ConnectCore,
  MdnsDiscovery,
  type AppCommand,
  type AppKind,
  type AppLeader,
  type AppQueue,
  type AppQueueAdd,
  type AppQueueChange,
  type AppSource,
  type ConnectCoreOptions,
  type Publisher,
} from '@sonn-audio/node-beolink';
import type { ApiEventHub } from '@/adapters/http/api/apiEventHub';
import type { BeoremoteCandidate } from '@/application/beoremote/beoremoteMenu';
import type { BeolinkUsbSpeakers } from '@/domain/config/types';
import type { ApiEvent, ApiQueue, ApiSourceKind, ApiZoneState } from '@/domain/zones/apiTypes';
import type { ConfigPort } from '@/ports/ConfigPort';
import { createLogger } from '@/shared/logging/logger';

/** A room keeps its port: the app looks for it where it was when it was added. */
const FIRST_PORT = 17_300;
const PORTS = 500;
/** Line-ins and rooms change without a word, so they are looked at again now and then. */
const LOOK_EVERY_MS = 60_000;
/** The products are found a moment after the start. */
const LOOK_AGAIN_MS = 5_000;
/** What plays from the queue of the room. Any other kind is played by someone else, and leaves the queue as it was. */
export const QUEUED: ReadonlySet<ApiSourceKind> = new Set<ApiSourceKind>(['track', 'playlist']);

/** The part of the library used here; injectable for tests. */
export type BeolinkAppProduct = Pick<AppProduct, 'start' | 'stop' | 'jid' | 'setSources' | 'setBorrowed' | 'setPlaying' | 'setListeners' | 'setVolume' | 'queueChanged' | 'on'>;
export type BeolinkAppLibrary = {
  publisher(address: string): Publisher & { stop(): Promise<void> };
  product(options: ConnectCoreOptions, sourceManager: boolean): BeolinkAppProduct;
};

export type BeolinkAppDeps = {
  configPort: Pick<ConfigPort, 'getSystemConfig'>;
  /** The rooms that take BeoLink in: their numbers, and what they play along with. */
  receivers: {
    serialOf(zoneId: number): string | null;
    /** Whether the app shows the discs of a changer in this room. */
    isSourceManager(zoneId: number): boolean;
    /** The speakers on USB of such a room. */
    speakersOf(zoneId: number): BeolinkUsbSpeakers | null;
    leaderOf(zoneId: number): AppLeader | null;
    leave(zoneId: number): void;
    setVolume(zoneId: number, level: number, muted: boolean): void;
    /** The sources of the B&O products, and having a room play one. */
    borrowable(): Promise<AppLeader[]>;
    borrow(zoneId: number, leader: AppLeader): Promise<void>;
  };
  eventHub: Pick<ApiEventHub, 'subscribe'>;
  getZones: () => ApiZoneState[];
  /** The product a room plays on, when that is one of B&O. */
  speakerOf: (zoneId: number) => string | null;
  /** Rooms the app takes along with another are a group here. */
  groups: {
    canJoin(zoneId: number, targetId: number): boolean;
    join(zoneId: number, targetId: number): void;
    leave(zoneId: number): void;
  };
  /** What can be chosen in a room, in the order it is shown. */
  choices: (zoneId: number) => Promise<BeoremoteCandidate[]>;
  choose: (zoneId: number, action: BeoremoteCandidate['action']) => Promise<void>;
  /** The line-ins that are a changer. */
  discs: {
    has(inputId: string): boolean;
    play(inputId: string, disc: number): void;
    /** What plays, for a changer that tells. */
    now(inputId: string): { disc: number | null; track: number | null };
  };
  /** Keeps that the speakers of a room were set up in the app. */
  speakersLinked: (zoneId: number, speakers: BeolinkUsbSpeakers) => void;
  handleCommand: (zoneId: number, command: string, payload?: string) => void;
  powerOff: (zoneId: number) => void;
  queue: {
    read(zoneId: number, start: number, limit: number): ApiQueue | null;
    change(zoneId: number, change: Exclude<AppQueueChange, AppQueueAdd>): void;
    /** What a track of our own media server is, by its address. Null for one of another. */
    audiopathOf(url: string): string | null;
    /** `index` is null for the end. */
    insert(zoneId: number, audiopath: string, index: number | null, play: boolean): Promise<void>;
  };
};

type Room = {
  name: string;
  serial: string;
  speakers: BeolinkUsbSpeakers | null;
  product: BeolinkAppProduct;
  choices: Map<string, BeoremoteCandidate>;
  zone: ApiZoneState | null;
  /** The last choice in the app, with what played before it and what it turned out to be. */
  chosen: { id: string; before: string | undefined; source?: string } | null;
  /** Settles when all that was added to the queue in the app is in it. */
  adding: Promise<void>;
};

const library: BeolinkAppLibrary = {
  publisher: (address) => new MdnsDiscovery(address),
  product: (options, sourceManager) => (sourceManager ? new ConnectCore(options) : new AppProduct(options)),
};

const COMMANDS: Record<Exclude<AppCommand, 'shuffle' | 'repeat'>, string> = { play: 'play', pause: 'pause', stop: 'stop', next: 'next', previous: 'previous' };

/**
 * The rooms that take BeoLink in, as products in the B&O app: added there like a BeoSound Core, under the number the
 * other products know them by, so the app can have one play along. What can be chosen in a room are the line-ins and
 * the favorites, as on a B&O remote, and the sources of the B&O products, as on a product that is linked to them.
 *
 * Under multiroom the app offers the other rooms it can know: these, and those that play on a B&O product. Taking one
 * along there puts it in the group of the room.
 */
export class BeolinkAppRooms {
  private readonly log = createLogger('Input', 'BeoLinkApp');
  private readonly rooms = new Map<number, Room>();
  /** The disc chosen last in every changer, for one that does not tell which one plays. */
  private readonly discs = new Map<string, number>();
  private publisher: (Publisher & { stop(): Promise<void> }) | null = null;
  private unsubscribe: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** What the products let other rooms play, and when they are asked again. */
  private borrowed: { sources: AppLeader[]; until: number; asking: boolean } = { sources: [], until: 0, asking: false };
  /** One change at a time: a setting can be switched faster than ports open. */
  private work: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: BeolinkAppDeps,
    private readonly lib: BeolinkAppLibrary = library,
  ) {}

  /** Brings the app in line with the rooms that take BeoLink in, and what they play along with. */
  public sync(): Promise<void> {
    return this.next(() => {
      const zones = this.deps.getZones().filter(({ id }) => this.deps.receivers.serialOf(id) !== null);
      return zones.length ? this.update(zones) : this.close();
    });
  }

  public stop(): Promise<void> {
    return this.next(() => this.close());
  }

  private next(step: () => Promise<void>): Promise<void> {
    this.work = this.work.then(step).catch((err: unknown) => this.log.warn('B&O app rooms not up to date', { message: message(err) }));
    return this.work;
  }

  private async update(zones: ApiZoneState[]): Promise<void> {
    const { ip } = this.deps.configPort.getSystemConfig().audioserver;
    if (!ip) throw new Error('this server has no address set');
    this.publisher ??= this.lib.publisher(ip);
    this.unsubscribe ??= this.deps.eventHub.subscribe((event) => this.hear(event));
    this.timer ??= setInterval(() => void this.sync(), LOOK_EVERY_MS);
    this.timer.unref();

    for (const [id, room] of this.rooms) {
      if (zones.some((zone) => zone.id === id && zone.name === room.name && this.deps.receivers.serialOf(id) === room.serial) && same(this.deps.receivers.speakersOf(id), room.speakers)) continue;
      this.rooms.delete(id);
      await room.product.stop();
    }
    for (const zone of zones) {
      if (!this.rooms.has(zone.id)) await this.open(zone, ip);
      await this.offer(zone.id);
    }
    this.showGroups();
    void this.offerBorrowed();
  }

  /** The number of a room among the products: its own, or that of the product it plays on. */
  private jidOf(zoneId: number): string | null {
    return this.rooms.get(zoneId)?.product.jid ?? this.deps.speakerOf(zoneId);
  }

  private group(zoneId: number, jid: string, along: boolean): void {
    const other = this.deps.getZones().find(({ id }) => id !== zoneId && this.jidOf(id) === jid);
    this.log.info(along ? 'room taken along in the B&O app' : 'room taken out in the B&O app', { zoneId, jid, other: other?.id });
    if (!other) return;
    if (along) this.deps.groups.join(other.id, zoneId);
    else this.deps.groups.leave(other.id);
  }

  private showGroups(): void {
    const zones = this.deps.getZones();
    for (const [id, { product }] of this.rooms) {
      const members = zones.find((zone) => zone.id === id)?.group?.members ?? [];
      const others = zones.flatMap((zone) => {
        const jid = zone.id === id ? null : this.jidOf(zone.id);
        return jid ? [{ id: zone.id, jid }] : [];
      });
      product.setListeners({
        available: others.filter((other) => this.deps.groups.canJoin(other.id, id)).map(({ jid }) => jid),
        playing: others.filter((other) => members.includes(other.id)).map(({ jid }) => jid),
      });
    }
  }

  private async open(zone: ApiZoneState, address: string): Promise<void> {
    const serial = this.deps.receivers.serialOf(zone.id);
    if (!serial) return;
    const port = FIRST_PORT + (zone.id % PORTS);
    const queue = (start: number, count: number): AppQueue | null => this.queueOf(room, start, count);
    const speakers = this.deps.receivers.speakersOf(zone.id);
    const product = this.lib.product({ name: zone.name, serial, address, port, publisher: this.publisher!, queue, plays: (url) => this.deps.queue.audiopathOf(url) !== null, ...(speakers ? { speakers } : {}) }, this.deps.receivers.isSourceManager(zone.id));
    const room: Room = { name: zone.name, serial, speakers, product, choices: new Map(), zone: null, chosen: null, adding: Promise.resolve() };
    product.on('source', (id) => void this.start(zone.id, room, id));
    product.on('speakers', (linked) => this.deps.speakersLinked(zone.id, linked));
    product.on('disc', (id, disc) => void this.playDisc(zone.id, room, id, disc));
    product.on('borrow', (leader) => void this.borrow(zone.id, leader));
    product.on('command', (command) => this.command(zone.id, room, command));
    product.on('queue', (change) => {
      if (change.action === 'add') void this.add(zone.id, room, change);
      else this.deps.queue.change(zone.id, change);
    });
    product.on('seek', (seconds) => this.deps.handleCommand(zone.id, 'position', String(Math.round(seconds))));
    product.on('off', () => {
      if (this.deps.receivers.leaderOf(zone.id)) this.deps.receivers.leave(zone.id);
      else this.deps.powerOff(zone.id);
    });
    product.on('join', (jid) => this.group(zone.id, jid, true));
    product.on('leave', (jid) => this.group(zone.id, jid, false));
    product.on('level', (level) => this.deps.handleCommand(zone.id, 'volume', String(level)));
    product.on('muted', (muted) => this.deps.handleCommand(zone.id, 'mute', muted ? '1' : '0'));
    product.on('unhandled', (question) => this.log.debug('the B&O app asked something else', { zoneId: zone.id, ...question }));
    this.show(room, zone);
    try {
      await product.start();
    } catch (err) {
      this.log.warn('room not shown in the B&O app', { zoneId: zone.id, port, message: message(err) });
      return;
    }
    this.rooms.set(zone.id, room);
    this.log.info('room shown in the B&O app', { zoneId: zone.id, name: zone.name, serial, port });
  }

  /**
   * A track of our own media server, chosen in the app. It is played as what it is here, not fetched from ourselves.
   * An album comes track by track, so each waits for the one before.
   */
  private add(zoneId: number, room: Room, { url, title, artist, index, play }: AppQueueAdd): Promise<void> {
    room.adding = room.adding.then(async () => {
      const audiopath = this.deps.queue.audiopathOf(url);
      if (audiopath === null) return;
      // The app does not know of a queue that is not playing, so it means nothing by the place.
      const queued = !!room.zone?.source && QUEUED.has(room.zone.source.kind) && room.zone.state !== 'stopped';
      if (play && !queued) await this.deps.choose(zoneId, { kind: 'content', audiopath, title, artist });
      else await this.deps.queue.insert(zoneId, audiopath, queued ? index : null, play);
    }).catch((err: unknown) => this.log.warn('a track chosen in the B&O app is not played', { zoneId, title, message: message(err) }));
    return room.adding;
  }

  private command(zoneId: number, { zone }: Room, command: AppCommand): void {
    if (command === 'shuffle') this.deps.handleCommand(zoneId, 'shuffle', zone?.shuffle ? 'off' : 'on');
    else if (command === 'repeat') this.deps.handleCommand(zoneId, 'repeat', zone?.repeat === 'off' ? 'all' : 'off');
    else this.deps.handleCommand(zoneId, COMMANDS[command]);
  }

  private queueOf({ zone }: Room, start: number, count: number): AppQueue | null {
    if (!zone?.source || !QUEUED.has(zone.source.kind)) return null;
    const queue = this.deps.queue.read(zone.id, start, count);
    if (!queue?.total || queue.currentIndex === null) return null;
    return {
      items: queue.items.map(({ id, title, artist, album, coverUrl, duration }) => ({ id, title, artist, album, image: coverUrl, duration })),
      total: queue.total,
      current: queue.currentIndex,
      shuffle: zone.shuffle,
      repeat: zone.repeat,
    };
  }

  private async offer(zoneId: number): Promise<void> {
    const room = this.rooms.get(zoneId);
    if (!room) return;
    const choices = await this.deps.choices(zoneId);
    room.choices = new Map(choices.filter(({ action }) => action.kind !== 'inert').map((choice, index) => [sourceId(choice, index), choice]));
    room.product.setSources([...room.choices].map(([id, { name }]): AppSource => ({ id, name, ...(this.changerOf(room, id) ? { discs: true } : {}) })));
    if (room.zone) this.show(room, room.zone);
  }

  private async start(zoneId: number, room: Room, id: string): Promise<void> {
    const choice = room.choices.get(id);
    if (!choice) return;
    room.chosen = { id, before: room.zone?.source?.id };
    this.log.info('chosen in the B&O app', { zoneId, name: choice.name });
    try {
      await this.deps.choose(zoneId, choice.action);
    } catch (err) {
      this.log.warn('choice in the B&O app did not start', { zoneId, name: choice.name, message: message(err) });
    }
  }

  /** The line-in behind a choice, when that is a changer. */
  private changerOf(room: Room, id: string | null): string | null {
    const action = id === null ? undefined : room.choices.get(id)?.action;
    return action?.kind === 'lineIn' && this.deps.discs.has(action.inputId) ? action.inputId : null;
  }

  private async playDisc(zoneId: number, room: Room, id: string, disc: number): Promise<void> {
    const inputId = this.changerOf(room, id);
    if (!inputId) return;
    this.discs.set(inputId, disc);
    if (room.zone?.state !== 'playing' || this.sourceOf(room, room.zone) !== id) await this.start(zoneId, room, id);
    this.deps.discs.play(inputId, disc);
    if (room.zone) this.show(room, room.zone);
  }

  /** A product that sleeps can take its time to answer, so nothing waits for this. */
  private async offerBorrowed(): Promise<void> {
    const { borrowed } = this;
    if (!borrowed.asking && Date.now() >= borrowed.until) {
      borrowed.asking = true;
      try {
        borrowed.sources = await this.deps.receivers.borrowable();
      } catch (err) {
        this.log.warn('sources of the products not read', { message: message(err) });
      }
      borrowed.asking = false;
      borrowed.until = Date.now() + LOOK_EVERY_MS / 2;
      if (!borrowed.sources.length && this.rooms.size) {
        borrowed.until = 0;
        setTimeout(() => this.rooms.size && void this.offerBorrowed(), LOOK_AGAIN_MS).unref();
      }
    }
    for (const { product } of this.rooms.values()) product.setBorrowed(borrowed.sources);
  }

  private async borrow(zoneId: number, leader: AppLeader): Promise<void> {
    const { jid, name, source } = leader;
    this.log.info('source of a product chosen in the B&O app', { zoneId, product: name ?? jid, source: source.name });
    try {
      await this.deps.receivers.borrow(zoneId, leader);
    } catch (err) {
      this.log.warn('source of a product did not start', { zoneId, product: name ?? jid, source: source.name, message: message(err) });
    }
  }

  /** The hub drops a subscriber that throws, so nothing here may. */
  private hear(event: ApiEvent): void {
    try {
      if (event.type === 'zone.changed') {
        if (this.deps.receivers.serialOf(event.zone.id) === null) return;
        const room = this.rooms.get(event.zone.id);
        if (room?.name === event.zone.name) this.show(room, event.zone);
        else void this.sync();
      } else if (event.type === 'zone.progress') {
        const room = this.rooms.get(event.id);
        if (room?.zone) this.show(room, { ...room.zone, position: event.position });
      } else if (event.type === 'group.changed' || event.type === 'group.removed') {
        this.showGroups();
      } else if (event.type === 'queue.changed') {
        // The rooms of a group play from one queue.
        for (const [id, { product, zone }] of this.rooms) if (id === event.id || zone?.group?.members.includes(event.id)) product.queueChanged();
      } else if (event.type === 'favorites.changed') {
        if (this.rooms.has(event.id)) void this.next(() => this.offer(event.id));
      }
    } catch (err) {
      this.log.warn('B&O app not told of a change', { message: message(err) });
    }
  }

  private show(room: Room, zone: ApiZoneState): void {
    const before = room.zone;
    room.zone = zone;
    const { track, duration, position, source } = zone;
    const kind: AppKind = source?.kind === 'linein' ? 'linein' : source?.kind === 'radio' ? 'radio' : 'music';
    const chosen = this.sourceOf(room, zone);
    const changer = this.changerOf(room, chosen);
    const now = changer ? this.deps.discs.now(changer) : null;
    room.product.setPlaying({
      source: chosen,
      state: zone.state === 'playing' ? 'play' : zone.state === 'paused' ? 'pause' : 'stop',
      kind,
      track: track || changer ? {
        title: track?.title || zone.source?.name || room.name,
        ...(track?.artist ? { artist: track.artist } : {}),
        ...(track?.album ? { album: track.album } : {}),
        ...(track?.coverUrl ? { image: track.coverUrl } : {}),
        ...(duration > 0 ? { duration } : {}),
        ...(changer ? { disc: now?.disc ?? this.discs.get(changer) ?? 1, ...(now?.track ? { number: now.track } : {}) } : {}),
        ...(kind === 'radio' && source?.name ? { station: source.name } : {}),
      } : null,
      position,
      leader: this.deps.receivers.leaderOf(zone.id),
    });
    if (before && (before.shuffle !== zone.shuffle || before.repeat !== zone.repeat)) room.product.queueChanged();
    room.product.setVolume(zone.volume, zone.muted);
    this.deps.receivers.setVolume(zone.id, zone.volume, zone.muted);
  }

  /** Which of the choices plays. A favorite can play under another name than it was kept under, so the choice is remembered. */
  private sourceOf(room: Room, zone: ApiZoneState): string | null {
    const now = zone.source?.id;
    if (!now) return null;
    for (const [id, { action }] of room.choices) {
      if (action.kind === 'lineIn' ? zone.source?.kind === 'linein' && now === action.inputId : 'audiopath' in action && action.audiopath === now) return id;
    }
    const { chosen } = room;
    if (!chosen) return null;
    if (chosen.source === undefined && now !== chosen.before) chosen.source = now;
    return chosen.source === now && room.choices.has(chosen.id) ? chosen.id : null;
  }

  private async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const products = [...this.rooms.values()].map((room) => room.product);
    this.rooms.clear();
    await Promise.all(products.map((product) => product.stop()));
    const { publisher } = this;
    this.publisher = null;
    await publisher?.stop();
  }
}

const sourceId = ({ id }: BeoremoteCandidate, index: number): string => (id ?? `choice-${index}`).replace(/[^\w-]/g, '_');

const same = (one: BeolinkUsbSpeakers | null, other: BeolinkUsbSpeakers | null): boolean => one?.type === other?.type && one?.serial === other?.serial;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
