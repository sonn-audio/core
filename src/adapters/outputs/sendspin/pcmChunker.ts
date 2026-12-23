/**
 * Cuts the PCM bytes an engine hands over into the chunks one stream sends.
 *
 * The engine's chunks end wherever its pipe happened to: in the middle of a sample frame as often
 * as not, and at 24 bits nearly always, since a six-byte frame does not divide the sizes a pipe
 * comes in. What is left over is carried to the next chunk, so every chunk sent holds whole frames.
 *
 * One chunker belongs to one stream. The leftover used to live on the output instead, so the tail
 * of the stream before was put in front of the next one, which then ran a few bytes out of step
 * for as long as it lasted: loud noise over the music until the stream was started again.
 */
export class PcmChunker {
  private pending: Buffer = Buffer.alloc(0);

  /** `chunkBytes` must be a whole number of sample frames. */
  constructor(private readonly chunkBytes: number) {}

  /** The whole chunks now available, in order; what does not fill one waits for more. */
  public push(bytes: Buffer): Buffer[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, bytes]) : bytes;
    const chunks: Buffer[] = [];
    while (this.pending.length >= this.chunkBytes) {
      chunks.push(this.pending.subarray(0, this.chunkBytes));
      this.pending = this.pending.subarray(this.chunkBytes);
    }
    return chunks;
  }
}
