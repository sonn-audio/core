/**
 * The last time the Miniserver handed over its config, and what became of it.
 *
 * The admin screen showed "last sync" as the moment the stored config last changed, which any
 * save moves. What a reader wants to know is whether the Miniserver has been heard from and
 * whether what it sent was taken, so that is kept here. In memory: after a restart the honest
 * answer is that nothing has come yet, and the Miniserver sends its config again on connecting.
 */

export interface MiniserverConfigRecord {
  /** Unix milliseconds. */
  at: number;
  /** `applied`: zones were rebuilt from it; `unchanged`: the same config as stored; `rejected`: refused. */
  outcome: 'applied' | 'unchanged' | 'rejected';
  /** Why it was refused; empty otherwise. */
  detail: string;
}

let last: MiniserverConfigRecord | null = null;

export function recordMiniserverConfig(outcome: MiniserverConfigRecord['outcome'], detail = '', now = Date.now()): void {
  last = { at: now, outcome, detail };
}

export function lastMiniserverConfig(): MiniserverConfigRecord | null {
  return last;
}

export function resetMiniserverConfigRecord(): void {
  last = null;
}
