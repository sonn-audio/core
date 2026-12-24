import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from './testHarness';
import { AmazonMusicProvider, mergePlaylists } from '../src/adapters/content/providers/amazonmusic/amazonMusicProvider';
import { readCommunityPlaylist, readCommunityPlaylists } from '../src/adapters/content/providers/amazonmusic/amazonMusicWebPlayer';

const ID = '050eab79a9344d27948d9cb33b75dba5sune';
const gallery = (items: unknown[]) => ({
  methods: [{ template: { interface: 'X.GalleryTemplate', widgets: items.length ? [{ items }] : [] } }],
});
const dialog = { methods: [{ template: { interface: 'X.DialogTemplate', header: 'Service error' } }] };
const hit = {
  // The name sits in the observer; `text` itself is empty.
  primaryText: { text: '', observer: { storageKey: ID, defaultValue: { text: 'A light dinner jazz' } } },
  primaryLink: { deeplink: `/user-playlists/${ID}` },
  secondaryText: 'Mark',
  image: 'https://img/p.jpg',
};
const detail = {
  methods: [
    {
      template: {
        interface: 'X.DetailTemplate',
        headerText: { text: 'A light dinner jazz' },
        headerImage: 'https://img/h.jpg',
        widgets: [
          {
            items: [
              {
                primaryText: 'When Lights Are Low',
                primaryLink: { deeplink: '/albums/B00580QVIM?trackAsin=B00580QW3Q' },
                secondaryText1: 'Chet Baker',
                secondaryText2: 'In New York',
                secondaryText3: '06:53',
                image: 'https://img/t.jpg',
              },
              { primaryText: 'not a track' },
            ],
          },
        ],
      },
    },
  ],
};

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const provider = () =>
  new AmazonMusicProvider({
    providerId: 'amazonmusic@a',
    serviceNativePrefix: 'amazonmusic:a',
    credentials: {
      country: 'DE',
      deviceSerial: 's',
      adpToken: 'secret-adp',
      devicePrivateKey: privateKey.export({ format: 'pem', type: 'pkcs1' }).toString(),
      websiteCookies: { 'at-acbde': 'secret-cookie' },
      customerId: 'secret-customer',
      tier: 'unlimited',
    },
  });

async function withFetch<T>(answer: (url: string, calls: string[]) => unknown, run: (calls: Array<{ url: string; init: any }>) => Promise<T>) {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init: any }> = [];
  globalThis.fetch = (async (input: unknown, init: any) => {
    const url = String(input);
    calls.push({ url, init });
    const body = answer(url, calls.map((call) => call.url));
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const session = { siteRegion: 'EU', csrf: { token: 't', ts: 1, rnd: 2 } };
const catalog = (count: number) => ({
  results: [{ label: 'catalog_playlist', hits: Array.from({ length: count }, (_, i) => ({ document: { asin: `B00000000${i}`, title: `C${i}` } })) }],
});

test('a page of community playlists is read, an empty one is no error and a dialog is', () => {
  assert.deepEqual(readCommunityPlaylists(gallery([hit])), [
    { playlistId: ID, title: 'A light dinner jazz', curatedBy: 'Mark', image: 'https://img/p.jpg' },
  ]);
  assert.deepEqual(readCommunityPlaylists(gallery([])), []);
  assert.throws(() => readCommunityPlaylists(dialog), /Service error/);
  assert.equal(readCommunityPlaylist(detail).tracks.length, 1);
});

test('community playlists keep a place next to a full catalogue, and give up what they do not use', () => {
  const c = ['c1', 'c2', 'c3', 'c4'];
  assert.deepEqual(mergePlaylists(c, ['u1', 'u2', 'u3'], 4), ['c1', 'c2', 'u1', 'u2']);
  assert.deepEqual(mergePlaylists(c, ['u1'], 4), ['c1', 'c2', 'c3', 'u1']);
  assert.deepEqual(mergePlaylists(['c1'], ['u1', 'u2', 'u3'], 3), ['c1', 'u1', 'u2']);
  assert.deepEqual(mergePlaylists(c, ['u1'], 1), ['c1']);
});

test('a playlist search adds community playlists and sends nothing of the account for them (#534)', async () => {
  await withFetch(
    (url) => (url.includes('config.json') ? session : url.includes('a2z.com') ? gallery([hit]) : catalog(10)),
    async (calls) => {
      const { result } = await provider().search('jazz', { playlist: 6 }, 20);
      assert.equal(result.playlists!.length, 6);
      const last = result.playlists![5]!;
      assert.equal(last.audiopath, `amazonmusic:a:playlist:${ID}`);
      assert.equal(last.owner, 'Mark');
      const web = calls.filter((call) => /a2z\.com|config\.json/.test(call.url));
      assert.deepEqual(web.map((call) => new URL(call.url).host), ['music.amazon.de', 'eu.mesk.skill.music.a2z.com']);
      assert.ok(!JSON.stringify(web).includes('secret-'));
    },
  );
});

test('a failing web player leaves the catalogue results, and a track search does not ask it', async () => {
  await withFetch(
    (url) => (url.includes('config.json') ? new Error('down') : catalog(3)),
    async (calls) => {
      assert.equal((await provider().search('jazz', { playlist: 5 }, 20)).result.playlists!.length, 3);
      calls.length = 0;
      await provider().search('jazz', { track: 5 }, 20);
      assert.equal(calls.length, 1);
    },
  );
});

test('a session Amazon no longer takes is replaced once', async () => {
  let ended = false;
  await withFetch(
    (url, urls) => {
      if (url.includes('config.json')) return session;
      if (!url.includes('a2z.com')) return catalog(0);
      if (ended && urls.filter((u) => u.includes('config.json')).length < 2) return dialog;
      return gallery([hit]);
    },
    async () => {
      const amazon = provider();
      await amazon.search('jazz', { playlist: 5 }, 20);
      ended = true;
      assert.equal((await amazon.search('blues', { playlist: 5 }, 20)).result.playlists!.length, 1);
    },
  );
});

test('a community playlist the account API has no tracks for opens through the web player', async () => {
  await withFetch(
    (url) => (url.includes('config.json') ? session : url.includes('a2z.com') ? detail : { playlists: [] }),
    async () => {
      const folder = await provider().getFolder(`amazonmusic:a:playlist:${ID}`, 0, 50);
      assert.equal(folder!.name, 'A light dinner jazz');
      const track = folder!.items[0]!;
      assert.equal(track.audiopath, 'amazonmusic:a:track:B00580QW3Q');
      assert.equal(track.artist, 'Chet Baker');
      assert.equal(track.album, 'In New York');
      assert.equal(track.duration, 413);
    },
  );
});
