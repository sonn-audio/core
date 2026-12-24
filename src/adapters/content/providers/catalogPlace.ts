import type { CatalogPlace } from '@/ports/ContentTypes';

type Stated = {
  albumId?: string | null | false;
  artistId?: string | null | false;
  albumArtist?: string | null;
  track?: unknown;
  disc?: unknown;
};

function position(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * The `place` of a row, ready to spread into it: only what the service stated, and nothing at
 * all when it stated nothing.
 */
export function catalogPlace(stated: Stated): { place?: CatalogPlace } {
  const track = position(stated.track);
  const disc = position(stated.disc);
  const place: CatalogPlace = {
    ...(stated.albumId ? { albumId: stated.albumId } : {}),
    ...(stated.artistId ? { artistId: stated.artistId } : {}),
    ...(stated.albumArtist ? { albumArtist: stated.albumArtist } : {}),
    ...(track ? { track } : {}),
    ...(disc ? { disc } : {}),
  };
  return Object.keys(place).length > 0 ? { place } : {};
}
