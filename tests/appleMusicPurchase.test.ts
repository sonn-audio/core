import assert from 'node:assert/strict';
import { test } from './testHarness';
import { AppleMusicStreamService } from '../src/adapters/content/providers/applemusic/appleMusicStreamService';

// A song bought in the iTunes Store sits in the library without a catalogId: what it has is a
// purchasedId, which is the song's id in the catalog. Apple still plays it that way for as long
// as it still sells the song.

const PURCHASE = {
  id: 'i.AWPNG58CL3m51X',
  type: 'library-songs',
  attributes: {
    name: 'Bought Song',
    artistName: 'Some Artist',
    albumName: 'Bought Album',
    durationInMillis: 252000,
    playParams: { id: 'i.AWPNG58CL3m51X', kind: 'song', isLibrary: true, purchasedId: '1234567890' },
  },
};

test('a purchase with no catalog id is played under the id of the purchase', async () => {
  const asked: Array<{ url: string; body?: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    asked.push({ url, body });
    if (url.includes('/me/library/songs/')) {
      return new Response(JSON.stringify({ data: [PURCHASE] }), { status: 200 });
    }
    if (url.includes('webPlayback') && body?.salableAdamId === '1234567890') {
      return new Response(
        JSON.stringify({ songList: [{ songId: '1234567890', hlsUrl: 'https://aod.itunes.apple.com/song.m3u8' }] }),
        { status: 200 },
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  try {
    const service = new AppleMusicStreamService(() => {}, { getConfig: () => ({}) } as any);
    const resolved = await (service as any).resolvePlayableCatalog({}, { id: 'applemusic' }, PURCHASE.id, undefined);
    assert.equal(resolved?.catalogId, '1234567890');
    assert.equal(resolved?.via, 'purchase');
    // Found before the catalog search, which matches by name and could find another release.
    assert.equal(asked.some(({ url }) => url.includes('/search')), false);
  } finally {
    globalThis.fetch = original;
  }
});
