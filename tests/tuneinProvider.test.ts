import assert from 'node:assert/strict';
import { test } from './testHarness';
import { parseTuneInStationId } from '../src/domain/zones/audiopath';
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

  assert.equal(await provider.resolveStream('s1'), null);
  answer = () => [{ url: 'https://stream.example/1' }];
  assert.equal(await provider.resolveStream('s1'), 'https://stream.example/1', 'asked again at once');
  assert.equal(asked, 2);

  provider.tuneCache.get('s1').fetchedAt = 0;
  answer = () => { throw new Error('timeout'); };
  assert.equal(await provider.resolveStream('s1'), 'https://stream.example/1');
  assert.equal(await provider.resolveStream('s1'), 'https://stream.example/1');
  assert.equal(asked, 4, 'the failures were not cached');
});

test('the stations remembered from searches stay within their limit, the newest kept', () => {
  const provider = providerWith({});
  const batch = (from: number) =>
    Array.from({ length: 50 }, (_, i) => ({ id: `s${from + i}`, name: 'x', stream: `https://stream.example/${from + i}` }));
  for (let from = 0; from < 500; from += 50) provider.cacheStations(batch(from));
  assert.equal(provider.searchCache.size, 200);
  assert.ok(provider.searchCache.has('https://stream.example/499'));
  assert.ok(!provider.searchCache.has('https://stream.example/299'));
});

test('the radio menu lists the presets in the order of the account', async () => {
  const preset = (n: number) => ({ type: 'audio', guide_id: `s${n}`, text: `Station ${n}`, preset_number: String(n) });
  const provider = providerWith(
    {
      browsePresets: async () => ({ title: 'x', outlines: [preset(3), preset(1), preset(2)] }),
      tune: async (id: string) => [{ url: `https://stream.example/${id}` }],
    },
    { username: 'x' },
  );
  const folder = await provider.getFolder('local', 'start', 0, 50);
  assert.deepEqual(folder.items.map((item: { id: string }) => item.id), ['s1', 's2', 's3']);
});

test('a tunein station is listed and searched by its id, without asking for its stream', async () => {
  const outline = {
    type: 'audio',
    guide_id: 's345732',
    text: 'Apple Music 1',
    image: 'http://cdn-profiles.tunein.com/s345732/images/logoq.png',
    URL: 'http://opml.radiotime.com/Tune.ashx?id=s345732',
  };
  const provider = providerWith(
    {
      browsePresets: async () => ({ title: 'x', outlines: [outline] }),
      search: async () => [outline],
      tune: async () => assert.fail('the stream url runs out, so it is only asked for at a start'),
      describe: async () => assert.fail('the station is known already'),
    },
    { username: 'x' },
  );
  const folder = await provider.getFolder('local', 'start', 0, 50);
  assert.equal(folder.items[0].audiopath, 'tunein:station:s345732');
  const found = await provider.search('apple');
  assert.equal(found.station[0].audiopath, 'tunein:station:s345732');
  assert.equal((await provider.resolveStationById('s345732'))?.name, 'Apple Music 1');
});

test('a favourite of a station that was not listed gets its name and logo from tunein', async () => {
  let asked = 0;
  const provider = providerWith({
    describe: async () => {
      asked += 1;
      return [{ guide_id: 's6707', name: 'NPO 3FM', logo: 'https://cdn-profiles.tunein.com/s6707/images/logoq.png' }];
    },
  });
  const station = await provider.resolveStationById('s6707');
  assert.equal(station?.name, 'NPO 3FM');
  assert.match(station?.coverurl ?? '', /s6707/);
  await provider.resolveStationById('s6707');
  assert.equal(asked, 1);
});

test('a stream url of the account itself among its presets is kept as it is', async () => {
  const provider = providerWith(
    { browsePresets: async () => ({ title: 'x', outlines: [{ type: 'audio', guide_id: 'u1', text: 'Mine', URL: 'https://my.example/live' }] }) },
    { username: 'x' },
  );
  const folder = await provider.getFolder('local', 'start', 0, 50);
  assert.equal(folder.items[0].audiopath, 'https://my.example/live');
});

test('only a path with a tunein id names a station to ask for', () => {
  assert.equal(parseTuneInStationId('tunein:station:s6707'), 's6707');
  assert.equal(parseTuneInStationId('tunein:station:s6707/noshuffle'), 's6707');
  assert.equal(parseTuneInStationId('tunein:station:b64_aHR0cDovL3g='), null);
  assert.equal(parseTuneInStationId('https://stream.example/1'), null);
});
