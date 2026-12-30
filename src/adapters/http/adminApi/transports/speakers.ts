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
 *
 * Not every player is found by searching. A Sendspin, Squeezelite or Snapcast player comes to
 * the server itself, and is listed here from who is connected: to whoever sets up a room it is a
 * speaker like the others.
 */
import type {
  AirplayDeviceDescriptor,
  BeolinkDiscoveredDevice,
  BluOsDiscoveredDevice,
  DlnaDiscoveredDevice,
  GoogleCastDeviceDescriptor,
  SonosDiscoveredDevice,
} from '@/ports/OutputDiscoveryPort';
import { airplayDeviceId } from '@/shared/airplay/airplayEndpoint';

/** The transports a speaker can be found by, by the id a zone's output carries. */
export type SpeakerProtocol = 'sendspin' | 'sonos' | 'bluos' | 'squeezelite' | 'snapcast' | 'airplay' | 'googleCast' | 'dlna' | 'beolink';

/**
 * Which way is taken when a speaker offers several, best first.
 *
 * Sendspin is first: it is the protocol this server keeps time in. A system's own protocol comes
 * before a general one: it groups and keeps time the way the speaker's own app does. A player
 * somebody pointed at this server, Squeezelite or Snapcast, is there to be played to that way,
 * so it comes before what the speaker also happens to answer to. AirPlay comes before Cast and
 * DLNA because it carries a clock, so rooms can play together; DLNA is last, as the one every
 * renderer has and none does well. BeoLink comes after all of them while it is new: it is there to
 * be chosen, not suggested.
 */
export const SPEAKER_PROTOCOL_ORDER: readonly SpeakerProtocol[] = [
  'sendspin',
  'sonos',
  'bluos',
  'squeezelite',
  'snapcast',
  'airplay',
  'googleCast',
  'dlna',
  'beolink',
];

export interface SpeakerWay {
  protocol: SpeakerProtocol;
  /** The device as that protocol's own search returns it, so it can be set up exactly as from there. */
  device: Record<string, unknown>;
}

export interface FoundSpeaker {
  /** The address the ways share; empty for a player that is known by its id alone. */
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
  beolink?: BeolinkDiscoveredDevice[];
  /** The players that come to the server themselves, as each one's own list answers. */
  sendspin?: Array<{ clientId: string; name?: string | null; address?: string | null }>;
  squeezelite?: Array<{ playerId: string; name?: string | null; address?: string | null }>;
  snapcast?: Array<{ clientId: string }>;
}

/**
 * What this server itself puts on the network for a phone to play to: each room as an AirPlay
 * receiver and as a DLNA renderer. They answer a search like any speaker and are none, and a
 * room set to play through its own receiver would play into itself.
 */
