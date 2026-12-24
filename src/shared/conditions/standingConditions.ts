/**
 * What stands in the way until someone does something about it.
 *
 * A problem in the log is a moment: a share could not be mounted at 21:04. Whether it still
 * cannot be is a different question, and the one the admin screen has to answer, since nobody
 * reads a list of moments to work out the present. So whoever finds that something does not
 * work raises it here, and whoever sees it work again clears it. What is listed is what is
 * wrong now.
 *
 * Kept in memory only. Everything raised here is found again on its own after a restart: a
 * share is mounted at start, a library is scanned, an account is asked for its token.
 */

export interface StandingCondition {
  /**
   * What kind of thing is wrong: `share` (a network share cannot be read), `library-scan`
   * (the last scan failed), `account` (a streaming account must sign in again),
   * `miniserver-config` (the Miniserver's config was refused), `webdav` (the drive is on but
   * nobody can open it).
   */
  kind: string;
  /** Which one, where there can be several: the share's id, the account's id. */
  id: string;
  /** Its name as the reader knows it. */
  subject: string;
  /** What was found, in the words of whoever found it. */
  detail: string;
  /** Unix milliseconds since when it stands. */
  since: number;
}

export class StandingConditions {
  private readonly raised = new Map<string, StandingCondition>();

  /**
   * Says that something is wrong and stays wrong. Raising it again keeps the moment it started;
   * an empty subject keeps the name it already had.
   */
  public raise(kind: string, id: string, subject: string, detail: string, now = Date.now()): void {
    const key = `${kind}\u0000${id}`;
    const known = this.raised.get(key);
    this.raised.set(key, {
      kind,
      id,
      subject: subject || known?.subject || '',
      detail,
      since: known?.since ?? now,
    });
  }

  public clear(kind: string, id: string): void {
    this.raised.delete(`${kind}\u0000${id}`);
  }

  /** Drops every condition of a kind whose id is not among the ones that still exist. */
  public keepOnly(kind: string, ids: Iterable<string>): void {
    const known = new Set(ids);
    for (const [key, entry] of this.raised) {
      if (entry.kind === kind && !known.has(entry.id)) this.raised.delete(key);
    }
  }

  /** Oldest first: what has stood longest is what was left longest. */
  public list(): StandingCondition[] {
    return [...this.raised.values()].sort((a, b) => a.since - b.since);
  }

  public reset(): void {
    this.raised.clear();
  }
}

export const standingConditions = new StandingConditions();
