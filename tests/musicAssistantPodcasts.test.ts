import assert from 'node:assert/strict';
import { test } from './testHarness';
import { MusicAssistantBridgeProvider } from '../src/adapters/content/providers/musicassistant/musicAssistantBridgeProvider';

const FEED = 'https://feeds.example.com/show.rss?p=??>';
const EPISODE = 'https://anchor.fm/s/abc/podcast/play/123/episode.mp3';
const PROVIDER = 'itunes_podcasts--x1';

const show = {
  item_id: FEED,
  provider: PROVIDER,
  uri: `${PROVIDER}://podcast/${FEED}`,
  name: 'The Show',
  publisher: 'Someone',
};

const episode = {
  item_id: EPISODE,
  provider: PROVIDER,
  uri: `${PROVIDER}://podcast_episode/${EPISODE}`,
  name: 'Episode 1',
  duration: 1800,
  podcast: { name: 'The Show', metadata: { images: [{ path: 'http://img.example/show.jpg' }] } },
};

/** The bridge with a Music Assistant that answers from memory; records what it was asked. */
function bridgeWith(calls: Array<{ method: string; args: unknown[] }>): MusicAssistantBridgeProvider {
  const provider = new MusicAssistantBridgeProvider({ providerId: 'spotify@bridge-musicassistant-ma1' });
  const real = (provider as any).api;
  real.release();
  (provider as any).api = {
    getLibraryPodcasts: async (...args: unknown[]) => {
      calls.push({ method: 'getLibraryPodcasts', args });
      return { items: [show], total: 1 };
    },
    getPodcastEpisodes: async (...args: unknown[]) => {
      calls.push({ method: 'getPodcastEpisodes', args });
      return [episode, { ...episode, name: 'Episode 2' }, { ...episode, name: 'Episode 3' }];
    },
    release: () => {},
  };
  return provider;
}

const decode = (audiopath: string) =>
  Buffer.from(audiopath.slice(audiopath.lastIndexOf(':b64_') + 5), 'base64').toString('utf-8');

test('Music Assistant lists its podcasts as shows', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const folder = await bridgeWith(calls).getFolder('podcasts', 0, 50);
  assert.equal(folder?.totalitems, 1);
  const item = folder!.items[0]!;
  assert.equal(item.kind, 'show');
  assert.equal(item.name, 'The Show');
  assert.equal(decode(item.audiopath!), show.uri);
});

// The show's id is a feed URL, so its base64 easily holds a `/`; the folder id must still
// reach Music Assistant whole, with the provider the show came from.
test("a Music Assistant podcast opens on its episodes, whole and paged", async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const bridge = bridgeWith(calls);
  const shows = await bridge.getFolder('podcasts', 0, 50);
  const showId = shows!.items[0]!.id;
  assert.ok(showId.includes('/'), 'the fixture should exercise a base64 id with a slash');

  const folder = await bridge.getFolder(showId, 1, 1);
  assert.deepEqual(calls.at(-1), { method: 'getPodcastEpisodes', args: [FEED, PROVIDER] });
  assert.equal(folder?.totalitems, 3);
  assert.deepEqual(folder!.items.map((item) => item.name), ['Episode 2']);
  const item = folder!.items[0]!;
  assert.equal(item.kind, 'episode');
  assert.equal(item.album, 'The Show');
  assert.equal(item.coverurl, 'http://img.example/show.jpg');
});

// An episode's id is its RSS link. Built from that id, the uri lost its provider and Music
// Assistant answered "Unable to resolve episode to play"; its own uri resolves.
test('a Music Assistant episode plays by its own uri, provider included', async () => {
  const bridge = bridgeWith([]);
  const shows = await bridge.getFolder('podcasts', 0, 50);
  const folder = await bridge.getFolder(shows!.items[0]!.id, 0, 50);
  assert.equal(decode(folder!.items[0]!.audiopath!), episode.uri);
});
