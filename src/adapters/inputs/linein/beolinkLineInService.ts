import { WebProduct, type AppLeader, type ProductCommand, type ProductNews, type ProductSource, type Signal } from '@sonn-audio/node-beolink';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import type { BeolinkLease, BeolinkNetwork } from '@/adapters/outputs/beolink/beolinkNetwork';
import { LINEIN_ID_START, lineInSource, resolveLineInEntries } from '@/domain/config/lineIn';
import { beolinkOutputOf, isSonnRoomJid } from '@/domain/outputs/beolinkOutputConfig';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { createLogger } from '@/shared/logging/logger';

/** A room that starts the line-in anew stops it first. */
const LET_GO_MS = 1_500;
const RETRY_MS = 10_000;
/** The other side of a record is on well within this; a product goes to sleep after a quarter of an hour or so. */
const REST_MS = 10 * 60_000;
/** On the line input of a Core a groove without music is at -35 to -50 dB, and a needle that is up at -90. */
const SIGNAL: Signal = { thresholdDb: -60, holdMs: 2_000 };

/** The part of a product's web interface used here; injectable for tests. */
export type BeolinkLineInProduct = Pick<WebProduct, 'start' | 'stop' | 'command' | 'sources' | 'choose'> & {
  on(event: 'news', listener: (news: ProductNews) => void): unknown;
};

/** A source of a product that can be a line-in. */
export type BeolinkLineInSource = { jid: string; product: string; source: string; name: string; type: string };

export type BeolinkLineInDeps = {
  configPort: Pick<ConfigPort, 'getConfig'>;
  network: Pick<BeolinkNetwork, 'open' | 'listenForSignal' | 'addressOf' | 'products'>;
  registry: Pick<LineInIngestRegistry, 'start' | 'stop'>;
  /** Whether a room plays the line-in. */
  isPlaying: (inputId: string) => boolean;
  /** Whether a room is on the line-in, playing or waiting for a sound. */
  isChosen: (inputId: string) => boolean;
  /** What is on, for the rooms that play the line-in. */
  show: (inputId: string, track: { title?: string; artist?: string; album?: string; coverurl?: string }) => void;
  /** Whether something sounds on it, also while no room is on the line-in; null while that is not known. */
  onSignal?: (inputId: string, signal: boolean | null) => void;
  /** How long a silent product is listened to without a room. */
  restMs?: number;
  /** A search on the network, for when BeoLink is not in use yet. */
  findProducts: () => Promise<{ jid: string; host: string; name: string }[]>;
  openProduct?: (address: string | (() => string)) => BeolinkLineInProduct;
};

type LineIn = {
  inputId: string;
  place: number;
  leader: AppLeader;
  lease: BeolinkLease;
  wanted: boolean;
  /** Ends the listening; there while the product is listened to. */
  leave: (() => Promise<void>) | null;
  signal: Signal | null;
  /** Listened to, and nothing sounds. */
  quiet: boolean;
  product: BeolinkLineInProduct | null;
  /** Tells what the product is on, for as long as the line-in is there. */
  doorman: BeolinkLineInProduct | null;
  /** The product is on this source, for whoever; null while it has not told. */
  isOn: boolean | null;
  /** It was silent for so long that it is left alone until the product goes to it anew. */
  rests: boolean;
  /** Ends listening for a signal only; there while no room is on the line-in and the product is on it. */
  watch: Promise<(() => Promise<void>) | null> | null;
  starting: boolean;
  since: number;
  letGo: NodeJS.Timeout | null;
  retry: NodeJS.Timeout | null;
};

const COMMANDS: ReadonlySet<string> = new Set<ProductCommand>(['play', 'pause', 'next', 'previous']);

/**
 * Sources of B&O products as line-ins: what is connected to a Core, or its radio, for every room. The sound comes
 * straight from the product, as it does to another one there. It comes for as long as a room plays the line-in, once
 * for all of them, and with the moments it has to sound at, so the rooms are in step with the product.
 */
