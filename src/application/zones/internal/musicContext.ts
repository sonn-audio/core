import { MUSIC_FIELDS } from '@/application/zones/internal/zoneTypes';
import type { MusicContext, MusicField, ZoneContext } from '@/application/zones/internal/zoneTypes';

/** The fields of a room that are its own, whatever music it plays. */
export type RoomFields = Omit<ZoneContext, MusicField | 'music'>;

/**
 * Make a room's context: its own fields, and the music fields read through `ctx.music`, so a room
 * that joins a group plays the group's music by `ctx.music = music` alone.
 */
export function createZoneContext(room: RoomFields, music: MusicContext): ZoneContext {
  const ctx = room as ZoneContext;
  ctx.music = music;
  for (const field of MUSIC_FIELDS) {
    Object.defineProperty(ctx, field, {
      enumerable: true,
      configurable: true,
      get: () => (ctx.music as Record<MusicField, unknown>)[field],
      set: (value: unknown) => {
        (ctx.music as Record<MusicField, unknown>)[field] = value;
      },
    });
  }
  return ctx;
}
