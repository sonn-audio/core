/**
 * When the next packet may go out, on both AirPlay lanes.
 *
 * The wall clock is a CEILING here, not a metronome: a packet goes out once the source has given
 * it and it is no more than a lead ahead of realtime. On an empty ring the sender waits rather
 * than insert silence at once, or a live source would push it permanently ahead of the sender
 * feeding it.
 *
 * What the ceiling does while it waits depends on who keeps the timeline.
 *
 * On PTP the receiver follows the wall clock: frame p plays at a fixed instant, whenever it is
 * sent. So the ceiling runs on, and what was not sent in time is owed. A source that runs ahead
 * of realtime pays that back by itself. One that only delivers in realtime never does: every gap
 * leaves the stream that much later, and once it is a lead behind, every packet arrives after its
 * moment and the receiver plays nothing, while the sender looks healthy (#522). So a stream that
 * has fallen more than {@link MAX_LAG_OF_LEAD} of the lead behind is put back on the clock with
 * silence, which is what the receiver was playing in that time anyway.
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
/**
 * How much of the lead a PTP stream may fall behind before silence brings it back. Half leaves
 * the receiver the 250 ms it needs at the least on a lead of 500 ms, and is well above the
 * unevenness of a source that delivers in realtime.
 */
const MAX_LAG_OF_LEAD = 0.5;

export type PacketSource = { take(size: number): Buffer | null };

export class PacketClock {
  private startedAt = 0;
  private packetsSent = 0;
  private silenceSent = 0;

  /** Packets of silence sent to put a late stream back on the clock, since the last restart. */
  public get silencePackets(): number {
    return this.silenceSent;
  }

  constructor(
    private readonly framesPerPacket: number,
    private readonly bytesPerPacket: number,
  ) {}

  /** When the next packet sounds, on `Date.now()`, for a timeline that is the stream itself. */
  public get nextSoundsAt(): number {
    return this.startedAt + ((this.packetsSent * this.framesPerPacket) / SAMPLE_RATE) * 1000;
  }

  /** Start counting from now, as a fresh stream does. */
  public restart(now = Date.now()): void {
    this.startedAt = now;
    this.packetsSent = 0;
    this.silenceSent = 0;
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
    const maxLagFrames = ((leadMs * MAX_LAG_OF_LEAD) / 1000) * SAMPLE_RATE;
    let closingGap = false;
    while (this.packetsSent * this.framesPerPacket < dueFrames) {
      const pcm = source.take(this.bytesPerPacket);
      if (!pcm) {
        if (timelineIsStream) {
          // Due no further than what has been sent: the next packet waits for its own moment.
          const sentMs = ((this.packetsSent * this.framesPerPacket) / SAMPLE_RATE) * 1000;
          this.startedAt = now - sentMs + leadMs;
          return;
        }
        // Once too far behind, all the way back: stopping at the limit would leave the stream
        // on the edge of it.
        closingGap ||= dueFrames - this.packetsSent * this.framesPerPacket > maxLagFrames;
        if (!closingGap) {
          return;
        }
        send(Buffer.alloc(this.bytesPerPacket));
        this.packetsSent++;
        this.silenceSent++;
        continue;
      }
      send(pcm);
      this.packetsSent++;
    }
  }
}