export class BeolinkLineInService {
  private readonly log = createLogger('Audio', 'BeolinkLineIn');
  private readonly lineIns = new Map<string, LineIn>();
  private readonly openProduct: (address: string | (() => string)) => BeolinkLineInProduct;
  private started = false;

  constructor(private readonly deps: BeolinkLineInDeps) {
    this.openProduct = deps.openProduct ?? ((address) => new WebProduct(address));
  }

  public start(): void {
    this.started = true;
    this.refresh();
  }

  public stop(): void {
    this.started = false;
    for (const lineIn of [...this.lineIns.values()]) this.remove(lineIn);
  }

  /** Brings the line-ins in line with the settings. */
  public refresh(): void {
    if (!this.started) return;
    const wanted = new Map(resolveLineInEntries(this.deps.configPort.getConfig()).flatMap(({ id, record }, index) => {
      const leader = leaderOf(lineInSource(record));
      return leader ? [[id, { leader, place: LINEIN_ID_START + index, signal: signalOf(lineInSource(record), leader) }] as const] : [];
    }));
    for (const lineIn of [...this.lineIns.values()]) {
      const now = wanted.get(lineIn.inputId);
      if (now?.place !== lineIn.place || sourceIdOf(now.leader) !== sourceIdOf(lineIn.leader)) this.remove(lineIn);
      else if (lineIn.signal && now.signal) Object.assign(lineIn.signal, now.signal);
    }
    for (const [inputId, { leader, place, signal }] of wanted) {
      if (this.lineIns.has(inputId)) continue;
      this.lineIns.set(inputId, { inputId, place, leader, lease: this.deps.network.open(place), wanted: false, leave: null, signal, quiet: false, product: null, doorman: null, isOn: null, rests: false, watch: null, starting: false, since: 0, letGo: null, retry: null });
      if (signal) this.attend(this.lineIns.get(inputId)!);
    }
  }

  /** In the room of the product whose source it is: the product plays it by itself, not by way of us. */
  public playOnSpeaker(zoneId: number, inputId: string): boolean {
    const leader = this.lineIns.get(inputId)?.leader;
    const zone = this.deps.configPort.getConfig().zones.find(({ id }) => id === zoneId);
    const speaker = zone && beolinkOutputOf(zone);
    if (!leader || speaker?.jid !== leader.jid) return false;
    const address = this.deps.network.addressOf(leader.jid) ?? speaker.host;
    if (!address) return false;
    this.openProduct(address)
      .choose(sourceIdOf(leader))
      .catch((err: unknown) => this.log.warn('the product did not go to its own source', { zoneId, inputId, message: message(err) }));
    return true;
  }

  public requestStart(inputId: string): void {
    const lineIn = this.lineIns.get(inputId);
    if (!lineIn) return;
    lineIn.wanted = true;
    lineIn.rests = false;
    if (lineIn.letGo) clearTimeout(lineIn.letGo);
    lineIn.letGo = null;
    void this.listen(lineIn);
  }

  public requestStop(inputId: string): void {
    const lineIn = this.lineIns.get(inputId);
    if (!lineIn || lineIn.letGo) return;
    lineIn.letGo = setTimeout(() => {
      lineIn.letGo = null;
      if (!(lineIn.quiet ? this.deps.isChosen(inputId) : this.deps.isPlaying(inputId))) this.end(lineIn);
    }, LET_GO_MS);
    lineIn.letGo.unref();
  }

  /** Has the product do something, such as go to the next station. False when it is no source of a product. */
  public command(inputId: string, command: string): boolean {
    const lineIn = this.lineIns.get(inputId);
    if (!lineIn) return false;
    if (COMMANDS.has(command)) {
      lineIn.product?.command(command as ProductCommand).catch((err: unknown) => this.log.warn('the product did not take a command', { inputId, command, message: message(err) }));
    }
    return true;
  }

