import { WebProduct, type AppLeader, type ProductCommand, type ProductNews, type ProductSource } from '@sonn-audio/node-beolink';
import { clampVolumeForZone } from '@/application/zones/helpers/stateHelpers';
import type { ExternalTakeover, SpeakerGroup, ZoneStateController } from '@/application/zones/state/StateController';
import type { ZoneConfig } from '@/domain/config/types';
import { primaryZoneOutput } from '@/domain/config/zoneOutput';
import { beolinkOutputOf, isSonnRoomJid } from '@/domain/outputs/beolinkOutputConfig';
import { AudioType } from '@/domain/zones/enums';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { HeardEnd, HeardSource } from '@/ports/types/heardSource';
import { createLogger } from '@/shared/logging/logger';
import { withCoverRevision } from '@/shared/coverArt';

/** What is known of the products on the BeoLink network. */
export type BeolinkProducts = {
  /** Where a product is now. */
  addressOf(jid: string): string | undefined;
  /** Whether a product plays our music, at the level of its room. */
  hasRoomLevel(jid: string): boolean;
  /** A product says its level, before it has that of its room. */
  saysLevel(jid: string, level: number): void;
  /** The sound of a source a product plays, for `rooms`. */
  listenAlong(zoneId: number, leader: AppLeader, rooms: number[], onEnd: HeardEnd): Promise<HeardSource>;
  /** While something was chosen on a product, which may be of the queue we put in it: whether it was. */
  isChoosing?(jid: string): Promise<boolean> | null;
  /** The level the output of a room last gave the product, and when. */
  askedLevel?(jid: string): { level: number; at: number } | null;
};

type BeoLinkControllerOptions = {
  zone: ZoneConfig;
  onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
  onExternalTakeover?: (zoneId: number, takeover: ExternalTakeover) => void;
  hasOwnSession?: () => boolean;
  /** The product began or ended to play along with another, or another with it. */
  onSpeakerGroup?: (zoneId: number) => void;
  products?: BeolinkProducts;
};

const COMMANDS: Record<string, ProductCommand> = {
  play: 'play',
  resume: 'play',
  pause: 'pause',
  stop: 'stop',
  next: 'next',
  queueplus: 'next',
  skip: 'next',
  previous: 'previous',
  prev: 'previous',
  queueminus: 'previous',
  groupjoin: 'join',
  groupjoinmany: 'join',
  groupleave: 'leave',
  groupleavemany: 'leave',
  repeat: 'repeat',
  shuffle: 'shuffle',
};
/** While somebody moves a fader the product still tells of the levels before; what it says last counts after this. */
const LEVEL_SETTLES_MS = 1000;
const WITH_PARAMETER: ReadonlySet<ProductCommand> = new Set(['join', 'leave', 'repeat', 'shuffle']);

/**
 * Follows a Bang & Olufsen product and passes on the controls of its room, whatever the room plays
 * through: what the product plays by itself, and its level.
 *
 * In a room that plays over BeoLink the product repeats what it gets from us. Of that only the level
 * is news, and at a pause it says nothing about the track we hold.
 */
export class BeoLinkStateController implements ZoneStateController {
  private readonly log = createLogger('Zones', 'StateController:BeoLink');
  private readonly zone: ZoneConfig;
  private readonly product: WebProduct | null;
  /** The product, in a room that plays over BeoLink. */
  private readonly jid: string | null;
  /** Whose source the product plays, in a room that plays over BeoLink. */
  private plays: 'ours' | 'other' | 'nothing' = 'nothing';
  private source: ProductSource | null = null;
  /** Who play along, as the product says. */
  private listeners: string[] | undefined;
  private readonly cover = new CoverRevision();
  private sourceName = '';
  /** The source whose name the room shows. */
  private shown: string | null = null;
  private audiotype: number | null = null;
  /** What the product said since something was chosen on it. */
  private kept: ProductNews[] | null = null;
  private levelTimer: NodeJS.Timeout | null = null;
  /** The connection is lost, and that was told. */
  private isLost = false;

