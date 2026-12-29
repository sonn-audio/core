import { performance } from 'node:perf_hooks';
import { ConnectCore, WebProduct, type AppLeader, type AudioChunk, type ProductCommand, type ProductNews, type Session } from '@sonn-audio/node-beolink';
import type { BeolinkNetwork, BeolinkReceiver, BeolinkRoom } from '@/adapters/outputs/beolink/beolinkNetwork';
import type { BeolinkUsbSpeakers, ZoneConfig } from '@/domain/config/types';
import { beolinkOutputOf, roomSerial } from '@/domain/outputs/beolinkOutputConfig';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { InputPlaybackController } from '@/ports/InputsPort';
import { TimedPcm } from '@/shared/audio/timedPcm';
import { createLogger } from '@/shared/logging/logger';

const LABEL = 'beolink';
/** A room that was one just before lets go of the ports within this time. */
const PORTS_TRIES = 5;
const PORTS_AGAIN_MS = 1000;
/** Audio comes about two seconds early. Up to this long ahead it is waited for; then silence takes its place. */
const LATEST_MS = 1000;
const FILL_EVERY_MS = 100;
/** Nothing came for this long: the product stands still, though it did not say so. What it sent before has sounded by then. */
const PAUSED_MS = 2500;
/** How long a group gets to take over a session that began in the app. */
const JOIN_MS = 5000;
/** Nobody reads any more. */
const MOST_BYTES = 48_000 * 4 * 10;

/** The part of a product's web interface used here; injectable for tests. */
export type BeolinkLeaderProduct = Pick<WebProduct, 'start' | 'stop' | 'command' | 'sources'> & {
  on(event: 'news', listener: (news: ProductNews) => void): unknown;
};

/** Being taken along by the speaker of another room is joining that room. */
export type BeolinkGroups = {
  /** The room that has this product as its speaker. */
  roomOf(jid: string): number | null;
  /** False when the rooms cannot play together. */
  join(zoneId: number, targetId: number): boolean;
  leave(zoneId: number): void;
};

type Heard = { pcm: TimedPcm; lastAt: number; filler: NodeJS.Timeout };
type Playing = {
  session: Session;
  product: BeolinkLeaderProduct;
  leader: AppLeader;
  paused: boolean;
  /** What plays, as the product told it last. It does not say it again after a pause. */
  shown: Parameters<InputPlaybackController['updateMetadata']>[1] | null;
  left: boolean;
  /** False until the product says it is on the source the room took from it: it starts with what it was on. */
  tells: boolean;
};

type Receiver = {
  zoneId: number;
  name: string;
  /** Set up to be the source manager. It is one unless `managerRefused`. */
  manager: boolean;
  speakers: BeolinkUsbSpeakers | null;
  serial: string;
  lease: BeolinkReceiver;
  room: BeolinkRoom | null;
  playing: Playing | null;
  heard: Heard | null;
  joining: NodeJS.Timeout | null;
  /** The source the room is taking from a product by itself. */
  borrowing: AppLeader | null;
};

/**
 * BeoLink Multiroom as an input of a room, like AirPlay: the room is a product to those of Bang & Olufsen, and one
 * that plays can take it along. The audio carries the moments it has to sound at, so the room stays in step.
 *
 * A room whose own speaker is a B&O product has none: that product is there itself.
 */
export class BeolinkInputService {
  private readonly log = createLogger('Input', 'BeoLink');
  private readonly receivers = new Map<number, Receiver>();
  /** The sources of every product, as it last told them. */
  private readonly offered = new Map<string, AppLeader[]>();
  private controller: InputPlaybackController | null = null;
  private changed: () => void = () => undefined;
  /** The room that is to be the source manager, while it is found out whether it can be. */
  private asking: ZoneConfig | null = null;
  private managerRefused = false;
  private groups: BeolinkGroups = { roomOf: () => null, join: () => false, leave: () => undefined };

  constructor(
    private readonly config: Pick<ConfigPort, 'getSystemConfig'>,
    private readonly network: Pick<BeolinkNetwork, 'receive' | 'products' | 'addressOf'>,
    private readonly openProduct: (address: string) => BeolinkLeaderProduct = (address) => new WebProduct(address),
    private readonly managerFits: (address: string) => Promise<void> = (address) => ConnectCore.fits(address),
    private readonly portsAgainMs = PORTS_AGAIN_MS,
  ) {}

  public configure(controller: InputPlaybackController): void {
    this.controller = controller;
  }

  public setGroups(groups: BeolinkGroups): void {
    this.groups = groups;
  }

  /** Calls `listener` when rooms were switched on or off, or go along with another product. */
  public onChange(listener: () => void): void {
    this.changed = listener;
  }