  /** What can be made a line-in: the sources the products let others hear. */
  public async sources(): Promise<BeolinkLineInSource[]> {
    const known = this.deps.network.products().flatMap((jid) => {
      const host = this.deps.network.addressOf(jid);
      return host ? [{ jid, host, name: jid }] : [];
    });
    const products = known.length > 0 ? known : (await this.deps.findProducts()).filter(({ jid }) => !isSonnRoomJid(jid));
    const found = await Promise.all(
      products.map(async ({ jid, host, name }) => {
        try {
          const sources = await this.openProduct(host).sources();
          return sources.filter((source) => source.shareable && source.jid === jid).map((source) => ({ jid, product: source.product ?? name, source: keyOf(source), name: source.name ?? keyOf(source), type: source.type ?? '' }));
        } catch (err) {
          this.log.debug('a product did not tell its sources', { jid, message: message(err) });
          return [];
        }
      }),
    );
    return found.flat();
  }

  private async listen(lineIn: LineIn): Promise<void> {
    if (lineIn.leave || lineIn.starting) return;
    const { inputId, leader, place } = lineIn;
    if (lineIn.retry) clearTimeout(lineIn.retry);
    lineIn.retry = null;
    lineIn.starting = true;
    lineIn.quiet = true;
    try {
      await this.endWatch(lineIn);
      let over = false;
      const leave = await this.deps.network.listenForSignal(
        place,
        leader,
        lineIn.signal,
        (sound) => {
          if (!over) this.sounds(lineIn, sound);
        },
        (dismissed) => {
          over = true;
          this.ended(lineIn, dismissed);
        },
      );
      if (over) throw new Error('it ended at once');
      if (!this.isWanted(lineIn)) {
        this.silence(lineIn);
        await leave();
        return;
      }
      lineIn.leave = leave;
      lineIn.since = Date.now();
      if (lineIn.quiet) this.tell(lineIn, false);
      this.follow(lineIn);
      this.log.info('listening to a source of a product', { inputId, product: leader.name, source: leader.source.name, quiet: lineIn.quiet });
    } catch (err) {
      this.log.warn('source of a product not heard', { inputId, product: leader.name, source: leader.source.name, message: message(err) });
      this.silence(lineIn);
      this.again(lineIn);
    } finally {
      lineIn.starting = false;
    }
  }

  /** It is a line-in with a signal while something sounds; the product is listened to in between as well. */
  private sounds(lineIn: LineIn, sound: PlaybackSource | null): void {
    if (!this.isWanted(lineIn)) return;
    const { inputId } = lineIn;
    lineIn.quiet = !sound;
    this.tell(lineIn, Boolean(sound));
    if (sound?.kind === 'pipe' && sound.stream) {
      this.deps.registry.start(inputId, sound.stream, {
        format: { sampleRate: sound.sampleRate ?? 48_000, channels: 2, bitDepth: 16, pcmFormat: 's16le' },
        nextAt: sound.heardAlong?.nextAt,
      });
    } else this.deps.registry.stop(inputId, 'beolink-silent');
  }

  private isWanted(lineIn: LineIn): boolean {
    return lineIn.wanted && this.isThere(lineIn);
  }

  /** A line input has nothing to tell; a radio has its station and what is on. */
  private follow(lineIn: LineIn): void {
    const { inputId, leader } = lineIn;
    const address = this.deps.network.addressOf(leader.jid);
    if (!address) return;
    const product = this.openProduct(address);
    lineIn.product = product;
    // It begins with what it was on before.
    let tells = false;
    product.on('news', (news) => {
      if (lineIn.product !== product) return;
      if (news.type === 'source') tells = news.source.id === sourceIdOf(leader);
      else if (tells && news.type === 'track') this.deps.show(inputId, { title: news.title, artist: news.artist ?? '', album: news.album ?? '', coverurl: news.image ?? '' });
      else if (tells && news.type === 'station') this.deps.show(inputId, { title: news.name, artist: news.text ?? '', album: '', coverurl: news.image ?? '' });
    });
    product.start();
  }

