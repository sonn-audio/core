import assert from 'node:assert/strict';
import { test } from './testHarness';
import { AppleMusicProvider } from '../src/adapters/content/providers/applemusic/appleMusicProvider';

type Answer = { status: number; body?: unknown };

/**
 * Answer Apple's API from a function of the url, and record every url asked for.
 * A configured developer token keeps the provider from scraping the web player for one.
 */
function stubApple(answer: (url: URL) => Answer): { calls: URL[]; restore: () => void } {
  const calls: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input));
    calls.push(url);
    const { status, body } = answer(url);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const provider = (): AppleMusicProvider =>
  new AppleMusicProvider({ providerId: 'applemusic', storefront: 'us', developerToken: 'dev', userToken: 'user' });

const storefrontOf = (url: URL): string | undefined => url.pathname.match(/\/catalog\/([^/]+)\//)?.[1];

test('a storefront lookup that failed is asked again, not settled on the fallback', async () => {
  let accountUp = false;
  const stub = stubApple((url) => {
    if (url.pathname.endsWith('/me/account')) {
      return accountUp ? { status: 200, body: { meta: { subscription: { storefront: 'NL' } } } } : { status: 404 };
    }
    return { status: 200, body: { results: {} } };
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const apple = provider();
    await apple.search('angels', { track: 5 }, 10);
    accountUp = true;
    await apple.search('angels', { track: 5 }, 10);
    // A minute on, the account answers and its storefront is the one asked from then on.
    now += 61_000;
    await apple.search('angels', { track: 5 }, 10);
    await apple.search('angels', { track: 5 }, 10);
    const searched = stub.calls.filter((url) => url.pathname.endsWith('/search')).map(storefrontOf);
    assert.deepEqual(searched, ['us', 'us', 'nl', 'nl']);
    assert.equal(stub.calls.filter((url) => url.pathname.endsWith('/me/account')).length, 2);
  } finally {
    Date.now = realNow;
    stub.restore();
  }
});
