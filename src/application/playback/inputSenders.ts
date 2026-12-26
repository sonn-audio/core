/**
 * Who plays into a zone through one of its inputs: the phone that picked the room over AirPlay,
 * say. An input reports the session it has while it has one, with the device's name when its
 * protocol gives one, and takes it back when the session ends. Nothing in the playback path
 * reads this: it is kept for the admin, which shows who is feeding the server, and no longer
 * shows a phone once it has gone.
 */
export type InputSender = {
  zoneId: number;
  /** The input it came in through, as a zone's inputs are named: `airplay`, `dlna`. */
  input: string;
  /** What the device calls itself; empty while it has not said, or cannot. */
  name: string;
  address?: string;
};

export class InputSenders {
  private readonly senders = new Map<string, InputSender>();

  /** An input has a session, and says who is sending. Replaces what it said before for that zone. */
  public report(sender: InputSender): void {
    this.senders.set(keyOf(sender.zoneId, sender.input), { ...sender, name: sender.name.trim() });
  }

  /** The session ended, or the input went away. */
  public clear(zoneId: number, input: string): void {
    this.senders.delete(keyOf(zoneId, input));
  }

  public list(): InputSender[] {
    return Array.from(this.senders.values()).sort(
      (a, b) => a.zoneId - b.zoneId || a.input.localeCompare(b.input),
    );
  }
}

function keyOf(zoneId: number, input: string): string {
  return `${zoneId}:${input}`;
}

/**
 * The name a device goes by, read off the host name it answers to on the local network:
 * `Rudys-iPhone.local.` is "Rudys iPhone". Empty when the host is only an address.
 */
export function deviceNameFromHost(host: string | undefined): string {
  const bare = (host ?? '').trim().replace(/\.$/, '').replace(/\.local$/i, '');
  if (!bare || /^[\d.]+$/.test(bare) || bare.includes(':')) {
    return '';
  }
  return bare.replace(/-+/g, ' ').trim();
}
