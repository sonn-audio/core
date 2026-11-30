import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';

// A room favourite that is a single Spotify track: the metadata lookup asked for `track:<id>`, the
// whole ref went into the URL, and Spotify answered 400 "Invalid base62 id" (#470).

test('a track is looked up by its bare id, whatever form it is asked in (#470)', async () => {
  const provider = new SpotifyAccountProvider({
    providerId: 'spotify@Bianca',
    account: { id: 'Bianca', spotifyId: 'bianca', user: 'Bianca', refreshToken: 'unused-in-test' },
    persistAccount: async () => null,
  });
  (provider as any).accessToken = 'test-token';
  (provider as any).tokenExpiresAt = Date.now() + 60_000;
  const asked: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    asked.push(url.pathname);
    return new Response(
      JSON.stringify({ id: '5qlfsiq1kUHRhZcgGznbeS', name: 'Meeresrauschen', artists: [], album: { name: '', images: [] }, duration_ms: 225000 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    for (const ref of ['track:5qlfsiq1kUHRhZcgGznbeS', 'spotify:track:5qlfsiq1kUHRhZcgGznbeS', 'spotify@Bianca:track:5qlfsiq1kUHRhZcgGznbeS', '5qlfsiq1kUHRhZcgGznbeS']) {
      assert.ok(await provider.getTrack(ref), ref);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual([...new Set(asked)], ['/v1/tracks/5qlfsiq1kUHRhZcgGznbeS']);
});
