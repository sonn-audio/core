import type { OutputSyncStatus } from '@/ports/OutputsTypes';

/** The status of an output whose delay the server keeps: the device says nothing of a clock, and nothing is measured. */
export const delayStatus = (delayMs: number, leadMs = 0): OutputSyncStatus => ({
  state: 'unknown',
  delayMs,
  deviceDelayMs: null,
  targetLeadMs: leadMs,
  leadMarginMs: 0,
  leadMs: null,
  leadMinMs: null,
  driftMs: null,
});
