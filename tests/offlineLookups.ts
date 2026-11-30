/**
 * The library looks pictures up online while it scans: album covers on MusicBrainz and the Cover Art
 * Archive, artist pictures on Wikidata. In tests those were real requests, one a second at most,
 * which made every library test take 15 to 40 s and fail on a slow network. They are answered here
 * as a service that is down, which the library already handles; a test that wants something else
 * stubs `fetch` itself, as before.
 */
const ONLINE_LOOKUP_HOSTS = /(^|\.)(musicbrainz\.org|coverartarchive\.org|wikidata\.org|wikimedia\.org)$/i;

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  try {
    if (ONLINE_LOOKUP_HOSTS.test(new URL(url).hostname)) {
      return new Response('offline in tests', { status: 503 });
    }
  } catch {
    // Not a URL this guard can read; leave it to fetch.
  }
  return realFetch(input, init);
}) as typeof fetch;

export {};
