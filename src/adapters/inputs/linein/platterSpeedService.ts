import { hearAlong } from '@/adapters/inputs/linein/hearAlong';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import { PlatterSpeedMeter, type PcmFormat } from '@/application/audio/platterSpeed';
import type { ApiPlatterSpeed as PlatterSpeed } from '@/domain/zones/apiTypes';

/** A record changes speed slowly, if at all. */
const EVERY_MS = 10_000;

/** Listens along to the turntables that play, and knows how fast they turn. */
export class PlatterSpeedService {
  private readonly speeds = new Map<string, PlatterSpeed | null>();
  private stopListening: (() => void) | null = null;

  constructor(
    private readonly registry: LineInIngestRegistry,
    private readonly deps: { isTurntable: (inputId: string) => boolean; formatOf: (inputId: string) => PcmFormat; everyMs?: number },
  ) {}

  public start(): void {
    this.stopListening ??= hearAlong(this.registry, (inputId) => {
      if (!this.deps.isTurntable(inputId)) return null;
      const meter = new PlatterSpeedMeter(this.deps.formatOf(inputId));
      return {
        hear: (chunk) => meter.feed(chunk),
        everyMs: this.deps.everyMs ?? EVERY_MS,
        tick: () => this.speeds.set(inputId, meter.measure()),
        end: () => this.speeds.delete(inputId),
      };
    });
  }

  public stop(): void {
    this.stopListening?.();
    this.stopListening = null;
  }

  /** Null while nothing plays on it, and until that was heard for most of a minute. */
  public speedOf(inputId: string): PlatterSpeed | null {
    return this.speeds.get(inputId) ?? null;
  }
}
