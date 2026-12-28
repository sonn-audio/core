import assert from 'node:assert/strict';
import { test } from './testHarness';
import { MediaContentProvider } from '../src/adapters/mediaserver/mediaContentProvider';
import type { MediaServerCatalogue } from '../src/adapters/mediaserver/catalogue';
import type { ContentManager } from '../src/adapters/content/contentManager';

type ServiceDefs = ConstructorParameters<typeof MediaContentProvider>[1];

const hit = (name: string, audiopath: string) => ({ id: audiopath, name, type: 2, kind: 'track', audiopath });

test('dlna search: a service that counts its hits does not cost the results', async () => {
  const contentManager = {
    globalSearch: async (source: string) => ({
      result: source.startsWith('spotify')
        ? { tracks: [hit('Angel', 'spotify@anna:track:1')], _totals: { tracks: 1 } }
        : { tracks: [hit('Teardrop', 'applemusic:track:2')] },
    }),
  } as unknown as ContentManager;
  const services = ['spotify', 'applemusic'].map((key) => ({
    key,
    title: key,
    rootFolderId: 'root',
    searchSource: key,
  }));
  const provider = new MediaContentProvider(
    contentManager,
    (() => services) as unknown as ServiceDefs,
    () => 'http://sonn',
    {} as MediaServerCatalogue,
    () => undefined,
    () => 'Sonn',
  );
  const found = await provider.search('0', 'dc:title contains "massive attack"', 0, 20);
  assert.deepEqual(found.objects.map((object) => object.title), ['Angel', 'Teardrop']);
});
