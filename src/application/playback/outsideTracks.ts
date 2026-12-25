import type { ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import type { ContentPort } from '@/ports/ContentPort';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { OutsidePlayerPort, OutsideTrack } from '@/ports/OutsidePlayerPort';
import { resolvePlaybackSource } from '@/application/playback/sourceResolver';

/**
 * Tracks for listeners that are not a zone: an app on the Subsonic API, a DLNA renderer, and
 * whatever serves audio on a plain request next.
 *
 * One place that knows every way to a track's audio, so a service that learns to play outside the
 * zones is heard through all of them at once.
 */
export class OutsideTracks {
  private readonly log = createLogger('Audio', 'OutsideTracks');

  constructor(
    private readonly content: Pick<ContentPort, 'resolvePlaybackSource'>,
    private readonly players: OutsidePlayerPort[] = [],
  ) {}

  /**
   * Whether a track has to be played to be had, and holds its account meanwhile.
   *
   * Such a track is not to be opened for a probe, nor for a copy to keep.
   */
  public isPlayedLive(audiopath: string): boolean {
    return this.playerFor(audiopath) !== undefined;
  }

  /**
   * The audio of one track, for as long as `signal` has not aborted; see {@link untilClosed}.
   *
   * With `startAtSec` it starts part way in, or is refused when its source cannot.
   */
  public async open(audiopath: string, signal: AbortSignal, startAtSec = 0): Promise<OutsideTrack> {
    const player = this.playerFor(audiopath);
    if (player) {
      return player.openOutsideTrack(audiopath, signal, startAtSec);
    }
    // Files, web addresses and alerts need no service.
    const direct = resolvePlaybackSource(audiopath);
    if (direct) {
      return startingAt(direct, startAtSec);
    }
    try {
      const { playbackSource } = await this.content.resolvePlaybackSource({
        audiopath,
        // No zone to scope the cache or route errors to.
        requester: { kind: 'ephemeral' },
      });
      if (playbackSource) {
        return startingAt(playbackSource, startAtSec);
      }
    } catch (error) {
      this.log.debug('content resolve failed', {
        audiopath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return { ok: false, reason: 'unavailable', message: 'Song not found or not playable' };
  }

  private playerFor(audiopath: string): OutsidePlayerPort | undefined {
    return this.players.find((player) => player.playsOutside(audiopath));
  }
}

function startingAt(source: PlaybackSource, startAtSec: number): OutsideTrack {
  if (startAtSec <= 0) {
    return { ok: true, source };
  }
  if (source.kind === 'pipe') {
    return { ok: false, reason: 'unavailable', message: 'This track only plays from its start' };
  }
  return { ok: true, source: { ...source, startAtSec: (source.startAtSec ?? 0) + startAtSec } };
}

/** Aborts once a response is over, however it ended: the lifetime of a track opened for it. */
export function untilClosed(res: ServerResponse): AbortSignal {
  const over = new AbortController();
  if (res.destroyed) {
    over.abort();
  } else {
    res.once('close', () => over.abort());
  }
  return over.signal;
}
