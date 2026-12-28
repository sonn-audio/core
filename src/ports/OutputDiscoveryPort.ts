import type { OutputConfigDefinition } from '@/ports/OutputsTypes';

/** How long to look, and where. `host` skips the scan and probes one address directly. */
export type DeviceDiscoveryOptions = {
  host?: string;
  timeoutMs?: number;
  /** SSDP `MX`: the window a device may wait before answering, in seconds. */
  mx?: number;
};

export interface AirplayDeviceDescriptor {
  id: string;
  name: string;
  host: string;
  address?: string;
  port: number;
  protocol: 'airplay' | 'raop';
  txt?: Record<string, unknown>;
}

export interface GoogleCastDeviceDescriptor {
  id: string;
  name: string;
  host: string;
  address?: string;
  port: number;
  manufacturer?: string;
  model?: string;
  txt?: Record<string, unknown>;
}

export interface DlnaDiscoveredDevice {
  id: string;
  name?: string;
  host: string;
  address?: string;
  location: string;
  controlUrl?: string;
  renderingControlUrl?: string;
}

/**
 * Sonos asks a different question than plain SSDP: a household can be named or filtered, and a
 * scan of the subnet is a fallback the caller opts into rather than the default.
 */
export type SonosDiscoveryOptions = {
  preferredName?: string;
  householdId?: string;
  allowNetworkScan?: boolean;
  timeoutMs?: number;
};

export interface SonosDiscoveredDevice {
  host: string;
  /** UPnP port, when not 1400: the zones of an Amp Multi share one address and differ in this. */
  port?: number;
  name?: string;
  roomName?: string;
  /** Model from the UPnP device description, e.g. "Sonos Beam". */
  model?: string;
  udn?: string;
  householdId?: string;
  /**
   * Passive/bonded satellite (e.g. stereo pair member, surround, sub).
   * These should not be selectable as standalone playback targets.
   */
  passiveSatellite?: boolean;
}

/** Browse mDNS for BluOS players, or, with `host`, read one address directly. */
export type BluOsDiscoveryOptions = {
  host?: string;
  /** With `host` only: the port to read it on (default 11000). */
  port?: number;
  timeoutMs?: number;
};

export interface BluOsDiscoveredDevice {
  /**
   * Stable across address changes when the player gives its MAC, which it is made from (as a
   * Sonos player's UDN is); else its address and port.
   */
  id: string;
  name: string;
  /** What to put in the output's `host`. */
  host: string;
  port: number;
  brand?: string;
  /** e.g. "M10v3". */
  model?: string;
  /** BluOS firmware, e.g. "4.18.26". */
  firmware?: string;
  /** Read directly: the player is a secondary in a group, and its playback is the group's. */
  groupSecondary?: boolean;
}

/** A B&O product that can be played to over BeoLink Multiroom. */
export interface BeolinkDiscoveredDevice {
  id: string;
  /** Its name on the BeoLink network, which stays when its address changes. */
  jid: string;
  name: string;
  host: string;
}

/**
 * Finding playback devices on the network, and saying which kinds exist.
 *
 * A method per protocol rather than one, because the protocols do not answer alike: mDNS browses
 * for a service type and SSDP asks the subnet a question with a wait window. Flattening them onto
 * a single signature would mean inventing options that most of them ignore.
 *
 * A port because the admin routes are its only caller and they used to reach the output families
 * directly — which made a route that lists AirPlay speakers impossible to exercise
 * without real hardware answering on the wire.
 */
export interface OutputDiscoveryPort {
  /** The output kinds this server can drive, for the admin UI's picker. */
  readonly definitions: readonly OutputConfigDefinition[];
  /** Browse mDNS, or, with `host`, read the one AirPlay 2 receiver at that address. */
  airplay(options?: DeviceDiscoveryOptions): Promise<AirplayDeviceDescriptor[]>;
  googleCast(timeoutMs?: number, explicitHosts?: string[]): Promise<GoogleCastDeviceDescriptor[]>;
  dlna(options?: DeviceDiscoveryOptions): Promise<DlnaDiscoveredDevice[]>;
  sonos(options?: SonosDiscoveryOptions): Promise<SonosDiscoveredDevice[]>;
  bluos(options?: BluOsDiscoveryOptions): Promise<BluOsDiscoveredDevice[]>;
  beolink(options?: DeviceDiscoveryOptions): Promise<BeolinkDiscoveredDevice[]>;
}
