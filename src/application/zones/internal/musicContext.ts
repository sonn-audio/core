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

/** Whether a room's input feeds the music: an input of the room's, or a Spotify run of its own queue. */
export function fedByInput(music: MusicContext): boolean {
  if (music.inputMode || music.activeInput) {
    return true;
  }
  return /^spotify[:@]/i.test(music.queueController.current()?.audiopath ?? '');
}

/**
 * The room that plays what `zoneId`'s input feeds: the room carrying the music it came in on, when
 * another room carries it on, or else the room itself.
 */
export function roomPlayingInputOf(rooms: Iterable<ZoneContext>, zoneId: number): number {
  for (const ctx of rooms) {
    if (ctx.music.inputRoom === zoneId) {
      return ctx.music.room;
    }
  }
  return zoneId;
}

/**
 * The room whose input to steer for the music `zoneId` plays: the room it came in through, or the
 * room itself. Null when the room's own input feeds a music another room plays, which a pause or
 * stop of this room must leave alone.
 */
export function inputRoomFor(rooms: Iterable<ZoneContext>, zoneId: number): number | null {
  const all = [...rooms];
  const own = all.find((ctx) => ctx.id === zoneId)?.music;
  if (own?.inputRoom !== undefined) {
    return own.inputRoom;
  }
  const feedsAnother = all.some((ctx) => ctx.music !== own && ctx.music.inputRoom === zoneId);
  return feedsAnother ? null : zoneId;
}

/** `inputRoom`'s input feeds a music of its own again: the music it fed elsewhere no longer reaches it. */
export function takeInputBack(rooms: Iterable<ZoneContext>, inputRoom: number): void {
  for (const ctx of rooms) {
    if (ctx.music.inputRoom === inputRoom) {
      delete ctx.music.inputRoom;
    }
  }
}
