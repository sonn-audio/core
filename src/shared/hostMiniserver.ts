/**
 * The Miniserver a host says this installation belongs to.
 *
 * A program that runs the server for a Loxone owner already knows three things a server on its
 * own has to be told in the admin screen: that the installation is a Loxone one, which
 * Miniserver it is, and that its users are the ones who administer it. Naming the Miniserver
 * says all three. See `docs/running-under-a-host.md`.
 */
export const HOST_MINISERVER_ENV = 'SONN_LOXONE_MINISERVER';

/**
 * The base URL of that Miniserver, or null when the host named none or named something that is
 * not an address. Accepts `host`, `host:port` and a full `http(s)://host[:port]`; without a
 * scheme it is http, which is what a Miniserver speaks on its own network.
 */
export function hostMiniserverUrl(): string | null {
  const raw = (process.env[HOST_MINISERVER_ENV] ?? '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return null;
  // `host` leaves a default port out, so the same Miniserver always reads the same.
  return `${url.protocol}//${url.host}`;
}

/** Whether the host named something in the variable that could not be read as an address. */
export function hostMiniserverIsUnreadable(): boolean {
  return (process.env[HOST_MINISERVER_ENV] ?? '').trim() !== '' && hostMiniserverUrl() === null;
}
