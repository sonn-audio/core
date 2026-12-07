import assert from 'node:assert/strict';
import { test } from './testHarness';
import { RadioParadiseBlockService } from '../src/application/zones/radioparadise/radioParadiseBlockService';

// A speaker that played a 5 s promo let go of it before the zone's clock had run out and reported
// a source of its own, which blanked the zone's audiopath. The ticker took that for the zone having
// left Radio Paradise and dropped the session, so the block after the promo was never started (#479).

function zone(stateAudiopath: string, queueAudiopath: string | undefined) {
  return {
    id: 2,
    state: { audiopath: stateAudiopath, mode: 'stop' },
    queueController: { current: () => (queueAudiopath ? { audiopath: queueAudiopath } : undefined) },
    player: { getState: () => ({ time: 0 }) },
  };
}

function serviceFor(ctx: ReturnType<typeof zone>) {
  const service = new RadioParadiseBlockService({
    getZone: () => ctx as any,
    updateRadioMetadata: () => {},
  }) as any;
  service.sessions.set(2, { stationId: '0', current: { url: 'u', lengthSec: 5, tracks: [] }, mode: 'block' });
  return service;
}

test('the radio paradise ticker keeps the session while the queue is still on radio paradise (#479)', () => {
  const service = serviceFor(zone('', 'radioparadise:0'));
  service.tick(2);
  assert.equal(service.canSkip(2), true, 'the next block can still be started');
});

test('the radio paradise ticker drops the session once the queue has moved on', () => {
  const service = serviceFor(zone('', 'library:local:track:1'));
  service.tick(2);
  assert.equal(service.canSkip(2), false);
});

test('a station picked over another one leaves one ticker running, not two (#478)', async () => {
  const ctx = zone('radioparadise:0', 'radioparadise:0');
  const service = serviceFor(ctx);
  const cleared: unknown[] = [];
  const realClear = globalThis.clearInterval;
  globalThis.clearInterval = ((id: unknown) => {
    cleared.push(id);
    realClear(id as NodeJS.Timeout);
  }) as typeof clearInterval;
  try {
    service.ensureTicker(2);
    const first = service.sessions.get(2).timer;
    service.fetchBlock = async () => null;
    service.resolveStream = () => ({ streamUrl: 'https://stream.example/rp', nowPlayingUrl: 'https://np.example' });
    service.fetchNowPlayingTrack = async () => null;
    await service.resolveStart(2, '1');
    assert.ok(cleared.includes(first), 'the old ticker is stopped');
    service.stop(2);
  } finally {
    globalThis.clearInterval = realClear;
  }
});

test('a next block that cannot be played is passed over for the one after it (#479)', async () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  service.sessions.get(2).current = { url: 'u', lengthSec: 5, tracks: [], endEvent: 'e1' };
  const blocks: Record<string, unknown> = {
    e1: { url: 'https://apps.radioparadise.com/dj/talk.flac', lengthSec: 30, tracks: [], endEvent: 'e2' },
    e2: { url: 'https://audio.radioparadise.com/blocks/2.flac', lengthSec: 300, tracks: [], endEvent: 'e3' },
  };
  service.fetchBlock = async (_station: string, event: string) => blocks[event] ?? null;
  service.probeUrl = async () => false;
  service.prefetchNext = async () => undefined;
  service.ensureTicker = () => undefined;
  const next = await service.resolveNextBlock(2);
  assert.equal(next?.url, 'https://audio.radioparadise.com/blocks/2.flac');
});