  public syncZones(zones: ZoneConfig[]): void {
    const wanted = zones.filter((zone) => zone.inputs?.beolink?.enabled === true && !beolinkOutputOf(zone));
    // There is one port 80, so one such room.
    const manager = wanted.find((zone) => zone.inputs?.beolink?.sourceManager === true) ?? null;
    if (this.asking && (this.asking.id !== manager?.id || this.asking.name !== manager.name)) this.asking = null;
    for (const [zoneId, receiver] of this.receivers) {
      if (!wanted.some((zone) => zone.id === zoneId && zone.name === receiver.name && (zone === manager) === receiver.manager)) this.close(receiver, true);
    }
    for (const zone of wanted) {
      const known = this.receivers.get(zone.id);
      if (known) known.speakers = speakersOf(zone);
      if (known) continue;
      if (zone !== manager) this.open(zone, false);
      else if (!this.asking) void this.openManager(zone);
    }
    this.changed();
  }

  /** The room set up as the source manager, and whether it cannot be one because the ports for it are not free here. */
  public sourceManager(): { zoneId: number; refused: boolean } | null {
    const receiver = [...this.receivers.values()].find(({ manager }) => manager);
    return receiver ? { zoneId: receiver.zoneId, refused: this.managerRefused } : null;
  }

  public isSourceManager(zoneId: number): boolean {
    return this.receivers.get(zoneId)?.manager === true && !this.managerRefused;
  }

  /** The speakers on USB, as far as the app can be told of them. */
  public speakersOf(zoneId: number): BeolinkUsbSpeakers | null {
    return this.isSourceManager(zoneId) ? (this.receivers.get(zoneId)?.speakers ?? null) : null;
  }

  private async openManager(zone: ZoneConfig): Promise<void> {
    this.asking = zone;
    let refused = '';
    for (let tries = 1; ; tries++) {
      try {
        await this.managerFits(this.config.getSystemConfig().audioserver.ip);
        refused = '';
      } catch (err) {
        refused = message(err);
      }
      if (this.asking !== zone) return;
      if (!refused || tries === PORTS_TRIES) break;
      await new Promise((resolve) => setTimeout(resolve, this.portsAgainMs));
      if (this.asking !== zone) return;
    }
    this.asking = null;
    this.managerRefused = refused !== '';
    if (refused) this.log.warn('room is no source manager in the B&O app but a BeoSound Core: the ports 80 and 9339 are not free', { zoneId: zone.id, message: refused });
    this.open(zone, true);
    this.changed();
  }

  public shutdown(): void {
    this.asking = null;
    for (const receiver of [...this.receivers.values()]) this.close(receiver, false);
  }

  /** The number a room has among the products, and in the B&O app; null when it is none. */
  public serialOf(zoneId: number): string | null {
    return this.receivers.get(zoneId)?.serial ?? null;
  }

  /** What the room plays along with. */
  public leaderOf(zoneId: number): AppLeader | null {
    const receiver = this.receivers.get(zoneId);
    return receiver?.playing?.leader ?? receiver?.lease.leader() ?? null;
  }

  /** What another product asks a room for. */
  public setVolume(zoneId: number, level: number, muted: boolean): void {
    const room = this.receivers.get(zoneId)?.room;
    if (room) room.volume = { level, muted };
  }

  /** Has the product that plays do something. All that go along with it follow, as with its own buttons. */
  public control(zoneId: number, command: Extract<ProductCommand, 'play' | 'pause' | 'next' | 'previous'>): void {
    const playing = this.receivers.get(zoneId)?.playing;
    // Until then it would be for what the product was on before.
    if (!playing?.tells) return;
    playing.product.command(command).catch((err: unknown) => this.log.warn('the product did not take a command', { zoneId, command, message: message(err) }));
  }

  /** The sources of the B&O products that a room can play by itself, as those products can among each other. */
  public async borrowable(): Promise<AppLeader[]> {
    const jids = this.network.products();
    await Promise.all(
      jids.map(async (jid) => {
        const address = this.network.addressOf(jid);
        if (!address) return;
        try {
          const sources = (await this.openProduct(address).sources()).filter((source) => source.shareable && source.id === `${keyOf(source.id)}:${jid}`);
          this.offered.set(jid, sources.map(({ id, name, type, category, product }) => ({ jid, name: product, source: { id: keyOf(id), name, type, category } })));
        } catch (err) {
          this.log.debug('a product did not tell its sources', { jid, message: message(err) });
        }
      }),
    );
    return jids.flatMap((jid) => this.offered.get(jid) ?? []);
  }

