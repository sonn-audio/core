/**
 * When the next packet may go out, on both AirPlay lanes.
 *
 * The wall clock is a CEILING here, not a metronome: a packet goes out once the source has given
 * it and it is no more than a lead ahead of realtime. On an empty ring the sender waits rather
 * than insert silence, or a live source would push it permanently ahead of the sender feeding it.
 *
 * What the ceiling does while it waits depends on who keeps the timeline.
 *
 * On PTP the receiver follows the wall clock, so the ceiling runs on: what was not sent in time is
 * owed, and goes out as soon as there is audio again.
 *
 * On RAOP and on the NTP lane of AirPlay 2 the timeline is the stream itself: the sync packet
 * tells the receiver that the frame a lead behind the last one sent is playing now. A ceiling that
 * ran on while the ring was empty, as it does in the seconds a new track takes to start, was paid
 * back in one burst when audio came. That emptied the ring for good, the send rate followed the
 * source's own chunks from then on, and every sync packet moved the receiver's timeline by up to
 * 180 ms: crackling after every track change until a pause started the clock over (#502). So
 * there the ceiling stays where the stream is while there is nothing to send.
 */

const SAMPLE_RATE = 44_100;

export type PacketSource = { take(size: number): Buffer | null };

export class PacketClock {
  private startedAt = 0;
  private packetsSent = 0;

  constructor(
    private readonly framesPerPacket: number,
    private readonly bytesPerPacket: number,
  ) {}

  /** Start counting from now, as a fresh stream does. */
  public restart(now = Date.now()): void {
    this.startedAt = now;
    this.packetsSent = 0;
  }

  /**
   * Send what is due from `source`.
   *
   * @param timelineIsStream True when the receiver's timeline is the stream itself (RAOP, the NTP
   *   lane of AirPlay 2) rather than the wall clock (PTP).
   */
  public pump(
    source: PacketSource,
    send: (pcm: Buffer) => void,
    leadMs: number,
    timelineIsStream: boolean,
    now = Date.now(),
  ): void {
    const dueFrames = ((now - this.startedAt + leadMs) / 1000) * SAMPLE_RATE;
    while (this.packetsSent * this.framesPerPacket < dueFrames) {
      const pcm = source.take(this.bytesPerPacket);
      if (!pcm) {
        if (timelineIsStream) {
          // Due no further than what has been sent: the next packet waits for its own moment.
          const sentMs = ((this.packetsSent * this.framesPerPacket) / SAMPLE_RATE) * 1000;
          this.startedAt = now - sentMs + leadMs;
        }
        return;
      }
      send(pcm);
      this.packetsSent++;
    }
  }
}
