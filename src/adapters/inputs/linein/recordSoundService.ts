import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';
import { hearAlong } from '@/adapters/inputs/linein/hearAlong';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import { PassageMeter, addPassage, balanceOf, loudnessRange, nothingHeard, type Passage } from '@/application/audio/passageMeter';
import type { PcmFormat } from '@/application/audio/platterSpeed';
import type { ApiInputBalance } from '@/domain/zones/apiTypes';

/** What lies on or in a player, and when that was last certain. */
export type Lying = { id: string; at: number };
/** A record, or a CD. The sides are those of the last time it was played: an arm that was set right begins anew. */
type Known = { loudness: Passage['loudness']; seconds: number; left: number; right: number; played: number; at: number };
type Kept = Record<string, Record<string, Known>>;

const EVERY_MS = 10_000;
/** Less than this is a song or two, which says nothing about the whole. */
const RANGE_S = 10 * 60;
const BALANCE_S = 5 * 60;
/** One record can be cut to one side; it takes several to tell that the player is. */
const RECORDS = 3;
const LAST_RECORDS = 10;
/** After this long it is played another time. */
const APART_MS = 60 * 60_000;

/**
 * Hears of every record and every CD how much its loudness goes up and down, and of a player how its sides differ.
 *
 * Which record it is, is known some time after it began, so what is heard waits until it is certain whose it is. When
 * another one turns out to lie there nobody can tell where that began, and what waited is dropped.
 */
export class RecordSoundService {
  private readonly log = createLogger('Audio', 'RecordSound');
  private kept: Kept = {};
  private stopListening: (() => void) | null = null;
  private last: Promise<void> = Promise.resolve();

  constructor(
    private readonly registry: LineInIngestRegistry,
    private readonly deps: {
      file: string;
      collects: (inputId: string) => boolean;
      lying: (inputId: string) => Lying | null;
      formatOf: (inputId: string) => PcmFormat;
      everyMs?: number;
      now?: () => number;
    },
  ) {}

  public async load(): Promise<void> {
    const stored = await readJson<Kept>(this.deps.file);
    if (stored && typeof stored === 'object') this.kept = stored;
  }

  public start(): void {
    this.stopListening ??= hearAlong(this.registry, (inputId) => {
      if (!this.deps.collects(inputId)) return null;
      const meter = new PassageMeter(this.deps.formatOf(inputId));
      let waiting = nothingHeard();
      let was = this.deps.lying(inputId);
      let certain = false;
      const tick = (): void => {
        addPassage(waiting, meter.take());
        const is = this.deps.lying(inputId);
        if (was && is?.id !== was.id) {
          waiting = nothingHeard();
          certain = false;
        } else if (is && is.at !== was?.at) {
          this.add(inputId, is.id, waiting);
          waiting = nothingHeard();
          certain = true;
        }
        was = is;
      };
      return {
        hear: (chunk) => meter.feed(chunk),
        everyMs: this.deps.everyMs ?? EVERY_MS,
        tick,
        end: () => {
          tick();
          // The last song: nothing comes after it that says so once more.
          if (certain && was && waiting.seconds) this.add(inputId, was.id, waiting);
        },
      };
    });
  }

  public async stop(): Promise<void> {
    this.stopListening?.();
    this.stopListening = null;
    await this.last;
  }

  /** In LU; null until enough of it was heard. */
  public rangeOf(inputId: string, id: string): number | null {
    const known = this.kept[inputId]?.[id];
    if (!known || known.seconds < RANGE_S) return null;
    const range = loudnessRange({ ...known });
    return range === null ? null : Math.round(range);
  }

  /** Over the records that were played on it last; null until there are enough of them. */
  public balanceOf(inputId: string): ApiInputBalance | null {
    const found = Object.values(this.kept[inputId] ?? {})
      .filter(({ played }) => played >= BALANCE_S)
      .sort((a, b) => b.at - a.at)
      .slice(0, LAST_RECORDS)
      .flatMap((known) => balanceOf(known) ?? [])
      .sort((a, b) => a - b);
    if (found.length < RECORDS) return null;
    // The middle one, so that a single record that leans over does not count.
    const middle = (found[Math.floor((found.length - 1) / 2)]! + found[Math.ceil((found.length - 1) / 2)]!) / 2;
    return { difference: Math.round(middle * 10) / 10 || 0, records: found.length };
  }

  private add(inputId: string, id: string, heard: Passage): void {
    if (!heard.seconds) return;
    const now = (this.deps.now ?? Date.now)();
    const known = ((this.kept[inputId] ??= {})[id] ??= { loudness: {}, seconds: 0, left: 0, right: 0, played: 0, at: now });
    if (now - known.at > APART_MS) Object.assign(known, { left: 0, right: 0, played: 0 });
    addPassage(known, heard);
    known.played += heard.seconds;
    known.at = now;
    this.last = this.last
      .then(() => writeJson(this.deps.file, this.kept))
      .catch((error: unknown) => {
        this.log.warn('sound of a record not kept', { message: error instanceof Error ? error.message : String(error) });
      });
  }
}
