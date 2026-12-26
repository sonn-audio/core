import type { ContentFolderItem } from '@/ports/ContentTypes';

/**
 * Root-child names that mark a service's collection entry points.
 *
 * Providers all name these folders the same way but decorate them differently —
 * "Albums", "My Playlists", "Your Likes", "Saved Albums" — so a possessive
 * prefix is stripped before matching the bare noun.
 *
 * Provider-agnostic on purpose: every service names these folders in the same human way, and
 * hardcoding per-provider folder ids would rot the moment a provider reorders its root.
 */
const COLLECTION_PREFIX = /^(my|your|saved|followed|liked)\s+/i;
const ALBUM_ROOT_PATTERN = /^albums?$/i;
const ARTIST_ROOT_PATTERN = /^artists?$/i;
const SONG_ROOT_PATTERN = /^(songs?|tracks?)$/i;
const PLAYLIST_ROOT_PATTERN = /^(playlists?|likes)$/i;

/** Normalise a root-child name for collection matching. */
export function collectionNoun(name: string): string {
  return name.trim().replace(COLLECTION_PREFIX, '').trim();
}

/** The one folder of each kind among a folder's children, where there is one. */
export type CollectionRootsFound = {
  albums?: string;
  artists?: string;
  playlists?: string;
  songs?: string;
};

/**
 * The collection entry points among one folder's children, by the names they carry.
 *
 * The first of each kind wins: a root that lists both "Albums" and "Saved Albums" means its own
 * collection by the first.
 */
export function findCollectionRoots(items: readonly ContentFolderItem[]): CollectionRootsFound {
  const found: CollectionRootsFound = {};
  for (const item of items) {
    const noun = collectionNoun(item.name || item.title || '');
    const folderId = item.id || item.audiopath;
    if (!noun || !folderId) {
      continue;
    }
    if (!found.albums && ALBUM_ROOT_PATTERN.test(noun)) {
      found.albums = folderId;
    } else if (!found.artists && ARTIST_ROOT_PATTERN.test(noun)) {
      found.artists = folderId;
    } else if (!found.playlists && PLAYLIST_ROOT_PATTERN.test(noun)) {
      found.playlists = folderId;
    } else if (!found.songs && SONG_ROOT_PATTERN.test(noun)) {
      found.songs = folderId;
    }
  }
  return found;
}