  constructor(private readonly options: BeoLinkControllerOptions) {
    this.zone = options.zone;
    const jid = beolinkOutputOf(options.zone)?.jid ?? null;
    this.jid = jid;
    const address = productAddress(options.zone);
    const now = (): string | undefined => (jid ? options.products?.addressOf(jid) : undefined);
    this.product = address || jid ? new WebProduct(() => now() ?? address ?? '') : null;
    this.product?.on('news', (news) => this.hear(news));
    this.product?.on('online', () => {
      this.isLost = false;
      this.log.info('beolink state stream active', { zoneId: this.zone.id, product: this.product?.origin });
    });
    this.product?.on('offline', ({ reason, retryMs }) => {
      // It is tried again every few seconds, for as long as the product is off.
      if (!this.isLost) this.log.warn('beolink state stream lost; reconnecting', { zoneId: this.zone.id, reason, retryMs });
      this.isLost = true;
    });
  }

  public start(): void {
    if (!this.product) {
      this.log.warn('state controller beolink enabled but zone output has no usable host/ip', { zoneId: this.zone.id });
      return;
    }
    this.product.start();
  }

  public stop(): void {
    this.product?.stop();
    this.forgetLevel();
  }

  public handleCommand(command: string, payload?: string): boolean {
    const name = command.trim().toLowerCase();
    const parameter = payload?.trim() || undefined;
    const action = COMMANDS[name];
    const leaves = this.follows !== null && (action === 'stop' || action === 'leave' || name === 'off');
    if (this.jid && !this.isForProduct(action === undefined)) return false;
    let work: Promise<void> | undefined;
    if (leaves) {
      // A stop on a product that plays along would go to the one that plays, and to all others with it.
      work = this.product?.letGo();
    } else if (action) {
      work = this.product?.command(action, WITH_PARAMETER.has(action) ? parameter : undefined);
    } else if ((name === 'volume' || (name === 'volume_set' && this.plays === 'other' && this.jid)) && parameter && Number.isFinite(Number(payload))) {
      // The level of a group comes as `volume_set`, which the output passes on only while it plays.
      work = this.setVolume(Number(payload), /^[+-]/.test(parameter ?? ''));
    } else {
      return false;
    }
    work?.then(
      () => this.log.info('beolink command sent', { zoneId: this.zone.id, command, payload }),
      (err: unknown) => this.log.warn('beolink command failed', { zoneId: this.zone.id, command, payload, message: err instanceof Error ? err.message : String(err) }),
    );
    return true;
  }

  /**
   * In a room that plays over BeoLink: whether a control is for the product. At rest it is for the room, which
   * plays its own queue and keeps the level for when the product plays it.
   */
  private isForProduct(isVolume: boolean): boolean {
    if (this.plays === 'other') return this.options.hasOwnSession?.() !== true;
    return this.hasRoomLevel && isVolume;
  }

  /** A product that comes to our music, as a television that wakes, has a level of its own until it gets that of the room. */
  private get hasRoomLevel(): boolean {
    return this.plays === 'ours' && this.jid !== null && this.options.products?.hasRoomLevel(this.jid) !== false;
  }

  private async setVolume(level: number, isStep: boolean): Promise<void> {
    const { product } = this;
    if (!product) return;
    // Over AirPlay the output keeps to the most the room may have.
    const most = this.jid ? clampVolumeForZone(this.zone, 100) : Infinity;
    if (isStep) await product.stepLevel(level, most);
    else await product.setLevel(Math.min(most, level));
  }