// `cue` is in milliseconds like every other time in a block. Below 10000 it was read as seconds, so
// a station picked in the first ten seconds of a block started on that block's last song.
test('a cue in the first ten seconds of a block is milliseconds too', async () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        url: 'https://audio.example/blocks/1.flac',
        length: '600.000',
        cue: 4200,
        song: {
          '0': { elapsed: 0, duration: 300000, artist: 'A', title: 'First' },
          '1': { elapsed: 300000, duration: 300000, artist: 'B', title: 'Last' },
        },
      }),
    )) as typeof fetch;
  try {
    const block = await service.fetchBlock('0');
    assert.equal(block.cueSec, 4.2);
    assert.equal(service.trackAtTime(block, block.cueSec).title, 'First');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// One block file holds several songs; the ticker says which one the player has reached. It left
// the album out, so the album of the block's first song stayed for every song after it.
test('a song reached inside a block brings its album', () => {
  const ctx = zone('radioparadise:0', 'radioparadise:0');
  ctx.state.mode = 'play';
  ctx.player.getState = () => ({ time: 310 });
  const updates: Array<{ title: string; album?: string }> = [];
  const service = new RadioParadiseBlockService({
    getZone: () => ctx as any,
    updateRadioMetadata: (_zoneId, metadata) => updates.push(metadata),
  }) as any;
  service.sessions.set(2, {
    stationId: '0',
    mode: 'block',
    current: {
      url: 'u',
      lengthSec: 600,
      tracks: [
        { startSec: 0, durationSec: 300, artist: 'A', title: 'First', album: 'One' },
        { startSec: 300, durationSec: 300, artist: 'B', title: 'Second', album: 'Two' },
      ],
    },
  });
  service.tick(2);
  assert.deepEqual(updates.map((u) => [u.title, u.album]), [['Second', 'Two']]);
});

// The live stream, played when no block can be. The station's API runs ahead of and behind what
// is heard, and around a song change it answered the next song, the current one and the next again:
// title and cover flipped back and forth. The title the stream itself carries says what plays.

function liveService(nowPlaying: () => { artist: string; title: string; album: string; coverurl?: string } | null) {
  const ctx = zone('radioparadise:0', 'radioparadise:0');
  ctx.state.mode = 'play';
  const updates: Array<Record<string, unknown>> = [];
  const service = new RadioParadiseBlockService({
    getZone: () => ctx as any,
    updateRadioMetadata: (_zoneId, metadata) => updates.push(metadata),
  }) as any;
  service.sessions.set(2, { stationId: '0', current: { url: 'u', lengthSec: 0, tracks: [] }, mode: 'nowPlaying' });
  service.fetchNowPlayingTrack = async () => {
    const track = nowPlaying();
    return track ? { startSec: 0, durationSec: 0, ...track } : null;
  };
  return { service, updates };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the live stream shows the title the stream carries, with the cover the API has for it', async () => {
  const { service, updates } = liveService(() => ({ artist: 'Beck', title: 'Loser', album: 'Mellow Gold', coverurl: 'c1' }));
  assert.equal(service.inbandTitle(2, { artist: 'Beck', title: 'Loser' }), true);
  await settle();
  assert.deepEqual(updates, [{ title: 'Loser', artist: 'Beck', album: 'Mellow Gold', coverurl: 'c1', controllable: false }]);
});

test('an API answer about another song than the stream plays is left alone', async () => {
  let api = { artist: 'Air', title: 'La Femme d\'Argent', album: 'Moon Safari', coverurl: 'next' };
  const { service, updates } = liveService(() => api);
  service.inbandTitle(2, { artist: 'Beck', title: 'Loser' });
  await settle();
  assert.deepEqual(updates.map((u) => [u.title, u.coverurl]), [['Loser', undefined]], 'the title as the stream gave it');
  await service.tickNowPlaying(2, service.sessions.get(2));
  assert.equal(updates.length, 1, 'the song the API is ahead with is not shown');
  api = { artist: 'Beck', title: 'Loser', album: 'Mellow Gold', coverurl: 'c1' };
  service.sessions.get(2).lastNowPlayingAt = 0;
  await service.tickNowPlaying(2, service.sessions.get(2));
  assert.deepEqual(updates.map((u) => [u.title, u.coverurl]), [['Loser', undefined], ['Loser', 'c1']]);
});

