import { createHash } from 'node:crypto';
import type { ZoneConfig } from '@/domain/config/types';
import { primaryZoneOutput } from '@/domain/config/zoneOutput';

export const BEOLINK_OUTPUT_ID = 'beolink';

/** A product on the BeoLink network: type, item and serial number. */
const JID = /^\d+\.\d+\.\d{8}@products\.bang-olufsen\.com$/;

export type BeolinkOutputSettings = {
  /** Which product plays; its address can change. */
  jid: string;
  /** Where it was when it was chosen, for when the network has not named it yet. */
  host?: string;
  /** What the product and all behind it add to the sound; it is given that much earlier. */
  latencyMs?: number;
};

export function readBeolinkOutputSettings(entry: Record<string, unknown>): BeolinkOutputSettings | null {
  const jid = typeof entry.jid === 'string' ? entry.jid.trim() : '';
  if (!JID.test(jid)) return null;
  const host = typeof entry.host === 'string' ? entry.host.trim() : '';
  const latencyMs = Math.round(Number(entry.latencyMs));
  return { jid, ...(host ? { host } : {}), ...(latencyMs > 0 ? { latencyMs } : {}) };
}

/** The zone's BeoLink settings; null when its output is another one, or names no product. */
export function beolinkOutputOf(zone: ZoneConfig): BeolinkOutputSettings | null {
  const entry = primaryZoneOutput(zone);
  return entry && String(entry.id).trim().toLowerCase() === BEOLINK_OUTPUT_ID ? readBeolinkOutputSettings(entry) : null;
}

/** What every serial number of ours starts with. Real products have none like it. */
const SERIAL_PREFIX = '9000';

/** Whether a product is a room of a Sonn server, this one or another. */
export function isSonnRoomJid(jid: string): boolean {
  return new RegExp(`\\.${SERIAL_PREFIX}\\d{4}@`).test(jid);
}

/**
 * The serial number a room has among the products: made up, and the same after every restart, since
 * the products remember a room by it. `taken` holds those of the other rooms.
 */
export function roomSerial(serverId: string, zoneId: number, taken: ReadonlySet<string> = new Set()): string {
  for (let attempt = 0; ; attempt++) {
    const hash = createHash('sha256').update(`${serverId}:${zoneId}:${attempt}`).digest();
    const serial = `${SERIAL_PREFIX}${String(hash.readUInt32BE(0) % 10_000).padStart(4, '0')}`;
    if (!taken.has(serial)) return serial;
  }
}
