import type { Choice, PlaybackCommand, Source } from '@sonn-audio/node-beolink';
import type { BeolinkNetwork, BeolinkShare } from '@/adapters/outputs/beolink/beolinkNetwork';
import type { BeoremoteCandidate } from '@/application/beoremote/beoremoteMenu';
import { lineInSource, resolveLineInEntries } from '@/domain/config/lineIn';
import { beolinkOutputOf } from '@/domain/outputs/beolinkOutputConfig';
import type { ConfigPort } from '@/ports/ConfigPort';
import { createLogger } from '@/shared/logging/logger';

/** Not just Sonn: the places music plays from have that name, and a product lists them all where it is linked. */
const NAME = 'Sonn Sources';
const RADIO: Source = { id: 'stations', name: 'Sonn Radio', kind: 'radio' };

export type BeolinkSharedPlaying = {
  /** What the radio has in a room, in order. */
  stations: (zoneId: number) => Promise<BeoremoteCandidate[]>;
  /** What a room is on. Some stations go by the name of their service, so not every one is known as radio. */
  playsNow: (zoneId: number) => { audiopath: string; isRadio: boolean } | null;
  /** Ends what a room plays, and takes it out of its group. */
  clear: (zoneId: number) => void;
  stop: (zoneId: number) => void;
  choose: (zoneId: number, action: BeoremoteCandidate['action']) => Promise<void>;
};

/**
 * The line-ins and the radio of this server as sources of the B&O products: one product to link them to, on their
 * own settings page, after which they stand among their own sources and in the B&O app. What is chosen there plays in
 * the room of that product, with the volume and the controls of the room.
 *
 * A line-in can be a source of such a product itself. That product then goes to its own.
 */
export class BeolinkSharedSources {
  private readonly log = createLogger('Input', 'BeoLinkSources');
  private playing: BeolinkSharedPlaying | null = null;
  private started = false;
  private share: BeolinkShare | null = null;
  private offered = '';
  /** The line-ins, by the id the products know them by. */
  private inputs = new Map<string, { inputId: string; jid: unknown }>();
  /** Which station a room was on last, and those there were. */
  private readonly last = new Map<number, { path: string; stations: ReadonlySet<string> }>();

  constructor(
    private readonly config: Pick<ConfigPort, 'getConfig'>,
    private readonly network: Pick<BeolinkNetwork, 'share' | 'keepChosen' | 'dropChosen' | 'onKey'>,
  ) {}

  public configure(playing: BeolinkSharedPlaying): void {
    this.playing = playing;
    this.network.onKey((zoneId, command) => this.step(zoneId, command));
  }

  public start(): void {
    this.started = true;
    this.sync();
  }

  /** The server stops; the products keep what they know of it. */
  public stop(): void {
    this.started = false;
    this.share = null;
  }

  /** Brings what is shared in line with the settings. */
  public sync(): void {
    if (!this.started) return;
    const config = this.config.getConfig();
    if (config.beolink?.sources !== true) {
      void this.share?.release();
      this.share = null;
      return;
    }
    const lineIns = resolveLineInEntries(config);
    this.inputs = new Map(lineIns.map(({ id, record }) => {
      const from = lineInSource(record);
      return [id.replace(/[^a-z\d-]/gi, '-'), { inputId: id, jid: from?.type === 'beolink' ? from.jid : null }];
    }));
    const sources: Source[] = [...lineIns.map(({ id, name }): Source => ({ id: id.replace(/[^a-z\d-]/gi, '-'), name, kind: 'linein' })), RADIO];
    const offered = JSON.stringify(sources);
    if (this.share && offered === this.offered) return;
    this.offered = offered;
    if (this.share) this.share.setSources(sources);
    else this.share = this.network.share(NAME, sources, (choice) => void this.choose(choice));
  }

  private async choose({ jid, source, play, refuse }: Choice): Promise<void> {
    const { playing } = this;
    const zoneId = this.config.getConfig().zones.find((zone) => beolinkOutputOf(zone)?.jid === jid)?.id;
    if (!playing || zoneId === undefined) {
      this.log.info('source chosen on a product that is not in a room', { jid, source: source.name });
      refuse();
      return;
    }
    this.log.info('source chosen on a product', { zoneId, source: source.name });
    const input = this.inputs.get(source.id);
    try {
      if (input?.jid === jid) {
        refuse();
        await playing.choose(zoneId, { kind: 'lineIn', inputId: input.inputId });
        return;
      }
      this.network.keepChosen(jid, { playback: play(), radio: source.kind === 'radio' }, () => playing.stop(zoneId));
      playing.clear(zoneId);
      if (source.kind === 'radio') await this.playStation(zoneId, 0);
      else if (input) await playing.choose(zoneId, { kind: 'lineIn', inputId: input.inputId });
    } catch (err) {
      this.log.warn('source chosen on a product did not start', { zoneId, source: source.name, message: err instanceof Error ? err.message : String(err) });
      this.network.dropChosen(jid);
    }
  }

  /** The station a room was on last, or one further along. */
  private async playStation(zoneId: number, by: number): Promise<void> {
    const { playing } = this;
    const stations = (await playing?.stations(zoneId)) ?? [];
    if (!playing || !stations.length) throw new Error('there are no stations');
    const pathOf = ({ action }: BeoremoteCandidate): string | null => ('audiopath' in action ? action.audiopath : null);
    const now = playing.playsNow(zoneId)?.audiopath;
    const isOn = (path: string | undefined): number => (path ? stations.findIndex((one) => pathOf(one) === path) : -1);
    const at = [isOn(now), isOn(this.last.get(zoneId)?.path)].find((index) => index >= 0) ?? 0;
    const station = stations[(at + by + stations.length) % stations.length]!;
    this.last.set(zoneId, { path: pathOf(station) ?? '', stations: new Set(stations.map((one) => pathOf(one) ?? '')) });
    await playing.choose(zoneId, station.action);
  }

  /** The keys of a product go through the stations in a room that is on one. */
  private step(zoneId: number, command: PlaybackCommand): boolean {
    const now = this.playing?.playsNow(zoneId);
    if ((command !== 'next' && command !== 'previous') || !now || !(now.isRadio || this.last.get(zoneId)?.stations.has(now.audiopath))) return false;
    this.playStation(zoneId, command === 'next' ? 1 : -1).catch((err: unknown) =>
      this.log.warn('no other station', { zoneId, message: err instanceof Error ? err.message : String(err) }));
    return true;
  }
}
