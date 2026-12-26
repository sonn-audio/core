import assert from 'node:assert/strict';
import { test } from './testHarness';
import { AutoplayController } from '../src/application/zones/playback/autoplayController';
import { handleEndOfTrack } from '../src/application/zones/playback/queueTransitions';
import { moreLikeThis } from '../src/application/zones/queue/moreLikeThis';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import { ZoneRepository } from '../src/application/zones/ZoneRepository';
import type { QueueItem, QueueState, ZoneContext } from '../src/application/zones/internal/zoneTypes';
import type { BrowsableService } from '../src/ports/ContentTypes';

// A queue ended with its last track and the room went quiet. A room that is set to play on gets the
// tracks that go with that last one added behind it, found from what every service has: the artist,
// the artists the service puts beside that one, and what each is known for.

let serial = 0;
const song = (artist: string, title: string, audiopath = `applemusic:track:${artist}-${title}`): QueueItem => ({
  album: '',
  artist,
  audiopath,
  audiotype: 5,
  coverurl: '',
  duration: 200,
  qindex: 0,
  station: '',
  title,
  unique_id: `u${(serial += 1)}`,
  user: 'applemusic',
});

const songsOf = (artist: string, count: number): QueueItem[] =>
  Array.from({ length: count }, (_, n) => song(artist, `${artist} ${n + 1}`));

/** A content layer with one service, that names `beside` as the artists next to any artist. */
function content(
  options: { beside?: string[]; artistId?: string | null; related?: boolean; found?: string[] } = {},
) {
  const asked: string[] = [];
  const searched: string[] = [];
  const service = {
    key: 'applemusic',
    provider: 'applemusic',
    searchSource: 'applemusic',
    ...(options.related === false
      ? {}
      : {
          relatedArtists: async (artistId: string) => {
            asked.push(artistId);
            return (options.beside ?? []).map((name) => ({ id: `applemusic:artist:${name}`, name }));
          },
        }),
  } as unknown as BrowsableService;
  return {
    asked,
    searched,
    port: {
      globalSearch: async (source: string, query: string) => {
        searched.push(`${source} ${query}`);
        return {
          result: { artists: (options.found ?? []).map((name) => ({ id: `applemusic:artist:${name}`, name })) },
          user: 'applemusic',
          providerId: 'applemusic',
        };
      },
      resolveMetadata: async () =>
        options.artistId === null
          ? { title: 't', artist: 'a', album: '' }
          : { title: 't', artist: 'a', album: '', place: { artistId: options.artistId ?? 'applemusic:artist:Seed' } },
      listBrowsableServices: () => [service],
      providerForAudiopath: () => 'applemusic',
    },
  };
}

const artistTracks = async (artistId: string): Promise<QueueItem[]> => songsOf(artistId.split(':').pop()!, 8);

test('more like this is the artists beside the artist, in turns, and never what the queue holds', async () => {
  const { port, asked } = content({ beside: ['Ane', 'Bo', 'Cy'] });
  const seed = song('Seed', 'Seed 1');
  const queue = [song('Seed', 'Seed 2'), seed];

  const more = await moreLikeThis({ content: port, artistTracks, random: () => 0.42 }, seed, queue, 10);

  assert.deepEqual(asked, ['applemusic:artist:Seed']);
  assert.equal(more.length, 10);
  const byArtist = new Map<string, number>();
  more.forEach((item) => byArtist.set(item.artist, (byArtist.get(item.artist) ?? 0) + 1));
  // Two at most from each neighbour; the artist fills what is left.
  assert.deepEqual([byArtist.get('Ane'), byArtist.get('Bo'), byArtist.get('Cy')], [2, 2, 2]);
  assert.equal(byArtist.get('Seed'), 4);
  // What the queue holds is not offered again, and nothing is offered twice.
  assert.equal(more.some((item) => item.title === 'Seed 1' || item.title === 'Seed 2'), false);
  assert.equal(new Set(more.map((item) => item.audiopath)).size, 10);
  // In turns: the first four are four different acts.
  assert.equal(new Set(more.slice(0, 4).map((item) => item.artist)).size, 4);
});

