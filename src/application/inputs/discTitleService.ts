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

/** What was shown at this track, empty when there was nothing to show, and the last album that was. */
type Shown = { disc: number; track: number; text: string; album: string | null };

/**
 * Tells a changer what it plays: the album when a disc is put on, and at every next track the song, as the display goes
 * back to the number of the track then. Of a disc that is not known it says so, until a song or the album is.
 */
export class DiscTitleService {
  private readonly shown = new Map<string, Shown>();

  constructor(private readonly deps: DiscTitleServiceDeps) {}

  /** The player did something, or a disc became known. */
  public update(inputId: string): void {
    const state = this.deps.stateOf(inputId);
    const disc = this.deps.discOf(inputId);
    const track = this.deps.trackOf(inputId);
    if (state === 'stopped' || state === null || this.shown.get(inputId)?.disc !== disc) this.shown.delete(inputId);
    if (state !== 'playing' || disc === null || track === null) return;
    const before = this.shown.get(inputId);
    const last = before?.track === track ? before.text : '';
    const album = this.deps.albumOn(inputId, disc);
    const put = album !== null && album !== before?.album;
    // The album has this track to itself.
    if (!put && last && last === before?.album) return;
    const text = put ? album : this.deps.songOn(inputId, disc, track) ?? (last || (this.deps.isHeard(inputId) ? DETECTING : ''));
    this.shown.set(inputId, { disc, track, text, album: put ? album : before?.album ?? null });
    if (text && text !== last) this.deps.show(inputId, plain(text));
  }
}
