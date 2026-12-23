import { detectGeneration, findPlayerApiPort } from '@sonn-audio/node-sonos';

/** The UPnP port of a Sonos player, unless it announces another. */
export const SONOS_UPNP_PORT = 1400;

/** The zone's configured UPnP port; the usual one when there is none, or none that can be one. */
export function readSonosPort(value: unknown): number {
  const port = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535
    ? port
    : SONOS_UPNP_PORT;
}

/** `http://host:port` of a player's UPnP services. */
export function sonosUpnpOrigin(host: string, port: number = SONOS_UPNP_PORT): string {
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

/**
 * How a player is spoken to: over the S2 API, on `apiPort` when that is not the usual one, or over
 * UPnP alone. `unknown` is a speaker that did not answer.
 */
export type SonosApi = { kind: 'S1' | 'unknown' | 'upnp' } | { kind: 'S2'; apiPort?: number };

/**
 * The API of the player at this address and UPnP port.
 *
 * The zones of an Amp Multi share one address and differ in their ports, UPnP and S2 alike. The
 * S2 API on the usual port answers for the first zone, so a player on another UPnP port is looked
 * up by its id, and one not found that way is spoken to over UPnP: a command on the usual port
 * would play in another room (#527).
 */
export async function resolveSonosApi(host: string, port: number): Promise<SonosApi> {
  if (port === SONOS_UPNP_PORT) {
    return { kind: await detectGeneration(host).catch(() => 'unknown' as const) };
  }
  const playerId = await readPlayerId(host, port);
  if (!playerId) {
    return { kind: 'unknown' };
  }
  const apiPort = await findPlayerApiPort(host, playerId).catch(() => null);
  return apiPort === null ? { kind: 'upnp' } : { kind: 'S2', apiPort };
}

/** The player's id, from its device description. */
async function readPlayerId(host: string, port: number): Promise<string | null> {
  try {
    const response = await fetch(`${sonosUpnpOrigin(host, port)}/xml/device_description.xml`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return null;
    return /<UDN>\s*(?:uuid:)?([^<\s]+)\s*<\/UDN>/i.exec(await response.text())?.[1] ?? null;
  } catch {
    return null;
  }
}