  private hear(news: ProductNews): void {
    if (news.type !== 'volume' && this.keep(news)) return;
    const followed = this.follows !== null;
    if (this.jid && !this.isNewsToUs(news)) return;
    if (news.type === 'volume' && this.isSettling(news)) return;
    if (news.type === 'ended') {
      // An input such as a turntable says its track has ended while it plays on.
      if (this.audiotype === AudioType.LineIn || this.audiotype === AudioType.Bluetooth) return;
      this.cover.forget();
    }
    const patch = this.toPatch(news);
    // While it played along the room showed what the other plays, and that goes on.
    if (followed && this.plays === 'nothing') patch.mode = 'stop';
    if (news.type === 'source') {
      // Its name is all there is to show, so nothing of what played before may stay. Bluetooth and radio still tell
      // more after it, which their source said again must not take away; an input never does.
      if (patch.title !== undefined && (patch.audiotype === AudioType.LineIn || news.source.id !== this.shown)) {
        Object.assign(patch, NOTHING_KNOWN);
        this.cover.clear();
      }
      this.shown = news.source.id;
      this.audiotype = patch.audiotype ?? null;
    }
    else this.audiotype = patch.audiotype ?? this.audiotype;
    if (patch.sourceName?.trim()) this.sourceName = patch.sourceName.trim();
    else if ((news.type === 'progress' || news.type === 'track') && this.sourceName) patch.sourceName = this.sourceName;
    // An input has no track to show, only its name.
    if (news.type === 'progress' && (patch.audiotype === AudioType.LineIn || patch.audiotype === AudioType.Bluetooth) && this.sourceName) {
      patch.title = this.sourceName;
      patch.station = '';
    }
    // How long an input has been on, which can be months, is no place in a track.
    if (news.type === 'progress' && patch.audiotype === AudioType.LineIn) delete patch.time;
    // Its level was not the room's until now.
    if (this.jid && this.plays === 'other' && news.type === 'source' && this.product?.level != null) patch.volume = this.product.level;
    this.cover.apply(patch, news.type === 'track');
    if (Object.keys(patch).length > 0) this.options.onStatePatch(this.zone.id, patch);
  }

  /**
   * A product that goes to an item of our queue plays it by itself for a moment, until it is back with us. That is
   * not a source of its own that takes the room over, so what it says is kept until it is known what was chosen.
   */
  private keep(news: ProductNews): boolean {
    if (this.kept) {
      this.kept.push(news);
      return true;
    }
    const choosing = this.jid ? this.options.products?.isChoosing?.(this.jid) : null;
    if (!choosing) return false;
    this.kept = [news];
    void choosing.then((isOurs) => {
      const kept = this.kept ?? [];
      this.kept = null;
      if (!isOurs) for (const one of kept) this.hear(one);
    });
    return true;
  }

  /** Whether this is a level from before the one that was just asked for. Without better news it is heard later. */
  private isSettling(news: Extract<ProductNews, { type: 'volume' }>): boolean {
    this.forgetLevel();
    const [asked] = [this.product?.asked, this.jid ? this.options.products?.askedLevel?.(this.jid) : null]
      .filter((one) => one != null)
      .sort((a, b) => b.at - a.at);
    const left = asked && asked.level !== news.level ? asked.at + LEVEL_SETTLES_MS - Date.now() : 0;
    if (left <= 0) return false;
    this.levelTimer = setTimeout(() => this.hear(news), left);
    return true;
  }

  private forgetLevel(): void {
    if (this.levelTimer) clearTimeout(this.levelTimer);
    this.levelTimer = null;
  }

  /** The product whose source this one plays along with. */
  private get follows(): string | null {
    const jid = this.source?.jid;
    return this.jid && this.plays === 'other' && jid && jid !== this.jid ? jid : null;
  }

  public getSpeakerGroup(): SpeakerGroup | null {
    return this.jid && this.plays !== 'ours' ? { playerId: this.jid, coordinatorId: this.follows ?? this.jid, memberIds: this.listeners } : null;
  }

  public getSpeakerId(): string | null {
    return this.jid;
  }

