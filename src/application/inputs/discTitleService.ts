import { plain } from '@/shared/sameSong';
import type { DeckNews } from '@/application/inputs/lineInDeckService';

export type DiscTitleServiceDeps = {
  stateOf: (inputId: string) => DeckNews['state'] | null;
  /** The disc that plays; null while the changer is still on its way to one. */
  discOf: (inputId: string) => number | null;
  trackOf: (inputId: string) => number | null;
  /** What the disc on that place is called; null as long as that is not certain. */
  albumOn: (inputId: string, disc: number) => string | null;
  /** What the song on that place is called, once it was recognized. */
  songOn: (inputId: string, disc: number, track: number) => string | null;
  /** Whether a room listens to it, so that its songs are being recognized. */
  isHeard: (inputId: string) => boolean;
  /** Puts it on the display of the player. */
  show: (inputId: string, title: string) => void;
};

const DETECTING = 'Detecting CD';

/**
 * Tells a changer what its disc is called, at every track, as the display goes back to the number of the track then. Of a
 * disc that is not known yet it says so, and then what the song is called once it is recognized.
 */
export class DiscTitleService {
  private readonly shown = new Map<string, { disc: number; track: number; title: string }>();

  constructor(private readonly deps: DiscTitleServiceDeps) {}

  /** The player did something, or a disc became known. */
  public update(inputId: string): void {
    const state = this.deps.stateOf(inputId);
    const disc = this.deps.discOf(inputId);
    const track = this.deps.trackOf(inputId);
    const before = this.shown.get(inputId);
    if (before && (state === 'stopped' || state === null || before.disc !== disc || before.track !== track)) this.shown.delete(inputId);
    if (state !== 'playing' || disc === null || track === null) return;
    const last = this.shown.get(inputId)?.title;
    const title = this.deps.albumOn(inputId, disc) ?? this.deps.songOn(inputId, disc, track) ?? (!last && this.deps.isHeard(inputId) ? DETECTING : null);
    if (!title || title === last) return;
    this.shown.set(inputId, { disc, track, title });
    this.deps.show(inputId, plain(title));
  }
}
