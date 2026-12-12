import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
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

async function withFetch<T>(fetcher: (url: URL) => Response, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return fetcher(url);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('where the account plays: the device it is on, and whether it is playing', async () => {
  const provider = newProvider();
  await withFetch(
    (url) =>
      url.pathname === '/v1/me/player'
        ? json({ is_playing: true, device: { id: 'phone-id', name: "Bianca's iPhone", is_active: true } })
        : json({}, 404),
    async () => {
      assert.deepEqual(await provider.currentPlayback(), {
        isPlaying: true,
        deviceId: 'phone-id',
        deviceName: "Bianca's iPhone",
      });
    },
  );
});

test('an account playing nowhere is a 204, read as nothing rather than as an api error', async () => {
  const provider = newProvider();
  const warnings: unknown[] = [];
  (provider as any).log = { ...(provider as any).log, warn: (...args: unknown[]) => warnings.push(args) };
  await withFetch(
    () => new Response(null, { status: 204 }),
    async () => {
      assert.equal(await provider.currentPlayback(), null);
    },
  );
  assert.deepEqual(warnings, []);
});