test('a stream title is not Radio Paradise\'s to handle while a block plays', () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  assert.equal(service.inbandTitle(2, { artist: 'Beck', title: 'Loser' }), false);
  assert.equal(service.inbandTitle(9, { artist: 'Beck', title: 'Loser' }), false);
});

// The zone shows a Radio Paradise song as a track, with a position bar. A position on it was taken
// and then ignored, and the bar went back to where it was (#488).

function songSession(service: any, gaplessUrl?: string) {
  service.sessions.set(2, {
    stationId: '0',
    mode: 'block',
    trackMode: Boolean(gaplessUrl),
    currentTrackIndex: 1,
    current: {
      url: 'https://audio.example/blocks/1.flac',
      lengthSec: 600,
      tracks: [
        { startSec: 0, durationSec: 300, artist: 'A', title: 'First', album: 'One', gaplessUrl },
        { startSec: 300, durationSec: 240, artist: 'B', title: 'Second', album: 'Two', gaplessUrl },
      ],
    },
  });
}

test('a position in a radio paradise song starts that song there (#488)', () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  songSession(service, 'https://audio.example/g/2.flac');
  const seek = service.resolveSeek(2, 120);
  assert.equal(seek.url, 'https://audio.example/g/2.flac');
  assert.equal(seek.startAtSec, 120);
  assert.equal(seek.track.title, 'Second');
  assert.equal(service.resolveSeek(2, 900).startAtSec, 239, 'not past the end of the song');
  assert.equal(service.sessions.get(2).currentTrackIndex, 1, 'the song stays the one that plays');
});

test('there is no position to move to in a whole block or in the live stream', () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  songSession(service);
  assert.equal(service.resolveSeek(2, 120), null);
  service.sessions.get(2).mode = 'nowPlaying';
  assert.equal(service.resolveSeek(2, 120), null);
});

// The song after the one that plays, for joining it onto the stream ahead of time. Looking is not
// moving: the session goes over only when the room has reached the song.

test('the next song is named without moving to it, and moved to on commit', async () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  songSession(service, 'https://audio.example/g/song.flac');
  const session = service.sessions.get(2);
  session.currentTrackIndex = 0;
  const next = await service.peekNextSong(2);
  assert.equal(next.song.track.title, 'Second');
  assert.equal(session.currentTrackIndex, 0);
  assert.equal(next.commit(), true);
  assert.equal(session.currentTrackIndex, 1);
});

test('the next song past the end of a block is the first of the block after it', async () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  songSession(service, 'https://audio.example/g/song.flac');
  const session = service.sessions.get(2);
  const first = session.current;
  first.endEvent = 'e1';
  const second = {
    url: 'https://audio.example/blocks/2.flac',
    lengthSec: 200,
    cueSec: 0,
    endEvent: 'e2',
    tracks: [{ startSec: 0, durationSec: 200, artist: 'C', title: 'Third', album: 'Three', gaplessUrl: 'https://audio.example/g/3.flac' }],
  };
  service.fetchBlock = async (_station: string, event: string) => (event === 'e1' ? second : null);
  service.prefetchNext = async () => undefined;
  const next = await service.peekNextSong(2);
  assert.equal(next.song.url, 'https://audio.example/g/3.flac');
  assert.equal(session.current, first);
  assert.equal(next.commit(), true);
  assert.equal(session.current, second);
  assert.equal(session.previous, first);
  assert.equal(session.currentTrackIndex, 0);
});

test('a next song looked up before a skip is not moved to after it', async () => {
  const service = serviceFor(zone('radioparadise:0', 'radioparadise:0'));
  songSession(service, 'https://audio.example/g/song.flac');
  const session = service.sessions.get(2);
  session.currentTrackIndex = 0;
  const next = await service.peekNextSong(2);
  session.currentTrackIndex = 1;
  assert.equal(next.commit(), false);
  assert.equal(session.currentTrackIndex, 1);
});
