import Bonjour from 'bonjour-service';
import type { BeolinkDiscoveredDevice, DeviceDiscoveryOptions } from '@/ports/OutputDiscoveryPort';
import { isSonnRoomJid, readBeolinkOutputSettings } from '@/domain/outputs/beolinkOutputConfig';
import { createLogger } from '@/shared/logging/logger';

const log = createLogger('Transport', 'BeoLinkDiscovery');
const BROWSE_TIMEOUT_MS = 5000;

/** The part of a bonjour-service `Service` this reads. */
export type BeolinkMdnsService = {
  addresses?: string[];
  referer?: { address?: string };
  txt?: Record<string, unknown>;
};

/** What the picker is given of a product's announcement; null for what cannot be played to this way. */
export function toBeolinkDevice(service: BeolinkMdnsService): BeolinkDiscoveredDevice | null {
  const text = (key: string): string => {
    const value = service.txt?.[key];
    return typeof value === 'string' ? value.trim() : Buffer.isBuffer(value) ? value.toString('utf8').trim() : '';
  };
  const jid = text('jid');
  if (!readBeolinkOutputSettings({ jid }) || isSonnRoomJid(jid)) return null;
  // Only a Mozart product states its delay here. It takes audio in another form, which is not built.
  if (service.txt && Object.keys(service.txt).some((key) => key.toLowerCase() === 'renderdelayms')) return null;
  const host = service.addresses?.find((entry) => /^\d{1,3}(\.\d{1,3}){3}$/.test(entry)) ?? service.referer?.address;
  if (!host) return null;
  return { id: jid, jid, name: text('name') || jid.split('@')[0]!, host };
}

/** The B&O products on the network, by the service they find each other with. */
export function findBeolinkDevices(options: DeviceDiscoveryOptions = {}): Promise<BeolinkDiscoveredDevice[]> {
  return new Promise((resolve, reject) => {
    const bonjour = new Bonjour();
    const found = new Map<string, BeolinkDiscoveredDevice>();
    try {
      bonjour.find({ type: 'beocore', protocol: 'tcp' }, (service) => {
        const device = toBeolinkDevice(service as BeolinkMdnsService);
        if (device) found.set(device.id, device);
      });
    } catch (err) {
      bonjour.destroy();
      reject(err as Error);
      return;
    }
    setTimeout(() => {
      bonjour.destroy();
      log.debug('BeoLink search finished', { products: found.size });
      resolve([...found.values()].sort((a, b) => a.name.localeCompare(b.name)));
    }, options.timeoutMs ?? BROWSE_TIMEOUT_MS);
  });
}
