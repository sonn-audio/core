import { EventEmitter } from 'node:events';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';

export type Ear = { hear: (chunk: Buffer) => void; everyMs: number; tick: () => void; end: () => void };

/**
 * Listens along to what the line-ins bring in, for as long as each plays. `earFor` says who listens to one, or null for
 * one that nobody has to hear. Only what a room takes from it is heard: nothing here sets its sound going.
 */
export function hearAlong(registry: LineInIngestRegistry, earFor: (inputId: string) => Ear | null): () => void {
  const listening = new Map<string, () => void>();
  const listen = (inputId: string): void => {
    listening.get(inputId)?.();
    const session = registry.getSession(inputId);
    const ear = session && earFor(inputId);
    if (!session || !ear) return;
    const { stream } = session;
    // Not `stream.on`, which would set the stream going.
    EventEmitter.prototype.on.call(stream, 'data', ear.hear);
    const timer = setInterval(ear.tick, ear.everyMs);
    timer.unref();
    const stopped = registry.onStop(inputId, (ended) => ended.stream === stream && end());
    const end = (): void => {
      clearInterval(timer);
      stopped();
      EventEmitter.prototype.removeListener.call(stream, 'data', ear.hear);
      if (listening.get(inputId) === end) listening.delete(inputId);
      ear.end();
    };
    listening.set(inputId, end);
  };
  const stopListening = registry.onAnyStart(({ id }) => listen(id));
  for (const { id } of registry.getActiveSessions()) listen(id);
  return () => {
    stopListening();
    for (const end of [...listening.values()]) end();
  };
}
