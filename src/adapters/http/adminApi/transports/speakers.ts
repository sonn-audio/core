/**
 * One speaker, however many ways it can be played to.
 *
 * A search per protocol answers "which AirPlay devices are there?", which is not what somebody
 * setting up a room asks. They have a speaker in mind, and that speaker often answers to three
 * protocols at once: a Sonos is also an AirPlay and a DLNA device, a television is AirPlay, Cast
 * and DLNA. Listed per protocol it is three entries in three lists and the choice between them is
 * left to someone who cannot know which plays best.
 *
 * So what every search found is gathered by address: one entry a speaker, with the ways to it
 * and the one this server would take.
 */
import type {
  AirplayDeviceDescriptor,
  BluOsDiscoveredDevice,
  DlnaDiscoveredDevice,
  GoogleCastDeviceDescriptor,
  SonosDiscoveredDevice,
} from '@/ports/OutputDiscoveryPort';

/** The transports a network search can find, by the id a zone's output carries. */
export type SpeakerProtocol = 'sonos' | 'bluos' | 'airplay' | 'googleCast' | 'dlna';

/**
 * Which way is taken when a speaker offers several, best first.
 *
 * A system's own protocol comes before a general one: it groups and keeps time the way the
 * speaker's own app does. AirPlay comes before Cast and DLNA because it carries a clock, so
 * rooms can play together; DLNA is last, as the one every renderer has and none does well.
 */
export const SPEAKER_PROTOCOL_ORDER: readonly SpeakerProtocol[] = ['sonos', 'bluos', 'airplay', 'googleCast', 'dlna'];

export interface SpeakerWay {
  protocol: SpeakerProtocol;
  /** The device as that protocol's own search returns it, so it can be set up exactly as from there. */
  device: Record<string, unknown>;
}

export interface FoundSpeaker {
  /** The address the ways share. */
  address: string;
  name: string;
  model: string;
  ways: SpeakerWay[];
  /** The way this server would take. */
  suggested: SpeakerProtocol;
}

export interface FoundDevices {
  airplay?: AirplayDeviceDescriptor[];
  googleCast?: GoogleCastDeviceDescriptor[];
  dlna?: DlnaDiscoveredDevice[];
  sonos?: Array<SonosDiscoveredDevice & { id?: string }>;
  bluos?: BluOsDiscoveredDevice[];
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function mergeSpeakers(found: FoundDevices): FoundSpeaker[] {
  type Gathered = { names: Partial<Record<SpeakerProtocol, string>>; model: string; ways: Map<SpeakerProtocol, SpeakerWay> };
  const byAddress = new Map<string, Gathered>();
  const add = (protocol: SpeakerProtocol, address: string, name: string, model: string, device: object, replace = false): void => {
    const key = address.trim().toLowerCase();
    if (!key) return;
    const entry: Gathered = byAddress.get(key) ?? { names: {}, model: '', ways: new Map() };
    if (!entry.ways.has(protocol) || replace) {
      entry.ways.set(protocol, { protocol, device: device as Record<string, unknown> });
      if (name) entry.names[protocol] = name;
    }
    if (model && !entry.model) entry.model = model;
    byAddress.set(key, entry);
  };

  for (const device of found.sonos ?? []) {
    // A surround or a sub plays what its room plays and is no room of its own.
    if (device.passiveSatellite) continue;
    add('sonos', device.host, text(device.roomName) || text(device.name), text(device.model), device);
  }
  for (const device of found.bluos ?? []) {
    add('bluos', device.host, text(device.name), [text(device.brand), text(device.model)].filter(Boolean).join(' '), device);
  }
  for (const device of found.airplay ?? []) {
    // The output speaks the older of the two AirPlay advertisements, so that one is kept when a
    // device sends both.
    add('airplay', text(device.address) || device.host, text(device.name), text(device.txt?.am) || text(device.txt?.model), device, device.protocol === 'raop');
  }
  for (const device of found.googleCast ?? []) {
    add('googleCast', text(device.address) || device.host, text(device.name), text(device.model), device);
  }
  for (const device of found.dlna ?? []) {
    add('dlna', text(device.address) || device.host, text(device.name), '', device);
  }

  const speakers: FoundSpeaker[] = [];
  for (const [address, entry] of byAddress) {
    const ways = SPEAKER_PROTOCOL_ORDER.flatMap((protocol) => {
      const way = entry.ways.get(protocol);
      return way ? [way] : [];
    });
    const first = ways[0];
    if (!first) continue;
    const named = SPEAKER_PROTOCOL_ORDER.map((protocol) => entry.names[protocol]).find(Boolean);
    speakers.push({ address, name: named ?? address, model: entry.model, ways, suggested: first.protocol });
  }
  return speakers.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.address.localeCompare(b.address));
}
