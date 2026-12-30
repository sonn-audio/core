/** Who says it: the player itself, or whoever hears its sound. */
type Witness = 'player' | 'sound';

/**
 * Whether something sounds on a line-in, also while no room listens to it: a turntable goes on by itself, and is put
 * on by hand. A player that tells what it does knows best; of another its sound has to be heard.
 */
export class InputSignals {
  private readonly told = new Map<string, Partial<Record<Witness, boolean>>>();

  constructor(private readonly onChange: (inputId: string, signal: boolean | null) => void = () => undefined) {}

  /** Null while nobody can tell. */
  public of(inputId: string): boolean | null {
    const told = this.told.get(inputId);
    return told?.player ?? told?.sound ?? null;
  }

  /** `null` when this one cannot tell any more. */
  public tell(inputId: string, witness: Witness, signal: boolean | null): void {
    const before = this.of(inputId);
    const { [witness]: _was, ...others } = this.told.get(inputId) ?? {};
    this.told.set(inputId, signal === null ? others : { ...others, [witness]: signal });
    const now = this.of(inputId);
    if (now !== before) this.onChange(inputId, now);
  }
}
