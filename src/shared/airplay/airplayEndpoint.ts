import { isIP } from 'node:net';

/** Where an AirPlay 2 receiver answers. */
export const AIRPLAY_PORT = 7000;

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;

/**
 * Whether `host` is a host name or an IP address and nothing more: no port, no path, no scheme.
 *
 * What a typed address is held against before the server asks it anything, so that an address
 * with its port still on it is refused as such, and never answered with "nothing there".
 */
export function isAirplayHost(host: string): boolean {
  return isIP(host) !== 0 || HOST_NAME.test(host);
}