export interface OwnReceivers {
  /** The hardware address each room's AirPlay receiver announces, as twelve lower-case hex digits. */
  airplay: ReadonlySet<string>;
  /** The UDN of each room's DLNA renderer, in lower case. */
  dlna: ReadonlySet<string>;
  /**
   * The Sendspin players that are Sonn Clients. A room takes one as its Sonn Client, where it is
   * set up whole; as a player among the others it would be the same speaker offered twice.
   */
  sonnClients?: ReadonlySet<string>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The hardware address an AirPlay device announces, as twelve lower-case hex digits. */
const airplayHardwareId = (device: AirplayDeviceDescriptor): string => airplayDeviceId(device.name, device.txt);

/** An address as the searches write it: a connection reports IPv4 inside IPv6, a search does not. */
const plainAddress = (value: unknown): string => text(value).replace(/^::ffff:/i, '').toLowerCase();

/**
 * Which receiver each AirPlay advertisement belongs to. Two at one address are the same receiver
 * when they name the same device id or the same port: a port has one receiver behind it, also when
 * only one of its advertisements names an id.
 */
function airplayReceivers(devices: AirplayDeviceDescriptor[], at: (device: AirplayDeviceDescriptor) => string): (device: AirplayDeviceDescriptor) => string {
  const receivers: Array<{ at: string; ids: Set<string>; ports: Set<number>; devices: AirplayDeviceDescriptor[] }> = [];
  for (const device of devices) {
    const id = airplayHardwareId(device);
    const same = receivers.filter((entry) => entry.at === at(device) && (entry.ports.has(device.port) || (id !== '' && entry.ids.has(id))));
    const receiver = same[0] ?? { at: at(device), ids: new Set<string>(), ports: new Set<number>(), devices: [] };
    if (!same[0]) receivers.push(receiver);
    // One advertisement can tie together two that had nothing in common by themselves.
    for (const other of same.slice(1)) {
      other.ids.forEach((value) => receiver.ids.add(value));
      other.ports.forEach((value) => receiver.ports.add(value));
      receiver.devices.push(...other.devices);
      receivers.splice(receivers.indexOf(other), 1);
    }
    if (id) receiver.ids.add(id);
    receiver.ports.add(device.port);
    receiver.devices.push(device);
  }
  const names = new Map(receivers.flatMap((entry, index) => entry.devices.map((device) => [device, String(index)] as const)));
  return (device) => names.get(device) ?? '';
}

export function mergeSpeakers(found: FoundDevices, own?: OwnReceivers): FoundSpeaker[] {
  type Gathered = { address: string; names: Partial<Record<SpeakerProtocol, string>>; model: string; ways: Map<SpeakerProtocol, SpeakerWay> };
  const byAddress = new Map<string, Gathered>();
  const add = (protocol: SpeakerProtocol, address: string, name: string, model: string, device: object, replace = false, apart = ''): void => {
    const at = address.trim().toLowerCase();
    // `apart` keeps an entry to itself: a player without an address, or one of several at one.
    const key = apart ? `${at}#${protocol}:${apart}` : at;
    if (!key) return;
    const entry: Gathered = byAddress.get(key) ?? { address: at, names: {}, model: '', ways: new Map() };
    if (!entry.ways.has(protocol) || replace) {
      entry.ways.set(protocol, { protocol, device: device as Record<string, unknown> });
      if (name) entry.names[protocol] = name;
    }
    if (model && !entry.model) entry.model = model;
    byAddress.set(key, entry);
  };

  // A machine can run several players of one kind, one for each of its outputs. Each is a speaker
  // of its own then, and none of them is the one its address stands for.
  const players = <T>(list: T[], address: (entry: T) => string): Array<[T, string, boolean]> => {
    const count = new Map<string, number>();
    for (const entry of list) count.set(address(entry), (count.get(address(entry)) ?? 0) + 1);
    return list.map((entry) => [entry, address(entry), address(entry) === '' || (count.get(address(entry)) ?? 0) > 1]);
  };
  const sendspin = (found.sendspin ?? []).filter((client) => text(client.clientId) && !own?.sonnClients?.has(text(client.clientId)));
  for (const [client, address, alone] of players(sendspin, (entry) => plainAddress(entry.address))) {
    add('sendspin', address, text(client.name) || text(client.clientId), '', client, false, alone ? text(client.clientId) : '');
  }
  const squeezelite = (found.squeezelite ?? []).filter((player) => text(player.playerId));
  for (const [player, address, alone] of players(squeezelite, (entry) => plainAddress(entry.address))) {
    add('squeezelite', address, text(player.name) || text(player.playerId), '', player, false, alone ? text(player.playerId) : '');
  }
  // A Snapcast client says who it is and not where.
  for (const client of found.snapcast ?? []) {
    if (text(client.clientId)) add('snapcast', '', text(client.clientId), '', client, false, text(client.clientId));
  }

  for (const device of found.sonos ?? []) {
    // A surround or a sub plays what its room plays and is no room of its own.
    if (device.passiveSatellite) continue;
    add('sonos', device.host, text(device.roomName) || text(device.name), text(device.model), device);
  }
  for (const device of found.bluos ?? []) {
    add('bluos', device.host, text(device.name), [text(device.brand), text(device.model)].filter(Boolean).join(' '), device);
  }
  // One machine can run several AirPlay receivers, such as a Shairport Sync for each of its
  // outputs. Each is a speaker of its own then.
  const airplay = (found.airplay ?? []).filter((device) => !own?.airplay.has(airplayHardwareId(device)));
  const airplayAt = (device: AirplayDeviceDescriptor): string => (text(device.address) || device.host).trim().toLowerCase();
  const receiverOf = airplayReceivers(airplay, airplayAt);
  const receiversAt = new Map<string, Set<string>>();
  for (const device of airplay) {
    const receivers = receiversAt.get(airplayAt(device)) ?? new Set<string>();
    receivers.add(receiverOf(device));
    receiversAt.set(airplayAt(device), receivers);
  }
  for (const device of airplay) {
    const several = (receiversAt.get(airplayAt(device))?.size ?? 0) > 1;
    // The output speaks the older of the two AirPlay advertisements, so that one is kept when a
    // device sends both.
    add('airplay', airplayAt(device), text(device.name), text(device.txt?.am) || text(device.txt?.model), device, device.protocol === 'raop', several ? receiverOf(device) : '');
  }
  for (const device of found.googleCast ?? []) {
    add('googleCast', text(device.address) || device.host, text(device.name), text(device.model), device);
  }
  for (const device of found.dlna ?? []) {
    if (own?.dlna.has(text(device.id).toLowerCase())) continue;
    add('dlna', text(device.address) || device.host, text(device.name), '', device);
  }
  for (const device of found.beolink ?? []) {
    add('beolink', device.host, text(device.name), '', device);
  }

  const speakers: FoundSpeaker[] = [];
  for (const entry of byAddress.values()) {
    const address = entry.address;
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
