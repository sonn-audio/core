import Bonjour from 'bonjour-service';
import { createLogger } from '@/shared/logging/logger';
import { BLUOS_DEFAULT_PORT } from '@/shared/bluos/bluosHttp';
import { BluOsReadClient } from '@/shared/bluos/bluosReadClient';
import type { BluOsDiscoveredDevice, BluOsDiscoveryOptions } from '@/ports/OutputDiscoveryPort';

const log = createLogger('Transport', 'BluOSDiscovery');

/**
 * BluOS players found by browsing mDNS for `_musc._tcp` — the service the API names for finding
 * a player and the port to talk to it on (CI580 nodes answer on 11000, 11010, 11020, 11030) — or
 * read at one address typed by hand.
 *
 * One multicast browse for that one service type, for a few seconds. No subnet scan.
 */

/** The part of a bonjour-service `Service` this reads. */
export type BluOsMdnsService = {
  name?: string;
  host?: string;
  port?: number;
  addresses?: string[];
  referer?: { address?: string };
  txt?: Record<string, unknown>;
};

/** The part of bonjour-service used here; injectable for tests. */
export type BluOsMdnsBrowserFactory = () => {
  find(options: { type: string; protocol: 'tcp' }, onUp: (service: BluOsMdnsService) => void): { start(): void; stop(): void };
  destroy(): void;
};

export const BLUOS_MDNS_SERVICE_TYPE = 'musc';

/** How long a browse listens, unless told otherwise. */
const BROWSE_TIMEOUT_MS = 8_000;

/** How long a direct read of one address may take before the address counts as not a player. */
const DIRECT_READ_TIMEOUT_MS = 3_000;

/**
 * A player's id: its MAC and port when it gives its MAC (stable across address changes, as a Sonos
 * player's UDN is; a CI580 advertises one service per node with the same MAC, and the port keeps
 * them apart), else its address and port.
 */
function bluOsDeviceId(rawMac: string | undefined, host: string, port: number): string {
  const mac = rawMac?.replace(/[^0-9a-f]/gi, '').toLowerCase();
  return mac ? `bluos-${mac}-${port}` : `bluos-${host}-${port}`;
}

/** What the admin picker is given of an mDNS announcement; the rest of its TXT record stays here. */
export function toBluOsDiscoveredDevice(service: BluOsMdnsService): BluOsDiscoveredDevice | null {
  const txt: Record<string, string> = {};
  for (const [key, value] of Object.entries(service.txt ?? {})) {
    if (typeof value === 'string') txt[key] = value;
    else if (Buffer.isBuffer(value)) txt[key] = value.toString('utf8');
    else if (typeof value === 'number' || typeof value === 'boolean') txt[key] = String(value);
  }
  const addresses = Array.isArray(service.addresses) ? service.addresses.filter((entry) => typeof entry === 'string') : [];
  const ipv4 = addresses.find((entry) => /^\d{1,3}(\.\d{1,3}){3}$/.test(entry));
  const hostname = typeof service.host === 'string' && service.host ? service.host.replace(/\.$/, '') : undefined;
  // The IPv4 address when advertised, else the mDNS host name.
  const host = ipv4 ?? service.referer?.address ?? hostname;
  if (!host) {
    return null;
  }
  const port =
    typeof service.port === 'number' && Number.isInteger(service.port) && service.port > 0 && service.port <= 65535
      ? service.port
      : BLUOS_DEFAULT_PORT;
  return {
    id: bluOsDeviceId(txt.mac, host, port),
    name: (typeof service.name === 'string' && service.name.trim()) || hostname || host,
    host,
    port,
    model: txt.model || undefined,
    firmware: txt.version || undefined,
  };
}

export async function discoverBluOsPlayers(
  options: { timeoutMs?: number; createBrowser?: BluOsMdnsBrowserFactory } = {},
): Promise<BluOsDiscoveredDevice[]> {
  const timeoutMs = Math.max(1000, options.timeoutMs ?? BROWSE_TIMEOUT_MS);
  const bonjour = options.createBrowser ? options.createBrowser() : (new Bonjour() as unknown as ReturnType<BluOsMdnsBrowserFactory>);
  const players = new Map<string, BluOsDiscoveredDevice>();

  return new Promise<BluOsDiscoveredDevice[]>((resolve) => {
    let browser: { start(): void; stop(): void } | null = null;
    const finish = (): void => {
      clearTimeout(timer);
      try {
        browser?.stop();
      } catch {
        /* noop */
      }
      try {
        bonjour.destroy();
      } catch {
        /* noop */
      }
      const found = Array.from(players.values()).sort((a, b) => a.name.localeCompare(b.name));
      log.debug('bluos discovery finished', { players: found.length });
      resolve(found);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      browser = bonjour.find({ type: BLUOS_MDNS_SERVICE_TYPE, protocol: 'tcp' }, (service) => {
        const player = toBluOsDiscoveredDevice(service);
        if (player && !players.has(player.id)) {
          players.set(player.id, player);
          log.debug('bluos player seen', { model: player.model, firmware: player.firmware, port: player.port });
        }
      });
      browser.start();
    } catch (err) {
      log.warn('bluos discovery failed to start', { err });
      finish();
    }
  });
}

/**
 * Read one address directly (`/SyncStatus`, a read the read client allows), for an address typed
 * by hand. Null when nothing BluOS answers there, or the address is not one.
 */
export async function readBluOsPlayerAt(
  host: string,
  port: number | undefined,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<BluOsDiscoveredDevice | null> {
  let client: BluOsReadClient;
  try {
    client = new BluOsReadClient({
      host,
      port,
      requestTimeoutMs: options.timeoutMs ?? DIRECT_READ_TIMEOUT_MS,
      fetchImpl: options.fetchImpl,
    });
  } catch {
    return null;
  }
  try {
    const { value: sync } = await client.syncStatus();
    const resolvedPort = port ?? BLUOS_DEFAULT_PORT;
    return {
      id: bluOsDeviceId(sync.mac, host, resolvedPort),
      name: sync.name || host,
      host,
      port: resolvedPort,
      brand: sync.brand || undefined,
      model: sync.model || undefined,
      firmware: sync.firmware || undefined,
      groupSecondary: sync.primary !== null,
    };
  } catch (err) {
    log.debug('bluos direct read failed', { message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** The discovery port's `bluos`: one address read directly, or an mDNS browse. */
export async function findBluOsDevices(
  options: BluOsDiscoveryOptions = {},
  /** For tests: the mDNS browser and the transport. */
  deps: { createBrowser?: BluOsMdnsBrowserFactory; fetchImpl?: typeof fetch } = {},
): Promise<BluOsDiscoveredDevice[]> {
  const host = options.host?.trim();
  if (host) {
    const device = await readBluOsPlayerAt(host, options.port, { timeoutMs: options.timeoutMs, fetchImpl: deps.fetchImpl });
    return device ? [device] : [];
  }
  return discoverBluOsPlayers({ timeoutMs: options.timeoutMs, createBrowser: deps.createBrowser });
}
