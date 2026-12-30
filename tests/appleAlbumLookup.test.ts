import assert from 'node:assert/strict';
import { createAppleAlbumLookup } from '@/shared/appleAlbumLookup';
import { resizeCoverUrl } from '@/shared/coverArt';
import { test } from './testHarness';

const song = (collectionId: number, trackNumber: number) => ({ wrapperType: 'track', collectionId, trackNumber, trackName: `Song ${trackNumber}`, artistName: 'Band', collectionName: 'Album', trackCount: 2 });

/** What each country answers, or null where asking fails. */
async function withStores<T>(stores: Record<string, unknown[] | null>, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const results = stores[new URL(url).searchParams.get('country')!];
    return results ? new Response(JSON.stringify({ results })) : new Response('', { status: 403 });
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

test('album lookup: an album without its songs in the first country is taken from the next', async () => {
  const songs = await withStores({ US: [{ wrapperType: 'collection', collectionId: 7 }], DE: [song(7, 1), song(7, 2)] }, () => createAppleAlbumLookup(['US', 'DE']).songsOf('7/1'));
  assert.deepEqual(songs.map(({ number }) => number), [1, 2]);
});

test('album lookup: a song is found on the albums of every country, on each once', async () => {
  const songs = await withStores({ US: [song(1, 1), song(2, 1)], DE: [song(2, 1), song(7, 1)] }, () => createAppleAlbumLookup(['US', 'DE']).albumsWith('Song', 'Band'));
  assert.deepEqual(songs.map(({ album }) => album).sort(), ['1/1', '2/1', '7/1']);
});

test('album lookup: one country that does not answer does not stop the other', async () => {
  const songs = await withStores({ US: null, DE: [song(7, 1)] }, () => createAppleAlbumLookup(['US', 'DE']).albumsWith('Song', 'Band'));
  assert.deepEqual(songs.map(({ album }) => album), ['7/1']);
  await assert.rejects(withStores({ US: null, DE: null }, () => createAppleAlbumLookup(['US', 'DE']).albumsWith('Song', 'Band')));
});

test('a cover of apple is had in any size, however it was cut to the one it came in', () => {
  const at = (file: string): string => `https://is1-ssl.mzstatic.com/image/thumb/Music/a.rgb.jpg/${file}`;
  assert.equal(resizeCoverUrl(at('400x400cc.jpg'), 1200), at('1200x1200bb.jpg'));
  assert.equal(resizeCoverUrl(at('100x100bb.png'), 640), at('640x640bb.png'));
});
