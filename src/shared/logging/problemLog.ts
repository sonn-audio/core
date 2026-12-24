/**
 * What went wrong lately, kept apart from the log.
 *
 * The log is a setting: it starts at `none`, so on a fresh installation nothing is written and
 * nothing is kept. A warning or an error is not a matter of taste, though. Whoever looks at the
 * admin screen should see that a speaker could not be reached whether or not anyone had thought
 * to turn logging on first, and should still see it after an evening of debug lines has pushed
 * everything else out of the log's own buffer.
 *
 * So every warning and every error lands here as well, whatever the level is. The same thing
 * going wrong over and over is one entry with a count, not a list of its own.
 */

export type ProblemLevel = 'warn' | 'error';

export interface Problem {
  /** Unix milliseconds of the first time, in this run of repeats. */
  firstAt: number;
  /** Unix milliseconds of the last time. */
  at: number;
  level: ProblemLevel;
  /** The component that said it, as the log names it: `Output|AirPlay`. */
  scope: string;
  message: string;
  /** What the line carried besides, as the log writes it. Empty when it carried nothing. */
  detail: string;
  /** The zone it is about, when the line named one. */
  zoneId: number | null;
  /** How often, the first time included. */
  count: number;
}

/** How many different problems are remembered. */
const LIMIT = 200;
/** A line's context can be a whole payload; what is kept of it is what fits a line of a list. */
const DETAIL_LIMIT = 400;

function zoneOf(context: Record<string, unknown> | undefined): number | null {
  const raw = context?.zoneId;
  const id = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isInteger(id) ? id : null;
}

export class ProblemLog {
  /** Oldest first; a problem that repeats moves to the end. */
  private entries: Problem[] = [];

  public record(
    level: ProblemLevel,
    scope: string,
    message: string,
    context: Record<string, unknown> | undefined,
    detail: string,
    now: number = Date.now(),
  ): void {
    const zoneId = zoneOf(context);
    const index = this.entries.findIndex(
      (entry) => entry.scope === scope && entry.message === message && entry.zoneId === zoneId && entry.level === level,
    );
    const trimmed = detail.length > DETAIL_LIMIT ? `${detail.slice(0, DETAIL_LIMIT)}…` : detail;
    if (index >= 0) {
      const [known] = this.entries.splice(index, 1);
      this.entries.push({ ...known!, at: now, detail: trimmed, count: known!.count + 1 });
      return;
    }
    this.entries.push({ firstAt: now, at: now, level, scope, message, detail: trimmed, zoneId, count: 1 });
    if (this.entries.length > LIMIT) {
      this.entries.splice(0, this.entries.length - LIMIT);
    }
  }

  /** Newest first. */
  public list(filter: { zoneId?: number; since?: number } = {}): Problem[] {
    return this.entries
      .filter((entry) => filter.zoneId === undefined || entry.zoneId === filter.zoneId)
      .filter((entry) => filter.since === undefined || entry.at >= filter.since)
      .slice()
      .reverse();
  }

  /** The last thing that went wrong in each zone since a moment, by zone id. */
  public latestByZone(since: number): Map<number, Problem> {
    const latest = new Map<number, Problem>();
    for (const entry of this.entries) {
      if (entry.zoneId !== null && entry.at >= since) latest.set(entry.zoneId, entry);
    }
    return latest;
  }

  public clear(): void {
    this.entries = [];
  }
}

export const problemLog = new ProblemLog();