test('the same recording under another id or as a remaster is the same song', async () => {
  const { port } = content({ beside: [] });
  const seed = song('Seed', 'Majesty');
  const own = [
    song('Seed', 'Majesty', 'applemusic:track:other-id'),
    song('Seed', 'Majesty (Live)'),
    song('Seed', 'Majesty - 2010 Remaster'),
    song('Seed', 'Hands Up - I Love You'),
  ];
  const more = await moreLikeThis({ content: port, artistTracks: async () => own }, seed, [seed], 10);
  assert.deepEqual(more.map((item) => item.title), ['Hands Up - I Love You']);
});

test('a service that names no neighbours gives the artist alone, and nobody of that name gives nothing', async () => {
  const seed = song('Seed', 'Seed 1');
  const alone = await moreLikeThis({ content: content({ related: false }).port, artistTracks }, seed, [seed], 5);
  assert.equal(alone.length, 5);
  assert.equal(alone.every((item) => item.artist === 'Seed'), true);

  const nameless = await moreLikeThis({ content: content({ artistId: null }).port, artistTracks }, seed, [seed], 5);
  assert.deepEqual(nameless, []);
});

test('an artist the track does not say the place of is found by name, and only by that name', async () => {
  const seed = song('The Múm, Somebody Else', 'A song');
  const named = content({ artistId: null, found: ['Mumford & Sons', 'Múm'], related: false });
  const more = await moreLikeThis({ content: named.port, artistTracks }, seed, [seed], 3);
  assert.deepEqual(named.searched, ['applemusic:artist#3 The Múm']);
  assert.equal(more.length, 3);
  assert.equal(more.every((item) => item.artist === 'Múm'), true);

  const stranger = content({ artistId: null, found: ['Mumford & Sons'] });
  assert.deepEqual(await moreLikeThis({ content: stranger.port, artistTracks }, seed, [seed], 3), []);
});

test('an artist whose list cannot be read is left out; the others still play', async () => {
  const { port } = content({ beside: ['Ane', 'Bo'] });
  const seed = song('Seed', 'Seed 1');
  const more = await moreLikeThis(
    {
      content: port,
      artistTracks: async (artistId) => {
        if (artistId.endsWith('Ane')) throw new Error('503');
        return artistTracks(artistId);
      },
    },
    seed,
    [seed],
    6,
  );
  assert.equal(more.length, 6);
  assert.equal(more.some((item) => item.artist === 'Ane'), false);
});

