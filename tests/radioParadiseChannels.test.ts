import assert from 'node:assert/strict';
import { test } from './testHarness';
import { RadioParadiseBlockService } from '../src/application/zones/radioparadise/radioParadiseBlockService';
import { RADIO_PARADISE_STATIONS } from '../src/domain/radioparadise/stations';

// Radio Paradise numbers its channels its own way: Beyond is 5 and Serenity 42. Asked for 4 it
// answers with the Main Mix, so Beyond played the Main Mix and Serenity played Beyond.

async function requested(run: (service: any) => Promise<unknown>): Promise<URL> {
  const service = new RadioParadiseBlockService({ getZone: () => undefined, updateRadioMetadata: () => {} }) as any;
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return new Response('{}');
  }) as typeof fetch;
  try {
    await run(service);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(urls.length, 1);
  return new URL(urls[0]!);
}

const CHANNELS: Record<string, string | null> = { '0': null, '1': '1', '2': '2', '3': '3', '4': '5', '5': '42' };

test('every radio paradise station asks for the blocks and the titles of its own channel', async () => {
  assert.deepEqual(RADIO_PARADISE_STATIONS.map((station) => station.id), Object.keys(CHANNELS));
  for (const [id, channel] of Object.entries(CHANNELS)) {
    const block = await requested((service) => service.fetchBlock(id));
    assert.equal(block.searchParams.get('chan'), channel, `blocks of station ${id}`);
    const playing = await requested((service) => service.fetchNowPlayingTrack(id));
    assert.equal(playing.searchParams.get('chan'), channel, `titles of station ${id}`);
  }
});
