/**
 * The name a server has until somebody gives it one.
 *
 * A Miniserver names its Audioserver, and an installation used to wait for that: until then it was
 * "Unconfigured", on the network and on its own screens. A Miniserver is no longer needed, so a
 * server names itself from the start, and a Miniserver that pairs later still names it over that.
 *
 * The serial's last six characters are in the name because the name is what tells two servers
 * apart wherever they are listed: in a media app, in a speaker's choice of server, on the network.
 */
const PRODUCT = 'sonn core';

/** What every installation was called before it named itself. */
const PLACEHOLDER = 'Unconfigured';

export function defaultServerName(macId: string | null | undefined): string {
  const hex = (macId ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex ? `${PRODUCT} ${hex.slice(-6)}` : PRODUCT;
}

/**
 * Whether a name is the server's own and not one it was given: none at all, the placeholder of an
 * installation from before, or the default of a serial it has since changed away from.
 */
export function isOwnServerName(name: string | null | undefined): boolean {
  const told = name?.trim();
  return !told || told === PLACEHOLDER || /^sonn core( [0-9A-F]{1,6})?$/.test(told);
}
