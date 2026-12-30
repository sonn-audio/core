import { request } from 'node:http';
import { isIP } from 'node:net';
import type { AirplayDeviceDescriptor, DeviceDiscoveryOptions } from '@/ports/OutputDiscoveryPort';
import Bonjour from 'bonjour-service';
import { parseBinaryPlist } from '@sonn-audio/node-airplay';
import { createLogger } from '@/shared/logging/logger';
import { AIRPLAY_PORT, airplayDeviceId, isAirplayHost } from '@/shared/airplay/airplayEndpoint';

const log = createLogger('Transport', 'AirPlayDiscovery');

/** Where an AirPlay 2 receiver describes itself. */
const INFO_PATH = '/info';
/** A description is a few hundred bytes; anything far past that is not one. */
const INFO_MAX_BYTES = 256 * 1024;

/**
 * AirPlay devices on the network, or, with `host`, the one device at that address.
 *
 * The search is mDNS, which stays inside its own subnet: a speaker on another VLAN is never in
 * the list, however well the server reaches it. Asked by address, the device is read directly.
 */
export async function findAirplayDevices(options: DeviceDiscoveryOptions = {}): Promise<AirplayDeviceDescriptor[]> {
  const host = options.host?.trim();
  if (!host) {
    return discoverAirplayDevices(options.timeoutMs);
  }
  if (!isAirplayHost(host)) {
    throw new RangeError('invalid AirPlay host: a host name or an IP address');
  }
  const device = await readAirplayDevice(host, options.timeoutMs);
  return device ? [device] : [];
}

/**
 * The AirPlay 2 receiver at `host`, from its own description, or null when none answers there.
 *
 * Every AirPlay 2 receiver hands out `GET /info` before any pairing: its name, model and the
 * same features and flags it advertises over mDNS. That is all the picker needs, and reading it
 * changes nothing on the device. A receiver that speaks only the older protocol has no such
 * page and is not found this way.
 */
