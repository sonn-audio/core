import type { ZoneContext } from '@/application/zones/internal/zoneTypes';
import { sameTitle } from '@/shared/sameSong';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { SongCovers } from '@/application/zones/radio/songCovers';

type Title = { title: string; artist: string };
/** On the music, so it goes along when another room of the group carries it. */
type Shown = { cover: string; logo: string };

/** How long the cover of the last song may stand by the title of the next, while its own is looked up. */
const WAIT_MS = 2500;

/**
 * Shows the cover of the song a station plays, in the place of the station's logo.
 *
 * The title never waits for it. The cover comes after, and only when the room still shows that song.
 * Without a cover (the news, a jingle, a song nobody knows) the logo is back.
 */
export class RadioSongCoverService {
  constructor(
    private readonly deps: {
      covers: Pick<SongCovers, 'known' | 'find'> | null;
      isOn: () => boolean;
      getZone: (zoneId: number) => ZoneContext | undefined;
      /** Shows a title; a cover of '' takes away the one there is, and without one it stays. */
      show: (zoneId: number, title: Title, cover?: string) => void;
      log: ComponentLogger;
      waitMs?: number;
    },
  ) {}

  public title(zoneId: number, title: Title): void {
    const { covers } = this.deps;
    const asks = covers && this.deps.isOn() && title.title.trim() && title.artist.trim() && !this.isStation(zoneId, title);
    const known = asks ? covers.known(title.title, title.artist) : null;
    if (known !== undefined) {
      this.deps.show(zoneId, title, this.change(zoneId, known));
      return;
    }
    this.deps.show(zoneId, title);
    void this.follow(zoneId, title, covers!);
  }

  /** Between the songs many a station names itself, as "NPO Radio 2 - Top 2000". */
  private isStation(zoneId: number, { title, artist }: Title): boolean {
    const station = this.deps.getZone(zoneId)?.state.station?.trim();
    return Boolean(station) && (sameTitle(artist, station) || sameTitle(title, station));
  }

  private async follow(zoneId: number, title: Title, covers: Pick<SongCovers, 'find'>): Promise<void> {
    const late = setTimeout(() => this.put(zoneId, title, null), this.deps.waitMs ?? WAIT_MS);
    let cover: string | null = null;
    try {
      cover = await covers.find(title.title, title.artist);
    } catch (error) {
      this.deps.log.debug('cover of a radio song not looked up', { zoneId, message: error instanceof Error ? error.message : String(error) });
    }
    clearTimeout(late);
    this.put(zoneId, title, cover);
  }

  private put(zoneId: number, title: Title, cover: string | null): void {
    const state = this.deps.getZone(zoneId)?.state;
    if (state?.mode !== 'play' || state.title !== title.title || state.artist !== title.artist) return;
    const change = this.change(zoneId, cover);
    if (change !== undefined) this.deps.show(zoneId, title, change);
  }

  /** What to show for a song with this cover, or undefined when that is there already. */
  private change(zoneId: number, cover: string | null): string | undefined {
    const ctx = this.deps.getZone(zoneId);
    if (!ctx) return undefined;
    const shown = songCoverOn(ctx);
    if (!cover && !shown) return undefined;
    const logo = shown ? shown.logo : ctx.queueController.current()?.coverurl || ctx.state.coverurl || '';
    if (cover) ctx.metadata.radioSongCover = { cover, logo } satisfies Shown;
    else delete ctx.metadata.radioSongCover;
    const next = cover || logo;
    return next === ctx.state.coverurl ? undefined : next;
  }
}

/** The song's cover the room shows, and the logo it stands in for; null when it shows none. */
export function songCoverOn(ctx: ZoneContext): Shown | null {
  const shown = ctx.metadata.radioSongCover as Shown | undefined;
  return shown && shown.cover === ctx.state.coverurl ? shown : null;
}
