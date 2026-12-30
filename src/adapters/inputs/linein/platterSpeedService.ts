import { EventEmitter } from 'node:events';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import { PlatterSpeedMeter, type PcmFormat } from '@/application/audio/platterSpeed';
import type { ApiPlatterSpeed as PlatterSpeed } from '@/domain/zones/apiTypes';

/** A record changes speed slowly, if at all. */
const EVERY_MS = 10_000;

type Turning = { speed: PlatterSpeed | null; end: () => void };

/** Listens along to the turntables that play, and knows how fast they turn. */
export class PlatterSpeedService {
  private readonly turning = new Map<string, Turning>();
  private stopListening: (() => void) | null = null;

  constructor(
    private readonly registry: LineInIngestRegistry,
    private readonly deps: { isTurntable: (inputId: string) => boolean; formatOf: (inputId: string) => PcmFormat; everyMs?: number },
  ) {}

  public start(): void {
    this.stopListening ??= this.registry.onAnyStart(({ id }) => this.listen(id));
    for (const { id } of this.registry.getActiveSessions()) this.listen(id);
  }

  public stop(): void {
    this.stopListening?.();
    this.stopListening = null;
    for (const { end } of [...this.turning.values()]) end();
  }

  /** Null while nothing plays on it, and until that was heard for most of a minute. */
  public speedOf(inputId: string): PlatterSpeed | null {
    return this.turning.get(inputId)?.speed ?? null;
  }

  private listen(inputId: string): void {
    this.turning.get(inputId)?.end();
    const session = this.registry.getSession(inputId);
    if (!session || !this.deps.isTurntable(inputId)) return;
    const { stream } = session;
    const meter = new PlatterSpeedMeter(this.deps.formatOf(inputId));
    const hear = (chunk: Buffer): void => meter.feed(chunk);
    // Not `stream.on`, which would set the stream going: only what a room takes from it is heard along.
    EventEmitter.prototype.on.call(stream, 'data', hear);
    const timer = setInterval(() => (turning.speed = meter.measure()), this.deps.everyMs ?? EVERY_MS);
    timer.unref();
    const stopped = this.registry.onStop(inputId, (ended) => ended.stream === stream && turning.end());
    const turning: Turning = {
      speed: null,
      end: () => {
        clearInterval(timer);
        stopped();
        EventEmitter.prototype.removeListener.call(stream, 'data', hear);
        if (this.turning.get(inputId) === turning) this.turning.delete(inputId);
      },
    };
    this.turning.set(inputId, turning);
  }
}