  /** The product stopped it, went on in another format, or someone took this listener out there. */
  private ended(lineIn: LineIn, dismissed: boolean): void {
    if (!lineIn.leave) return;
    // Asked again it would leave what it went on to, for a source without a sound.
    const over = dismissed || lineIn.quiet;
    const again = !over && Date.now() - lineIn.since > RETRY_MS && this.deps.isPlaying(lineIn.inputId);
    this.silence(lineIn);
    this.log.info('source of a product ended', { inputId: lineIn.inputId, dismissed, quiet: over && !dismissed });
    if (again) void this.listen(lineIn);
    else if (over) lineIn.wanted = false;
    else this.again(lineIn);
  }

  private again(lineIn: LineIn): void {
    if (!this.isWanted(lineIn) || lineIn.retry) return;
    lineIn.retry = setTimeout(() => {
      lineIn.retry = null;
      if (lineIn.wanted) void this.listen(lineIn);
    }, RETRY_MS);
    lineIn.retry.unref();
  }

  private silence(lineIn: LineIn): void {
    lineIn.leave = null;
    lineIn.quiet = false;
    lineIn.product?.stop();
    lineIn.product = null;
    this.tell(lineIn, lineIn.isOn === false ? false : null);
    this.deps.registry.stop(lineIn.inputId, 'beolink-ended');
  }

  private end(lineIn: LineIn): void {
    lineIn.wanted = false;
    if (lineIn.letGo) clearTimeout(lineIn.letGo);
    if (lineIn.retry) clearTimeout(lineIn.retry);
    lineIn.letGo = lineIn.retry = null;
    const { leave } = lineIn;
    if (!leave) return;
    this.silence(lineIn);
    void leave()
      .catch((err: unknown) => this.log.debug('session not left cleanly', { inputId: lineIn.inputId, message: message(err) }))
      .then(() => this.watch(lineIn));
  }

  /**
   * A turntable is put on by hand, whether a room is on it or not. The product goes to its line input by itself then,
   * and stays there long after the last sound, so what it says it plays is no signal. For as long as it is on this
   * source, and only then, it is listened to: asked for a source it is not on, it would leave what it plays. After a
   * long silence it is let go, for with a listener it would not go to sleep.
   */
  private attend(lineIn: LineIn): void {
    const address = this.deps.network.addressOf(lineIn.leader.jid);
    if (!address) {
      setTimeout(() => this.isThere(lineIn) && this.attend(lineIn), RETRY_MS).unref();
      return;
    }
    lineIn.doorman = this.openProduct(() => this.deps.network.addressOf(lineIn.leader.jid) ?? address);
    lineIn.doorman.on('news', (news) => {
      if (news.type !== 'source' || !this.isThere(lineIn)) return;
      const was = lineIn.isOn;
      lineIn.isOn = news.source.id === sourceIdOf(lineIn.leader) && news.state !== 'stop';
      if (!lineIn.isOn) lineIn.rests = false;
      if (lineIn.isOn && lineIn.wanted) void this.listen(lineIn);
      else if (lineIn.isOn) this.watch(lineIn);
      else if (was && lineIn.signal && lineIn.leave) void this.wentOff(lineIn);
      else if (lineIn.watch) void this.endWatch(lineIn).then(() => this.tell(lineIn, false));
      else if (!lineIn.leave) this.tell(lineIn, false);
    });
    lineIn.doorman.start();
  }

  /**
   * The product was switched off or went to something else. It sends nothing any more, and does not tell its
   * listeners. A room that is on the line-in waits, and is there again once the product goes back to it.
   */
  private async wentOff(lineIn: LineIn): Promise<void> {
    const { leave, inputId } = lineIn;
    this.log.info('the product is no longer on its source', { inputId, product: lineIn.leader.name });
    this.silence(lineIn);
    lineIn.quiet = true;
    await leave?.().catch((err: unknown) => this.log.debug('session not left cleanly', { inputId, message: message(err) }));
  }

