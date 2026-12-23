import type { PlaybackSession } from '@/ports/types/playback';

/**
 * Whether the session's stream plays on past the end of the track it is on.
 *
 * The length on such a session is the current track's, right for a progress bar and wrong for
 * anything that ends the stream: a Content-Length, or a duration a speaker stops at.
 */
export function streamSpansTracks(session: PlaybackSession | null | undefined): boolean {
  const source = session?.playbackSource;
  return source?.kind === 'pipe' && source.spansTracks === true;
}