export async function readAirplayDevice(
  host: string,
  timeoutMs = 4000,
  port = AIRPLAY_PORT,
): Promise<AirplayDeviceDescriptor | null> {
  let body: Buffer;
  try {
    body = await getInfo(host, port, timeoutMs);
  } catch (err) {
    log.debug('airplay device did not answer by address', { host, err });
    return null;
  }
  let info: Record<string, unknown>;
  try {
    const parsed = parseBinaryPlist(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    info = parsed as Record<string, unknown>;
  } catch (err) {
    log.debug('airplay device answered with no description', { host, err });
    return null;
  }
  const text = (key: string): string | undefined => {
    const value = info[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const txt: Record<string, unknown> = {};
  const features = wholeNumber(info.features);
  // As mDNS words it: the low half, then the high half.
  if (features !== undefined) txt.features = `0x${(features & 0xffffffffn).toString(16).toUpperCase()},0x${(features >> 32n).toString(16).toUpperCase()}`;
  const flags = wholeNumber(info.statusFlags);
  if (flags !== undefined) txt.flags = `0x${flags.toString(16)}`;
  for (const [from, to] of [['model', 'model'], ['deviceID', 'deviceid'], ['manufacturer', 'manufacturer'], ['sourceVersion', 'srcvers']] as const) {
    const value = text(from);
    if (value) txt[to] = value;
  }
  return {
    id: `airplay-${host}-${port}`,
    name: text('name') ?? host,
    host,
    ...(isIP(host) !== 0 ? { address: host } : {}),
    port,
    protocol: 'airplay',
    txt,
  };
}

/** A plist integer, whichever way the parser hands it over. */
function wholeNumber(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return undefined;
}

function getInfo(host: string, port: number, timeoutMs: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const req = request(
      { host, port, path: INFO_PATH, method: 'GET', timeout: Math.max(500, timeoutMs), headers: { 'User-Agent': 'AirPlay/409.16', 'X-Apple-ProtocolVersion': '1' } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`airplay info answered ${String(res.statusCode)}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > INFO_MAX_BYTES) {
            req.destroy(new Error('airplay info is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('airplay info timed out')));
    req.on('error', reject);
    req.end();
  });
}

export async function discoverAirplayDevices(timeoutMs = 5000): Promise<AirplayDeviceDescriptor[]> {
  const bonjour = new Bonjour();
  const services = new Map<string, AirplayDeviceDescriptor>();
  const browsers: Array<ReturnType<Bonjour['find']>> = [];

  const close = (): void => {
    browsers.forEach((browser) => {
      try {
        browser.stop();
      } catch {
        /* noop */
      }
    });
    try {
      bonjour.destroy();
    } catch {
      /* noop */
    }
  };

  return new Promise<AirplayDeviceDescriptor[]>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      close();
      const entries = Array.from(services.values());
      entries.sort((a, b) => a.name.localeCompare(b.name));
      resolve(entries);
    };

    try {
      browsers.push(
        bonjour.find({ type: 'airplay', protocol: 'tcp' }, (service) =>
          addAirplayService(services, service, 'airplay'),
        ),
      );
      browsers.push(
        bonjour.find({ type: 'raop', protocol: 'tcp' }, (service) =>
          addAirplayService(services, service, 'raop'),
        ),
      );
      browsers.forEach((browser) => browser.start());
    } catch (err) {
      log.warn('airplay discovery failed to start', { err });
      finish();
      return;
    }

    const timer = setTimeout(finish, Math.max(2000, timeoutMs));
  });
}

/**
 * Takes one mDNS answer into `services`, the devices found so far, unless it is the room of
 * a Sonn server or a device that is in the list already.
 */
export function addAirplayService(
  services: Map<string, AirplayDeviceDescriptor>,
  service: any,
  advertisedProtocol: 'airplay' | 'raop',
): void {
  const txt = service.txt as Record<string, unknown> | undefined;
  // The room of a Sonn server, this one or another: the newer advertisement names its model as
  // `model`, the older one as `am`.
  if ([txt?.model, txt?.am].some((model) => typeof model === 'string' && model.toLowerCase() === 'sonncoreairplay')) {
    return;
  }
  const protocol =
    advertisedProtocol === 'airplay' && !airplayTxtSuggestsAirPlay2(txt)
      ? 'raop'
      : advertisedProtocol;
  const addresses = Array.isArray(service.addresses)
    ? (service.addresses as string[])
    : [];
  const ipv4 = addresses.find((addr) => addr && addr.includes('.')) ?? addresses[0];
  const hostFromName = typeof service.host === 'string' && service.host ? service.host : service.name;
  const host = hostFromName || ipv4 || service.fqdn || '';
  const port =
    typeof service.port === 'number' && service.port > 0
      ? service.port
      : advertisedProtocol === 'airplay'
        ? 7000
        : 5000;
  // One machine can run several receivers, each on a port of its own, so an address alone is not
  // one device. The device id tells them apart wherever it is announced; without it, the port does.
  const where = (ipv4 || host || '').toLowerCase();
  const keyBase = airplayDeviceId(service.name, txt) || (where ? `${where}:${port}` : String(service.name || '').toLowerCase());
  const key = keyBase ? `${protocol}:${keyBase}` : '';
  const descriptor: AirplayDeviceDescriptor = {
    id: `${protocol}-${host ?? 'unknown'}-${port}`,
    name: service.name || host || `AirPlay (${protocol})`,
    host: host || 'unknown',
    address: ipv4,
    port,
    protocol,
    txt,
  };
  const at = key || descriptor.id;
  const known = services.get(at);
  // An answer can come in without an address; one that has it says more about the same device.
  if (!known || (!known.address && descriptor.address)) {
    services.set(at, descriptor);
  }
}

export function airplayTxtSuggestsAirPlay2(txt: Record<string, unknown> | undefined): boolean {
  if (!txt) {
    return false;
  }
  const keys = new Set(Object.keys(txt).map((key) => key.toLowerCase()));
  return ['pi', 'psi', 'gid', 'gcgl', 'pk'].some((key) => keys.has(key));
}
