import { createLogger } from '@/shared/logging/logger';
import { parseLineInInputId } from '@/application/zones/internal/zoneAudioHelpers';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { ZoneState } from '@/domain/zones/zoneState';

/** What the player behind a line-in says it does. A changer without a track is moving to another disc. */
export type DeckNews = {
  state: 'playing' | 'paused' | 'stopped';
  disc?: number;
  track?: number;
  /** How far into the track, in seconds. Absent when the player was already on its way. */
  position?: number;
};

export type LineInDeckServiceDeps = {
  zones: () => Pick<ZoneManagerFacade, 'getAllZoneStates' | 'applyPatch' | 'inputs'>;
  titles: {
    /** Another track plays: what was recognized no longer holds. */
    trackChanged(inputId: string, news: DeckNews): void;
    /** Shows what is known of the track already, on the rooms that listen. */
    showKept(inputId: string): void;
    /** The player no longer tells what it plays, so the sound has to be listened to again. */
    unfollow(inputId: string): void;
  };
  /** Whether the player plays, for whoever wants to know without listening; null when it no longer tells. */
  onPlaying?: (inputId: string, playing: boolean | null) => void;
  /** It began, paused or stopped. Of a player that was not heard before only that it plays. */
  onChange?: (inputId: string, state: DeckNews['state']) => void;
  /** After every word of the player, also one that says nothing new. */
  onHeard?: (inputId: string) => void;
};

/** The clock of a room runs by itself; it is set right only when it is this far off. */
const DRIFT_S = 2;

/**
 * The players behind the line-ins that tell what they do: a CD changer on Master Link names its disc and its track, and
 * says when somebody presses a button on it. The rooms that listen to one show that.
 */
export class LineInDeckService {
  private readonly log = createLogger('Audio', 'LineInDeck');
  private readonly decks = new Map<string, DeckNews>();

  constructor(private readonly deps: LineInDeckServiceDeps) {}

  /** The disc that plays; null when the player does not tell. */
  public discOf(inputId: string): number | null {
    return this.decks.get(inputId)?.disc ?? null;
  }

  public trackOf(inputId: string): number | null {
    return this.decks.get(inputId)?.track ?? null;
  }

  public stateOf(inputId: string): DeckNews['state'] | null {
    return this.decks.get(inputId)?.state ?? null;
  }

  /** `null` for a player that does not tell what it does. */
  public hear(inputId: string, news: DeckNews | null): void {
    const before = this.decks.get(inputId);
    this.show(inputId, news, before);
    if (news && before?.state !== news.state && (before || news.state === 'playing')) this.deps.onChange?.(inputId, news.state);
    this.deps.onHeard?.(inputId);
  }

  private show(inputId: string, news: DeckNews | null, before: DeckNews | undefined): void {
    this.deps.onPlaying?.(inputId, news ? news.state === 'playing' : null);
    if (!news) {
      if (this.decks.delete(inputId)) this.deps.titles.unfollow(inputId);
      return;
    }
    this.decks.set(inputId, news);
    const moved = before !== undefined && (before.disc !== news.disc || before.track !== news.track);
    if (!before || moved || before.state !== news.state) {
      this.log.info('line-in player', { inputId, ...news });
    }
    if (!before || moved) this.deps.titles.trackChanged(inputId, news);
    if (news.state === 'stopped') return;

    const zones = this.deps.zones();
    for (const room of zones.getAllZoneStates()) {
      if (room.mode === 'stop' || parseLineInInputId(room.audiopath) !== inputId) continue;
      const patch: Partial<ZoneState> = {};
      if (moved) {
        Object.assign(patch, {
          title: news.track === undefined ? `CD ${news.disc ?? ''}`.trim() : `Track ${news.track}`,
          artist: '',
          album: news.disc === undefined || news.track === undefined ? '' : `CD ${news.disc}`,
          coverurl: '',
          time: 0,
          duration: 0,
        });
      }
      // Pressed on the player itself. A room that waits for its sound starts when that comes.
      const mode = news.state === 'paused' ? 'pause' : 'play';
      if (before && before.state !== news.state && before.state !== 'stopped' && room.mode !== mode) patch.mode = mode;
      if (Object.keys(patch).length) zones.applyPatch(room.id, patch, true);

      const turned = moved || before?.state !== news.state;
      // The clock runs on during a pause, so without word from the player it goes back to where the room stopped.
      const position = news.position ?? (before && turned && !moved ? room.time : undefined);
      if (position === undefined) continue;
      if (turned || Math.abs((room.time ?? 0) - position) > DRIFT_S) {
        // Without a length: the clock of the room would stop it there, and only the player knows when a track is over.
        zones.inputs.updateInputTiming(room.id, position, 0);
      }
    }
    if (!before || moved) this.deps.titles.showKept(inputId);
  }
}
