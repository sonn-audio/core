import assert from 'node:assert/strict';
import { test } from './testHarness';
import { findEditionCover } from '../src/shared/editionCover';

test('sleeve of an edition: only of that edition, of that album, by that artist', async () => {
  const real = globalThis.fetch;
  const state = { apple: true };
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes('itunes')) {
      if (!state.apple) return new Response('', { status: 503 });
      return new Response(JSON.stringify({ results: [
        { collectionName: 'Nux Vomica', artistName: 'The Veils', artworkUrl100: 'https://a.mzstatic.com/x/100x100bb.jpg' },
        { collectionName: 'War (Deluxe Remaster)', artistName: 'U2', artworkUrl100: 'https://a.mzstatic.com/war/100x100bb.jpg' },
      ] }));
    }
    return new Response(JSON.stringify({ auto: { results: [
      { name: 'Nux Vomica LP [The Nick Launay Mixes]', band_name: 'Somebody Else', art_id: 1 },
      { name: 'Nux Vomica LP [The Nick Launay Mixes]', band_name: 'The Veils', art_id: 558218418 },
    ] } }));
  }) as typeof fetch;
  try {
    assert.equal(await findEditionCover('Nux Vomica', 'The Veils', 'the nick launay mixes'), 'https://f4.bcbits.com/img/a0558218418_16.jpg');
    assert.equal(await findEditionCover('War', 'U2', 'Deluxe Edition'), 'https://a.mzstatic.com/war/640x640bb.jpg');
    assert.equal(await findEditionCover('Nux Vomica', 'The Veils', 'Mono'), null, 'the plain album is not the edition');
    assert.equal(await findEditionCover('Nux Vomica', 'The Veils', 'Limited vinyl edition'), null, 'that is no name');
    state.apple = false;
    assert.match((await findEditionCover('Nux Vomica', 'The Veils', 'Nick Launay'))!, /bcbits/);
    await assert.rejects(findEditionCover('Nux Vomica', 'The Veils', 'Mono'), /503/, 'nothing is known of it then');
  } finally {
    globalThis.fetch = real;
  }
});
