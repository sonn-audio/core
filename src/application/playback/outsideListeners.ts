/**
 * Who is listening outside the zones.
 *
 * A zone is a player this server drives, and its state says what plays there. The Subsonic and
 * Jellyfin APIs and the DLNA media server are the other way round: a phone or a renderer fetches a track and
 * plays it itself. Nothing in the zone state knows about that, so a server that is feeding three
 * phones looked idle. This is the one place those doors report to.
 *
 * It holds no audio and decides nothing; it only remembers, per client, the track last fetched
 * and until when that track can still be playing:
 *
 *   - a track the engine makes on the fly is paced to the listener, so the open connection is
 *     the playback and it ends when the connection does;
 *   - a file handed over as it is is downloaded in seconds and then played from the client's own
 *     buffer, so it counts until its duration has passed since the fetch began.
 *
 * A client that reports what it plays (Subsonic's `scrobble` with `submission=false`) is believed
 * over the fetches: such a client fetches the next track before the current one ends, and going
 * by the fetch alone would show the wrong title for the last half minute of every track.
 */

export type OutsideVia = 'subsonic' | 'jellyfin' | 'dlna';

export type OutsideTrack = {
  audiopath: string;
  /** Which service owns the track: `applemusic`, `library`, … or null when unknown. */
  provider: string | null;
  title?: string;
  artist?: string;
  album?: string;
  coverurl?: string;
  /** Seconds. */
  duration?: number;
};

export type OutsideClient = {
  via: OutsideVia;
  /** What the client calls itself: the Subsonic `c` parameter, a renderer's User-Agent. */
  client: string;
  /** The account it signed in with, where the door has accounts. */
  user?: string;
  address?: string;
};

export type OutsideDelivery = {
  /** True when the file is handed over as it is; false when the engine makes the stream. */
  direct: boolean;
  /** What leaves the server when the engine makes it, e.g. `MP3 320k`. */
  output?: string;
};

export type OutsideListener = OutsideClient &
  OutsideTrack &
  OutsideDelivery & {
    id: string;
    /** Epoch milliseconds at which this track was first fetched or reported. */
    startedAt: number;
    /** True while a connection for this track is open. */
    streaming: boolean;
  };

export type OutsideListenerHandle = {
  /** Fill in what was not known yet when the bytes started to flow. */
  describe(track: Partial<OutsideTrack>): void;
  /** The connection closed. */
  end(): void;
};

type Entry = OutsideClient &
  OutsideTrack &
  OutsideDelivery & {
    startedAt: number;
    open: number;
    /** Epoch milliseconds until which the track counts with no connection open. */
    until: number;
    /** Epoch milliseconds of the client's last own report of what it plays. */
    reportedAt: number;
  };

/** How long a closed connection still counts: the gap between two tracks of one client. */
const GAP_MS = 10_000;
/** A handed-over file of unknown length counts this long. */
const UNKNOWN_DURATION_MS = 240_000;
/** How long a client's own report outranks what it fetches. */
const REPORT_TRUST_MS = 600_000;

export class OutsideListeners {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A client started fetching a track. */
  public begin(
    client: OutsideClient,
    track: OutsideTrack,
    delivery: OutsideDelivery,
  ): OutsideListenerHandle {
    const key = keyOf(client);
    const now = this.now();
    this.prune(now);
    let entry = this.entries.get(key);

    if (entry && entry.audiopath === track.audiopath) {
      // The same track again: a seek, or a player fetching a file in ranges.
      entry.open += 1;
      entry.direct = delivery.direct;
      entry.output = delivery.output;
    } else if (entry && now - entry.reportedAt < REPORT_TRUST_MS && this.alive(entry, now)) {
      // This client says itself what it plays, and it is still playing that: a fetch of another
      // track is its look-ahead. Counted nowhere; its report will follow when it starts.
      return { describe: () => undefined, end: () => undefined };
    } else {
      entry = {
        ...client,
        ...track,
        ...delivery,
        startedAt: now,
        open: 1,
        until: 0,
        reportedAt: entry?.reportedAt ?? 0,
      };
      this.entries.set(key, entry);
    }

    const held = entry;
    let ended = false;
    return {
      describe: (more) => {
        if (this.entries.get(key) === held) {
          assignKnown(held, more);
        }
      },
      end: () => {
        if (ended) {
          return;
        }
        ended = true;
        held.open = Math.max(0, held.open - 1);
        if (held.open === 0) {
          held.until = this.restUntil(held);
        }
      },
    };
  }

  /** A client reports the track it is playing now. */
  public report(client: OutsideClient, track: OutsideTrack): void {
    const key = keyOf(client);
    const now = this.now();
    const entry = this.entries.get(key);
    if (entry && entry.audiopath === track.audiopath) {
      assignKnown(entry, track);
      entry.reportedAt = now;
      return;
    }
    const next: Entry = {
      ...client,
      ...track,
      // What it fetched earlier is the best guess at how it gets this one too.
      direct: entry?.direct ?? true,
      output: entry?.output,
      startedAt: now,
      open: 0,
      until: 0,
      reportedAt: now,
    };
    next.until = now + lengthMs(next);
    this.entries.set(key, next);
  }

  /** Everyone listening now, the longest listening first. */
  public list(): OutsideListener[] {
    const now = this.now();
    this.prune(now);
    return [...this.entries.entries()]
      .map(([id, entry]) => {
        const { open, until: _until, reportedAt: _reportedAt, ...rest } = entry;
        return { id, ...rest, streaming: open > 0 };
      })
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  private alive(entry: Entry, now: number): boolean {
    return entry.open > 0 || entry.until > now;
  }

  private restUntil(entry: Entry): number {
    const now = this.now();
    if (!entry.direct) {
      return now + GAP_MS;
    }
    return Math.max(now + GAP_MS, entry.startedAt + lengthMs(entry));
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (!this.alive(entry, now)) {
        this.entries.delete(key);
      }
    }
  }
}

/**
 * The browser tabs that listen now.
 *
 * A tab that plays the audio itself is a destination of its own, kept out of every listing of
 * the zones because it is nobody's room. That also kept it from the admin, where a server
 * playing to a browser looked idle. It is listed there while it plays or was left paused, and
 * not at rest: every open player registers one, and a tab doing nothing is not a listener.
 */
export function listeningTabs<T extends { id: number; state: string }>(
  zones: readonly T[],
  isTab: (zoneId: number) => boolean,
): T[] {
  return zones.filter(
    (zone) => isTab(zone.id) && (zone.state === 'playing' || zone.state === 'paused'),
  );
}

function keyOf(client: OutsideClient): string {
  return [client.via, client.user ?? '', client.client, client.address ?? ''].join('|');
}

function lengthMs(track: OutsideTrack): number {
  const duration = track.duration;
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration * 1000
    : UNKNOWN_DURATION_MS;
}

/** Copy the fields that carry a value, so a later, emptier answer cannot erase an earlier one. */
function assignKnown(target: OutsideTrack, more: Partial<OutsideTrack>): void {
  for (const [field, value] of Object.entries(more)) {
    if (value !== undefined && value !== null && value !== '') {
      (target as Record<string, unknown>)[field] = value;
    }
  }
}

/** A peer address as a person reads it: `::ffff:192.168.1.20` is `192.168.1.20`. */
export function plainAddress(address: string | undefined | null): string | undefined {
  if (!address) {
    return undefined;
  }
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}
