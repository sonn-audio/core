import assert from 'node:assert/strict';
import { test } from './testHarness';
import { TuneInProvider } from '../src/adapters/content/providers/tunein/tuneinProvider';

function providerWith(api: Record<string, unknown>, options: { username?: string } = {}) {
  const provider = new TuneInProvider({ list: async () => [] } as any, options) as any;
  provider.api = api;
  return provider;
}

test('a tunein request that fails is tried again, and keeps the url found before', async () => {
  let answer: () => unknown[] = () => { throw new Error('timeout'); };
  let asked = 0;
  const provider = providerWith({ tune: async () => { asked += 1; return answer(); } });

  assert.equal(await provider.resolveStreamUrlCached('s1'), null);
  answer = () => [{ url: 'https://stream.example/1' }];
  assert.equal(await provider.resolveStreamUrlCached('s1'), 'https://stream.example/1', 'asked again at once');
  assert.equal(asked, 2);

  provider.tuneCache.get('s1').fetchedAt = 0;
  answer = () => { throw new Error('timeout'); };
  assert.equal(await provider.resolveStreamUrlCached('s1'), 'https://stream.example/1');
  assert.equal(await provider.resolveStreamUrlCached('s1'), 'https://stream.example/1');
  assert.equal(asked, 4, 'the failures were not cached');
});
