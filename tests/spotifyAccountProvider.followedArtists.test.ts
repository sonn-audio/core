import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function newProvider(): SpotifyAccountProvider {
  const provider = new SpotifyAccountProvider({
    providerId: 'spotify@Bianca',
    account: { id: 'Bianca', spotifyId: 'bianca', user: 'Bianca', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  });
  (provider as any).accessToken = 'test-token';
  (provider as any).tokenExpiresAt = Date.now() + 60_000;
  return provider;
}

/**
 * `/me/following?type=artist` as Spotify serves it: no `offset`, pages of at most 50 joined by
 * an `after` cursor (the last artist id of the page), and a null cursor on the last page.
 */
function followingStub(count: number, seen: Array<string | null>, cursorOverride?: string) {
  return (async (input: any) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname !== '/v1/me/following' || url.searchParams.get('type') !== 'artist') {
      return json({ error: 'unexpected-url', url: url.toString() }, 404);
    }
    if (url.searchParams.has('offset')) {
      return json({ error: { status: 400, message: 'offset is not supported' } }, 400);
    }
    const limit = Number(url.searchParams.get('limit')) || 20;
    if (limit > 50) {
      return json({ error: { status: 400, message: 'Invalid limit' } }, 400);
    }
    const after = url.searchParams.get('after');
    seen.push(after);
    const start = after ? Number(after.replace('artist-', '')) + 1 : 0;
    const end = Math.min(count, start + limit);
    const items = Array.from({ length: Math.max(0, end - start) }, (_, i) => ({
      id: `artist-${start + i}`,
      name: `Artist ${start + i}`,
      images: [],
    }));
    const last = end >= count;
    return json({
      artists: {
        items,
        total: count,
        limit,
        cursors: { after: cursorOverride ?? (last ? null : `artist-${end - 1}`) },
        next: last ? null : `https://api.spotify.com/v1/me/following?type=artist&after=artist-${end - 1}`,
      },
    });
  }) as typeof fetch;
}

test('spotify followed artists follow the after cursor past the first 50 (issue #519)', async () => {
  const originalFetch = global.fetch;
  const seen: Array<string | null> = [];
  global.fetch = followingStub(257, seen);

  try {
    const provider = newProvider();

    const first = await provider.getFolder('artists', 0, 120);
    assert.equal(first?.totalitems, 257);
    assert.equal(first?.items?.length, 120);
    assert.equal(first?.items?.[0]?.name, 'Artist 0');
    assert.equal(first?.items?.[119]?.name, 'Artist 119');
    assert.deepEqual(seen, [null, 'artist-49', 'artist-99']);

    const last = await provider.getFolder('artists', 240, 120);
    assert.equal(last?.totalitems, 257);
    assert.equal(last?.items?.length, 17);
    assert.equal(last?.items?.[0]?.name, 'Artist 240');
    assert.equal(last?.items?.[16]?.name, 'Artist 256');

    const past = await provider.getFolder('artists', 300, 50);
    assert.equal(past?.totalitems, 257);
    assert.equal(past?.items?.length, 0, 'a window past the end is empty, not the first page');
  } finally {
    global.fetch = originalFetch;
  }
});

test('spotify followed artists stop when the cursor does not move (issue #519)', async () => {
  const originalFetch = global.fetch;
  const seen: Array<string | null> = [];
  global.fetch = followingStub(257, seen, 'artist-49');

  try {
    const provider = newProvider();
    const folder = await provider.getFolder('artists', 0, 200);
    assert.deepEqual(seen, [null, 'artist-49'], 'a repeated cursor ends the walk');
    assert.equal(folder?.items?.length, 100);
  } finally {
    global.fetch = originalFetch;
  }
});
