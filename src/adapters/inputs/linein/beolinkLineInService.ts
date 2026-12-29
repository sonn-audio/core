import { WebProduct, type AppLeader, type ProductCommand, type ProductNews, type ProductSource } from '@sonn-audio/node-beolink';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import type { BeolinkLease, BeolinkNetwork } from '@/adapters/outputs/beolink/beolinkNetwork';
import { LINEIN_ID_START, lineInSource, resolveLineInEntries } from '@/domain/config/lineIn';
import { beolinkOutputOf, isSonnRoomJid } from '@/domain/outputs/beolinkOutputConfig';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { HeardSource } from '@/ports/types/heardSource';
import { createLogger } from '@/shared/logging/logger';

/** A room that starts the line-in anew stops it first. */
const LET_GO_MS = 1_500;
const RETRY_MS = 10_000;

/** The part of a product's web interface used here; injectable for tests. */
export type BeolinkLineInProduct = Pick<WebProduct, 'start' | 'stop' | 'command' | 'sources' | 'choose'> & {
  on(event: 'news', listener: (news: ProductNews) => void): unknown;
};

/** A source of a product that can be a line-in. */
export type BeolinkLineInSource = { jid: string; product: string; source: string; name: string; type: string };

export type BeolinkLineInDeps = {
  configPort: Pick<ConfigPort, 'getConfig'>;
  network: Pick<BeolinkNetwork, 'open' | 'listenAlong' | 'addressOf' | 'products'>;
  registry: Pick<LineInIngestRegistry, 'start' | 'stop'>;
  /** Whether a room plays the line-in. */
  isPlaying: (inputId: string) => boolean;
  /** What is on, for the rooms that play the line-in. */
  show: (inputId: string, track: { title?: string; artist?: string; album?: string; coverurl?: string }) => void;
  /** A search on the network, for when BeoLink is not in use yet. */
  findProducts: () => Promise<{ jid: string; host: string; name: string }[]>;
  openProduct?: (address: string) => BeolinkLineInProduct;
};

type LineIn = {
  inputId: string;
  place: number;
  leader: AppLeader;
  lease: BeolinkLease;
  wanted: boolean;
  heard: HeardSource | null;
  product: BeolinkLineInProduct | null;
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
  private readonly openProduct: (address: string) => BeolinkLineInProduct;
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
      return leader ? [[id, { leader, place: LINEIN_ID_START + index }] as const] : [];
    }));
    for (const lineIn of [...this.lineIns.values()]) {
      const now = wanted.get(lineIn.inputId);
      if (now?.place !== lineIn.place || sourceIdOf(now.leader) !== sourceIdOf(lineIn.leader)) this.remove(lineIn);
    }
    for (const [inputId, { leader, place }] of wanted) {
      if (this.lineIns.has(inputId)) continue;
      this.lineIns.set(inputId, { inputId, place, leader, lease: this.deps.network.open(place), wanted: false, heard: null, product: null, starting: false, since: 0, letGo: null, retry: null });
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
    if (lineIn.letGo) clearTimeout(lineIn.letGo);
    lineIn.letGo = null;
    void this.listen(lineIn);
  }

  public requestStop(inputId: string): void {
    const lineIn = this.lineIns.get(inputId);
    if (!lineIn || lineIn.letGo) return;
    lineIn.letGo = setTimeout(() => {
      lineIn.letGo = null;
      if (!this.deps.isPlaying(inputId)) this.end(lineIn);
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
    if (lineIn.heard || lineIn.starting) return;
    const { inputId, leader, place } = lineIn;
    if (lineIn.retry) clearTimeout(lineIn.retry);
    lineIn.retry = null;
    lineIn.starting = true;
    try {
      let over = false;
      const heard = await this.deps.network.listenAlong(place, leader, [], (dismissed) => {
        over = true;
        this.ended(lineIn, dismissed);
      });
      if (over) throw new Error('it ended at once');
      if (!lineIn.wanted || this.lineIns.get(inputId) !== lineIn) {
        await heard.stop();
        return;
      }
      const { playbackSource } = heard;
      if (playbackSource.kind !== 'pipe' || !playbackSource.stream) throw new Error('no audio');
      lineIn.heard = heard;
      lineIn.since = Date.now();
      this.deps.registry.start(inputId, playbackSource.stream, {
        format: { sampleRate: playbackSource.sampleRate ?? 48_000, channels: 2, bitDepth: 16, pcmFormat: 's16le' },
        nextAt: playbackSource.heardAlong?.nextAt,
      });
      this.follow(lineIn);
      this.log.info('line-in plays a source of a product', { inputId, product: leader.name, source: leader.source.name });
    } catch (err) {
      this.log.warn('source of a product not heard', { inputId, product: leader.name, source: leader.source.name, message: message(err) });
      this.again(lineIn);
    } finally {
      lineIn.starting = false;
    }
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
    if (!lineIn.heard) return;
    const again = !dismissed && Date.now() - lineIn.since > RETRY_MS && this.deps.isPlaying(lineIn.inputId);
    this.silence(lineIn);
    this.log.info('source of a product ended', { inputId: lineIn.inputId, dismissed });
    if (again) void this.listen(lineIn);
    else if (dismissed) lineIn.wanted = false;
    else this.again(lineIn);
  }

  private again(lineIn: LineIn): void {
    if (!lineIn.wanted || lineIn.retry || this.lineIns.get(lineIn.inputId) !== lineIn) return;
    lineIn.retry = setTimeout(() => {
      lineIn.retry = null;
      if (lineIn.wanted) void this.listen(lineIn);
    }, RETRY_MS);
    lineIn.retry.unref();
  }

  private silence(lineIn: LineIn): void {
    lineIn.heard = null;
    lineIn.product?.stop();
    lineIn.product = null;
    this.deps.registry.stop(lineIn.inputId, 'beolink-ended');
  }

  private end(lineIn: LineIn): void {
    lineIn.wanted = false;
    if (lineIn.letGo) clearTimeout(lineIn.letGo);
    if (lineIn.retry) clearTimeout(lineIn.retry);
    lineIn.letGo = lineIn.retry = null;
    const { heard } = lineIn;
    if (!heard) return;
    this.silence(lineIn);
    void heard.stop().catch((err: unknown) => this.log.debug('session not left cleanly', { inputId: lineIn.inputId, message: message(err) }));
  }

  private remove(lineIn: LineIn): void {
    this.lineIns.delete(lineIn.inputId);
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

const sourceIdOf = ({ jid, source }: AppLeader): string => `${source.id}:${jid}`;

const keyOf = ({ id }: ProductSource): string => id.slice(0, id.lastIndexOf(':'));

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
