/**
 * Where `/` and the retired player's address go.
 *
 * Sonn UI is the server's interface, so `/` opens it; there is no page asking where to go any more,
 * and the console is at `/admin/` for whoever wants it.
 *
 * `/player/` was the player, which Sonn UI replaced. A bookmark or a tab left open there is sent on,
 * but `sw.js` is not: the player registered a service worker at `/player/`, and a browser checking it
 * for an update unregisters it on a 404, where a redirect would only fail the check and keep it.
 */
export function frontDoor(pathname: string): { status: number; location?: string } | null {
  if (pathname === '/' || pathname === '/index.html') {
    return { status: 302, location: '/ui/' };
  }
  if (pathname === '/player/sw.js') {
    return { status: 404 };
  }
  if (pathname === '/player' || pathname.startsWith('/player/')) {
    return { status: 302, location: '/ui/' };
  }
  return null;
}