function room(options: { autoplay?: boolean; items?: QueueItem[]; index?: number; repeat?: number; radio?: boolean } = {}) {
  const zones = new ZoneRepository();
  const items = options.items ?? [song('Seed', 'Seed 1'), song('Seed', 'Seed 2')];
  const queue: QueueState = {
    items,
    shuffle: false,
    repeat: options.repeat ?? 0,
    currentIndex: options.index ?? items.length - 1,
    authority: 'local',
  };
  const ctx = {
    id: 1,
    name: 'Room',
    config: { playback: options.autoplay === false ? null : { autoplay: true } },
    queue,
    queueController: new PlaybackQueueNavigator(queue),
    inputMode: 'queue',
    state: {},
    metadata: {},
  } as unknown as ZoneContext;
  zones.set(1, ctx);
  const built: string[] = [];
  const notified: number[] = [];
  let release: () => void = () => undefined;
  const gate = { held: null as Promise<void> | null };
  const controller = new AutoplayController({
    zoneRepo: zones,
    contentPort: content({ beside: ['Ane', 'Bo'] }).port as never,
    audioHelpers: { isRadioAudiopath: () => options.radio === true } as never,
    log: { debug: () => undefined, info: () => undefined } as never,
    isLocalQueueAuthority: (authority) => authority === 'local',
    buildQueueForUri: async (uri) => {
      built.push(uri);
      await gate.held;
      // An artist's folder can list albums beside its songs; those are not for a queue.
      return [...(await artistTracks(uri)), song('x', 'An album', 'applemusic:album:1')];
    },
    notifyQueueUpdated: (_zoneId, size) => notified.push(size),
  });
  return {
    ctx,
    queue,
    controller,
    built,
    notified,
    hold: () => {
      gate.held = new Promise((resolve) => {
        release = resolve;
      });
    },
    release: () => release(),
    settle: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

test('a little way into its last track the queue gets ten more, once', async () => {
  const r = room();
  r.controller.onPosition(1, 5);
  await r.settle();
  assert.equal(r.queue.items.length, 2, 'a track skipped past asks nothing');

  r.controller.onPosition(1, 15);
  r.controller.onPosition(1, 16);
  await r.settle();
  assert.equal(r.queue.items.length, 12);
  assert.equal(r.queue.currentIndex, 1, 'what plays stays what plays');
  assert.deepEqual(r.notified, [12]);
  assert.equal(r.queue.items.some((item) => item.audiopath.includes(':album:')), false);
  // Each artist was asked once, for the one search.
  assert.equal(new Set(r.built).size, r.built.length);

  // No longer on its last track, so nothing more until it is.
  r.controller.onPosition(1, 60);
  await r.settle();
  assert.equal(r.queue.items.length, 12);
});

test('not for a room that is not set to, a queue with more to come, a repeat or a station', async () => {
  for (const options of [{ autoplay: false }, { index: 0 }, { repeat: 1 }, { radio: true }]) {
    const r = room(options);
    r.controller.onPosition(1, 30);
    await r.settle();
    assert.equal(r.queue.items.length, 2, JSON.stringify(options));
    assert.equal(await r.controller.atEnd(r.ctx), false, JSON.stringify(options));
  }
});

test('a room that went on to something else while the services answered keeps what it has', async () => {
  const r = room();
  r.hold();
  r.controller.onPosition(1, 20);
  await r.settle();
  // Somebody picks another record meanwhile.
  const picked = [song('Other', 'Other 1'), song('Other', 'Other 2')];
  r.ctx.queueController.setItems(picked, 0);
  r.release();
  await r.settle();
  await r.settle();
  assert.deepEqual(r.queue.items.map((item) => item.title), ['Other 1', 'Other 2']);
  assert.deepEqual(r.notified, []);
});

test('the end of the last track waits for the search and plays what it found', async () => {
  const r = room();
  r.hold();
  r.controller.onPosition(1, 20);
  const started: string[] = [];
  const stops: string[] = [];
  const ended = handleEndOfTrack({
    coordinator: {
      getZone: () => r.ctx,
      isLocalQueueAuthority: () => true,
      startQueuePlayback: async (_ctx, audiopath) => {
        started.push(audiopath);
        return { state: 'playing' } as never;
      },
      applyPatch: () => undefined,
      dispatchOutputs: (_ctx, _outputs, action) => stops.push(action),
      recentsRecord: async () => undefined,
      audioHelpers: {
        isRadioAudiopath: () => false,
        getStateAudiotype: () => 5,
        resolveSourceName: () => 'Apple Music',
        getStateFileType: () => 3,
      } as never,
      continueQueue: (ctx) => r.controller.atEnd(ctx),
    },
    ctx: Object.assign(r.ctx, {
      outputs: [],
      player: { getSession: () => null, stop: () => null },
      state: { duration: 200 },
    }),
  });
  await r.settle();
  assert.deepEqual(started, [], 'nothing starts before the search is back');
  r.release();
  await ended;
  assert.equal(r.queue.items.length, 12);
  assert.equal(r.queue.currentIndex, 2);
  assert.deepEqual(started, [r.queue.items[2]!.audiopath]);
  assert.deepEqual(stops, []);
});

test('a search that finds nothing lets the queue end as it did', async () => {
  const r = room({ items: [song('Seed', 'Seed 1')] });
  // The only artist there is has nothing but the track that just played.
  const zones = new ZoneRepository();
  zones.set(1, r.ctx);
  const controller = new AutoplayController({
    zoneRepo: zones,
    contentPort: content({ related: false }).port as never,
    audioHelpers: { isRadioAudiopath: () => false } as never,
    log: { debug: () => undefined, info: () => undefined } as never,
    isLocalQueueAuthority: () => true,
    buildQueueForUri: async () => [song('Seed', 'Seed 1')],
    notifyQueueUpdated: () => undefined,
  });
  assert.equal(await controller.atEnd(r.ctx), false);
  assert.equal(r.queue.items.length, 1);
});