  public getLinkableSource(): string | null {
    return this.jid && this.plays === 'other' && !this.follows && this.source?.linkable ? this.source.id : null;
  }

  public playsNothing(): boolean {
    return this.plays === 'nothing';
  }

  public async takeAlong(speakerId: string): Promise<void> {
    await this.product?.takeAlong(speakerId);
  }

  public getOwnSource(): string | null {
    const { source } = this;
    return this.plays === 'other' && source?.shareable && source.jid ? source.id : null;
  }

  public hearOwnSource(rooms: number[], onEnd: HeardEnd): Promise<HeardSource> {
    const { source } = this;
    const { products } = this.options;
    if (!products || !this.getOwnSource()) return Promise.reject(new Error('the product plays nothing others may hear'));
    const { jid, id, name, type, category, product } = source!;
    return products.listenAlong(this.zone.id, { jid: jid!, ...(product ? { name: product } : {}), source: { id: id.split(':')[0]!, name, type, category } }, rooms, onEnd);
  }

  /** In a room that plays over BeoLink: whether this is about the product, and not our own music coming back. */
  private isNewsToUs(news: ProductNews): boolean {
    const session = this.options.hasOwnSession?.() === true;
    if (news.type === 'source') {
      const { source } = news;
      const before = this.plays;
      const group = `${this.follows} ${this.listeners}`;
      this.source = source;
      this.listeners = news.listeners;
      this.plays = !source.id ? 'nothing' : isSonnRoomJid(source.jid ?? source.id) ? 'ours' : 'other';
      if (`${this.follows} ${this.listeners}` !== group) this.options.onSpeakerGroup?.(this.zone.id);
      // Also while we are paused. A source that already played is the one we are about to replace.
      if (before !== 'other' && this.plays === 'other' && session) {
        const input = INPUTS.has(source.type?.toUpperCase() ?? '');
        this.options.onExternalTakeover?.(this.zone.id, { mediaUrl: '', sourceName: source.name ?? '', input });
        return true;
      }
    }
    if (news.type === 'listeners') {
      this.listeners = news.listeners;
      this.options.onSpeakerGroup?.(this.zone.id);
      return false;
    }
    if (news.type === 'volume') {
      // Let go, the product returns to a level of its own, which is not the one the room goes on at.
      if (this.plays !== 'other' && !this.hasRoomLevel) {
        if (this.jid) this.options.products?.saysLevel(this.jid, news.level);
        return false;
      }
      const most = clampVolumeForZone(this.zone, news.level);
      if (news.level <= most) return true;
      void this.product?.setLevel(most).catch(() => undefined);
      return false;
    }
    return this.plays !== 'ours' && !session;
  }

  private toPatch(news: ProductNews): Partial<ZoneState> {
    switch (news.type) {
      case 'source':
        return { ...sourcePatch(news.source), ...modePatch(news.state) };
      case 'track':
        return {
          ...(news.title ? { title: news.title } : {}),
          ...(news.artist ? { artist: news.artist } : {}),
          ...(news.album ? { album: news.album } : {}),
          ...(news.source ? { sourceName: news.source } : {}),
          ...(news.station ? { station: news.station } : {}),
          ...(news.image ? { coverurl: news.image } : {}),
          ...(news.duration !== undefined ? { duration: news.duration } : {}),
          ...itemPatch(news.item),
        };
      case 'station':
        return {
          title: news.text || news.name || this.sourceName,
          artist: '',
          album: '',
          station: news.name ?? '',
          ...(news.image ? { coverurl: news.image } : {}),
        };
      case 'progress':
        return {
          ...modePatch(news.state),
          ...itemPatch(news.item),
          ...(news.duration !== undefined ? { duration: news.duration } : {}),
          ...(news.position !== undefined ? { time: news.position } : {}),
        };
      case 'listeners':
        return {};
      case 'ended':
        return modePatch('stop');
      case 'volume':
        return { volume: news.level };
    }
  }
}