  /**
   * Has a room play a source of a product, straight from it. A product is on one source at a time: one that plays
   * something else goes over to this one too, one that is off stays silent.
   */
  public async borrow(zoneId: number, leader: AppLeader): Promise<void> {
    const receiver = this.receivers.get(zoneId);
    if (!receiver?.room) throw new Error('the room is not on the network yet');
    if (receiver.lease.leader()) {
      this.groups.leave(zoneId);
      for (const deadline = Date.now() + JOIN_MS; receiver.lease.leader() && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    receiver.borrowing = leader;
    try {
      await receiver.room.listen(leader.jid, leader.source.id);
    } finally {
      if (receiver.borrowing === leader) receiver.borrowing = null;
    }
  }

  /** Takes the room out of the group it goes along with. The others play on. */
  public leave(zoneId: number): void {
    const receiver = this.receivers.get(zoneId);
    if (receiver?.lease.leader()) {
      this.groups.leave(zoneId);
      return;
    }
    if (!receiver?.playing || receiver.playing.left) return;
    // What still comes until the product has let go is not played any more.
    receiver.playing.left = true;
    receiver.room?.leave().catch((err: unknown) => this.log.debug('session not left cleanly', { zoneId, message: message(err) }));
  }

  private open(zone: ZoneConfig, manager: boolean): void {
    const { uuid, macId } = this.config.getSystemConfig().audioserver;
    const taken = new Set([...this.receivers.values()].map(({ serial }) => serial));
    // Its own range of numbers: the app does not add a product with a number it knows from another one.
    const sourceManager = manager && !this.managerRefused;
    const serial = roomSerial(`${macId || uuid}:${sourceManager ? 'manager' : 'app'}`, zone.id, taken);
    const receiver: Receiver = { zoneId: zone.id, name: zone.name, manager, speakers: speakersOf(zone), serial, lease: { release: async () => undefined, leader: () => null }, room: null, playing: null, heard: null, joining: null, borrowing: null };
    this.receivers.set(zone.id, receiver);
    receiver.lease = this.network.receive(
      { zoneId: zone.id, name: zone.name, serial, ...(sourceManager ? { sourceManager } : {}) },
      { onRoom: (room) => this.attach(receiver, room), onLeader: () => this.changed() },
    );
  }

  private attach(receiver: Receiver, room: BeolinkRoom): void {
    const { zoneId } = receiver;
    receiver.room = room;
    room.on('session', (session) => this.begin(receiver, session));
    room.on('audio', (chunk) => this.hear(receiver, chunk));
    room.on('paused', (paused) => {
      this.log.info(paused ? 'the product was paused' : 'the product goes on', { zoneId });
      if (paused && receiver.heard) this.pause(receiver);
    });
    room.on('end', () => this.end(receiver));
    room.on('refused', (err) => this.log.warn('the product did not take the room along', { zoneId, message: err.message }));
    room.on('unhandled', ({ element }) => this.log.debug('a product asked something else', { zoneId, element }));
  }

  private close(receiver: Receiver, forGood: boolean): void {
    this.receivers.delete(receiver.zoneId);
    if (receiver.joining) clearTimeout(receiver.joining);
    this.end(receiver);
    if (forGood) void receiver.lease.release();
  }

  /** Whether the session is that of a group, which listens through the room itself (`BeolinkNetwork.listenAlong`). */
  private joins(receiver: Receiver, session: Session): boolean {
    if (receiver.lease.leader()) return true;
    const { zoneId, room } = receiver;
    const target = this.groups.roomOf(session.leader);
    if (target === null || target === zoneId || !this.groups.join(zoneId, target)) return false;
    this.log.info('room taken along by the speaker of another, so it joins that room', { zoneId, target });
    if (receiver.joining) clearTimeout(receiver.joining);
    receiver.joining = setTimeout(() => {
      receiver.joining = null;
      if (!receiver.lease.leader() && !receiver.playing) void room?.leave().catch(() => undefined);
    }, JOIN_MS);
    return true;
  }

  private begin(receiver: Receiver, session: Session): void {
    const { borrowing } = receiver;
    const borrowed = borrowing?.jid === session.leader && borrowing.source.id === session.source ? borrowing : null;
    if (!borrowed && this.joins(receiver, session)) return;
    this.silence(receiver);
    receiver.playing?.product.stop();
    const product = this.openProduct(session.address);
    const playing: Playing = { session, product, leader: borrowed ?? { jid: session.leader, source: { id: session.source } }, paused: false, shown: null, left: false, tells: !borrowed };
    receiver.playing = playing;
    product.on('news', (news) => {
      if (receiver.playing === playing) this.show(receiver, playing, news);
    });
    product.start();
    this.log.info(borrowed ? 'room plays a source of a product' : 'room taken along by a product', { zoneId: receiver.zoneId, leader: session.leader, source: session.source });
    this.changed();
  }

  private hear(receiver: Receiver, { pcm, playAt, sampleRate }: AudioChunk): void {
    const { playing } = receiver;
    if (!playing || playing.left || playAt === null || !this.receivers.has(receiver.zoneId)) return;
    const { heard } = receiver;
    if (heard && (heard.pcm.sampleRate !== sampleRate || heard.pcm.stream.writableLength > MOST_BYTES)) this.silence(receiver);
    const at = performance.now() + Number(playAt - process.hrtime.bigint()) / 1e6;
    const current = receiver.heard ?? this.sound(receiver, sampleRate);
    current.pcm.push(pcm, at);
    if (current !== heard) this.play(receiver, playing, current);
    current.lastAt = performance.now();
  }

  private sound(receiver: Receiver, sampleRate: number): Heard {
    const heard: Heard = {
      pcm: new TimedPcm(sampleRate),
      lastAt: performance.now(),
      filler: setInterval(() => {
        if (performance.now() - heard.lastAt < PAUSED_MS) {
          heard.pcm.fill(performance.now() + LATEST_MS);
          return;
        }
        this.pause(receiver);
      }, FILL_EVERY_MS),
    };
    receiver.heard = heard;
    return heard;
  }

  private play(receiver: Receiver, playing: Playing, { pcm }: Heard): void {
    const { session, leader } = playing;
    playing.paused = false;
    this.controller?.startPlayback(
      receiver.zoneId,
      LABEL,
      {
        kind: 'pipe',
        path: `beolink-${receiver.zoneId}`,
        format: 's16le',
        sampleRate: pcm.sampleRate,
        channels: 2,
        realTime: false,
        stream: pcm.stream,
        heardAlong: { nextAt: () => pcm.nextAt() },
      },
      {
        title: leader.source.name ?? 'BeoLink',
        artist: '',
        album: '',
        station: leader.source.name ?? 'BeoLink',
        audiopath: `beolink://${session.source}/${session.leader}`,
      },
    );
    if (playing.shown) this.controller?.updateMetadata(receiver.zoneId, playing.shown);
  }

  private show(receiver: Receiver, playing: Playing, news: ProductNews): void {
    const { zoneId } = receiver;
    if (news.type === 'source') {
      const { source } = news;
      playing.tells ||= source.id === `${playing.session.source}:${playing.session.leader}`;
      if (!source.name || !playing.tells) return;
      playing.leader = {
        ...playing.leader,
        ...(source.product ? { name: source.product } : {}),
        source: { id: playing.session.source, name: source.name, ...(source.type ? { type: source.type } : {}), ...(source.category ? { category: source.category } : {}) },
      };
      this.controller?.updateMetadata(zoneId, { station: source.name });
      this.changed();
    } else if (!playing.tells) {
      return;
    } else if (news.type === 'track') {
      playing.shown = { title: news.title, artist: news.artist ?? '', album: news.album ?? '', coverurl: news.image ?? '', ...(news.duration ? { duration: news.duration } : {}) };
      this.controller?.updateMetadata(zoneId, playing.shown);
    } else if (news.type === 'station') {
      playing.shown = { title: news.name, artist: news.text ?? '', album: '', station: playing.leader.source.name ?? '', coverurl: news.image ?? '', isRadio: true };
      this.controller?.updateMetadata(zoneId, playing.shown);
    } else if (news.type === 'progress' && news.position !== undefined && !playing.paused) {
      this.controller?.updateTiming(zoneId, news.position, news.duration ?? 0);
    }
  }

  private pause(receiver: Receiver): void {
    this.silence(receiver);
    if (receiver.playing) receiver.playing.paused = true;
    this.controller?.pausePlayback(receiver.zoneId);
  }

  /** Lets go of the audio, not of the session: what comes next begins anew. */
  private silence(receiver: Receiver): void {
    const { heard } = receiver;
    if (!heard) return;
    receiver.heard = null;
    clearInterval(heard.filler);
    heard.pcm.stream.end();
  }

  private end(receiver: Receiver): void {
    this.silence(receiver);
    const { playing, zoneId } = receiver;
    if (!playing) return;
    receiver.playing = null;
    playing.product.stop();
    this.controller?.stopPlayback(zoneId);
    this.log.info('room no longer goes along with a product', { zoneId, leader: playing.session.leader });
    this.changed();
  }
}

const speakersOf = ({ inputs }: ZoneConfig): BeolinkUsbSpeakers | null => {
  const { type, serial } = inputs?.beolink?.speakers ?? {};
  return type && serial ? { type, serial } : null;
};

const keyOf = (id: string): string => id.slice(0, id.lastIndexOf(':'));

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