  private watch(lineIn: LineIn): void {
    if (!lineIn.signal || !lineIn.isOn || lineIn.rests || !this.isThere(lineIn) || lineIn.wanted || lineIn.watch || lineIn.leave || lineIn.starting) return;
    const { inputId, leader, place } = lineIn;
    let sounds = false;
    let over = false;
    let silence: NodeJS.Timeout | undefined;
    const heard = (sound: boolean): void => {
      sounds = sound;
      clearTimeout(silence);
      if (!sound) {
        silence = setTimeout(() => {
          if (over || lineIn.watch !== watch) return;
          lineIn.rests = true;
          void this.endWatch(lineIn).then(() => lineIn.rests && lineIn.isOn && this.tell(lineIn, null));
        }, this.deps.restMs ?? REST_MS);
        silence.unref();
      }
      this.tell(lineIn, sound);
    };
    const watch: LineIn['watch'] = this.deps.network
      .listenForSignal(
        place,
        leader,
        lineIn.signal,
        (sound) => {
          if (over || lineIn.watch !== watch) return;
          // Only whether there is any matters.
          if (sound?.kind === 'pipe') sound.stream?.resume();
          heard(sound !== null);
        },
        (dismissed) => {
          over = true;
          clearTimeout(silence);
          if (lineIn.watch !== watch) return;
          lineIn.watch = null;
          this.tell(lineIn, null);
          // Taken out there: not again until the product goes to it anew.
          if (dismissed) lineIn.rests = true;
          else setTimeout(() => this.watch(lineIn), RETRY_MS).unref();
        },
      )
      .then((leave) => {
        if (!over && lineIn.watch === watch && !sounds) heard(false);
        this.log.info('waiting for a sound on a source of a product', { inputId, product: leader.name, source: leader.source.name });
        return leave;
      })
      .catch((err: unknown) => {
        this.log.debug('no word on whether a source of a product sounds', { inputId, message: message(err) });
        if (lineIn.watch === watch) {
          lineIn.watch = null;
          setTimeout(() => this.watch(lineIn), RETRY_MS).unref();
        }
        return null;
      });
    lineIn.watch = watch;
  }

  private async endWatch(lineIn: LineIn): Promise<void> {
    const { watch } = lineIn;
    lineIn.watch = null;
    const leave = await watch;
    await leave?.().catch((err: unknown) => this.log.debug('session not left cleanly', { inputId: lineIn.inputId, message: message(err) }));
  }

  private isThere(lineIn: LineIn): boolean {
    return this.lineIns.get(lineIn.inputId) === lineIn;
  }

  private tell(lineIn: LineIn, signal: boolean | null): void {
    if (this.isThere(lineIn)) this.deps.onSignal?.(lineIn.inputId, signal);
  }

  private remove(lineIn: LineIn): void {
    this.tell(lineIn, null);
    this.lineIns.delete(lineIn.inputId);
    lineIn.doorman?.stop();
    void this.endWatch(lineIn);
    this.end(lineIn);
    lineIn.lease.release();
  }
}

/** The product and its source, from the `source` of a line-in; null for a line-in of another kind. */
function leaderOf(source: Record<string, unknown> | null): AppLeader | null {
  if (source?.type !== 'beolink') return null;
  const text = (key: string): string | undefined => (typeof source[key] === 'string' && source[key].trim() ? source[key].trim() : undefined);
  const jid = text('jid');
  const id = text('source');
  return jid && id ? { jid, name: text('product'), source: { id, name: text('sourceName'), type: text('sourceType') } } : null;
}

/** What counts as a sound on it. A radio always has one: a pause in a talk is part of it. */
function signalOf(source: Record<string, unknown> | null, { source: { type } }: AppLeader): Signal | null {
  if (type?.includes('RADIO')) return null;
  const number = (key: string, otherwise: number): number => (typeof source?.[key] === 'number' && Number.isFinite(source[key]) ? source[key] : otherwise);
  return { thresholdDb: number('vad_threshold_db', SIGNAL.thresholdDb), holdMs: number('vad_hold_ms', SIGNAL.holdMs) };
}

const sourceIdOf = ({ jid, source }: AppLeader): string => `${source.id}:${jid}`;

const keyOf = ({ id }: ProductSource): string => id.slice(0, id.lastIndexOf(':'));

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