function modePatch(mode: 'play' | 'pause' | 'stop' | undefined): Partial<ZoneState> {
  return mode ? { mode, power: 'on', clientState: 'on' } : {};
}

function sourcePatch(source: ProductSource): Partial<ZoneState> {
  // A source of the product detaches the queue the zone played from.
  const patch: Partial<ZoneState> = { audiopath: '' };
  const type = source.type?.toUpperCase() ?? '';
  const isAirPlay = type === 'AIRPLAY' || source.id.toLowerCase().startsWith('airplay:');
  if (source.name) {
    patch.sourceName = source.name;
    // A source with tracks names those; any other is all there is to show.
    if (type !== 'AIRPLAY' && source.category?.toUpperCase() !== 'MUSIC') {
      patch.title = source.name;
      patch.station = '';
    }
  }
  if (isAirPlay) return { ...patch, ...AIRPLAY };
  if (type === 'BLUETOOTH') patch.audiotype = AudioType.Bluetooth;
  else if (INPUTS.has(type)) patch.audiotype = AudioType.LineIn;
  if (patch.audiotype !== undefined && source.name) {
    patch.title = source.name;
    patch.station = '';
  }
  return patch;
}

/** For a source that has no track. */
const NOTHING_KNOWN: Partial<ZoneState> = { artist: '', album: '', coverurl: '', duration: 0, time: 0 };
/** Marked as from outside, so the rest of the server treats it as an AirPlay input. */
const AIRPLAY = { audiotype: AudioType.AirPlay, audiopath: 'airplay://external' };
/** What is wired to the product is a line-in to Loxone. */
const INPUTS: ReadonlySet<string> = new Set(['HDMI', 'AUX', 'ANALOG', 'LINEIN', 'LINE_IN', 'LINE IN', 'OPTICAL', 'TOSLINK', 'SPDIF', 'COAX']);

function itemPatch(item = ''): Partial<ZoneState> {
  const id = item.trim().toLowerCase();
  if (id === 'airplay') return { ...AIRPLAY };
  if (id === 'aux' || id.startsWith('hdmi')) return { audiotype: AudioType.LineIn };
  if (id === 'bluetooth' || id === 'bt') return { audiotype: AudioType.Bluetooth };
  return {};
}

function productAddress(zone: ZoneConfig): string | null {
  const output = (primaryZoneOutput(zone) ?? {}) as Record<string, unknown>;
  for (const key of ['host', 'ip', 'address']) {
    const value = output[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  try {
    return new URL(String(output.controlUrl)).hostname || null;
  } catch {
    return null;
  }
}

/**
 * A product keeps one address for its cover, whatever picture is there now. A number that goes up with
 * the track has the Loxone app fetch it again.
 */
class CoverRevision {
  private url = '';
  private track: Record<'title' | 'artist' | 'album', string> = { title: '', artist: '', album: '' };
  private revision = 0;

  public forget(): void {
    this.track = { title: '', artist: '', album: '' };
  }

  /** Another source: its songs do not have this cover, also when they come without one. */
  public clear(): void {
    this.forget();
    this.url = '';
  }

  public apply(patch: Partial<ZoneState>, isTrack: boolean): void {
    let isOther = false;
    for (const key of ['title', 'artist', 'album'] as const) {
      const value = patch[key]?.trim();
      if (value === undefined || value === this.track[key]) continue;
      this.track[key] = value;
      isOther = true;
    }
    const url = patch.coverurl?.trim() ?? '';
    const isNewUrl = url !== '' && url !== this.url;
    if (isNewUrl) this.url = url;
    if (isNewUrl || (isOther && isTrack)) this.revision += 1;
    if (this.url && (url || (isOther && isTrack))) patch.coverurl = withCoverRevision(this.url, { cb: String(this.revision), album: this.track.album || 'unknown' });
  }
}
