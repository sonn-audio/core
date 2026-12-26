/**
 * What a folder's first row can say about the folder it stands in.
 *
 * A folder browsed by id does not name itself, so the last resort is to look at what is in it.
 * That only works for what a row truly carries of its container: a track names the album it was
 * cut on, and an album names its artist. A playlist is the one container whose rows say nothing
 * about it — its first track belongs to a record of its own, and reading the playlist's name,
 * sleeve and artist off that record is how a list called one thing opened under the title of a
 * remix single. For a playlist the answer here is: nothing.
 */
import { parseServiceNativeAudiopath } from '@/domain/zones/audiopath';
import type { ContentFolderItem } from '@/ports/ContentTypes';

export function describeByFirstRow(
  folderId: string,
  first: ContentFolderItem | undefined,
): ContentFolderItem | null {
  if (!first || parseServiceNativeAudiopath(folderId)?.kind === 'playlist') {
    return null;
  }
  // Tracks name the album they sit in; albums name their artist.
  const album = first.album?.trim() || undefined;
  const artist = first.artist?.trim() || undefined;
  if (!album && !artist) {
    return null;
  }
  return {
    id: folderId,
    name: album ?? artist!,
    // Loxone FileType for a browsable container; `kind` carries the real meaning.
    type: 7,
    kind: album ? 'album' : 'artist',
    // The record's own artist where the row states it: the first track of a record may well be
    // the one with a guest on it.
    artist: (album && first.place?.albumArtist?.trim()) || first.artist || undefined,
    coverurl: first.coverurl || undefined,
  };
}
