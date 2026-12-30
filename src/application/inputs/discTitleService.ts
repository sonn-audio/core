import { plain } from '@/shared/sameSong';
import type { DeckNews } from '@/application/inputs/lineInDeckService';

export type DiscTitleServiceDeps = {
  stateOf: (inputId: string) => DeckNews['state'] | null;
  /** The disc that plays; null while the changer is still on its way to one. */
  discOf: (inputId: string) => number | null;
  trackOf: (inputId: string) => number | null;
  /** What the disc on that place is called; null as long as that is not certain. */
  albumOn: (inputId: string, disc: number) => string | null;
  /** Puts it on the display of the player. */
  show: (inputId: string, title: string) => void;
};

/** Tells a changer what its disc is called, once for every time that disc is put on. */
export class DiscTitleService {
  private readonly shown = new Map<string, { disc: number; album: string }>();

  constructor(private readonly deps: DiscTitleServiceDeps) {}

  /** The player did something, or a disc became known. */
  public update(inputId: string): void {
    const state = this.deps.stateOf(inputId);
    const disc = this.deps.discOf(inputId);
    const before = this.shown.get(inputId);
    if (before && (state === 'stopped' || state === null || before.disc !== disc)) this.shown.delete(inputId);
    if (state !== 'playing' || disc === null || this.deps.trackOf(inputId) === null) return;
    const album = this.deps.albumOn(inputId, disc);
    if (!album || this.shown.get(inputId)?.album === album) return;
    this.shown.set(inputId, { disc, album });
    this.deps.show(inputId, plain(album));
  }
}
