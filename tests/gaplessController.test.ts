import assert from 'node:assert/strict';
import { test } from './testHarness';
import { GaplessController } from '../src/application/zones/playback/gaplessController';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import { ZoneRepository } from '../src/application/zones/ZoneRepository';
import type { SongStation } from '../src/application/zones/playback/gaplessController';
import type { QueueItem, QueueState, ZoneContext } from '../src/application/zones/internal/zoneTypes';
import { zoneSessionKey } from '../src/ports/types/SessionKey';

// The end of a track stopped its session and started another, with every output told to play a
// new stream. Here the next track is lined up in the engine ahead of time and, when the zone
// clock says the current one is over, only the queue and what the clients show move on.

const item = (n: number): QueueItem => ({
  album: 'Album',
  artist: 'Artist',
  audiopath: `library:track:${n}`,
  audiotype: 2,
  coverurl: '',
  duration: 200,
  qindex: n - 1,
  station: '',
  title: `Track ${n}`,
  unique_id: `u${n}`,
  user: '',
});

type FakeSession = {
  state: string;
  playbackSource: { kind: string; path?: string; url?: string };
  metadata: { isRadio: boolean; duration?: number; audiopath?: string };
  duration?: number;
};

function harness(
  options: {
    crossfadeSec?: number;
    gapless?: boolean;
    outputType?: string;
    songStation?: SongStation;
    /** What the zone's state store does to the session on a patch. */
    onPatch?: (patch: Record<string, unknown>, session: FakeSession) => void;
  } = {},
) {
  const calls: string[] = [];
  const zones = new ZoneRepository();
  const queue: QueueState = { items: [item(1), item(2), item(3)], shuffle: false, repeat: 0, currentIndex: 0, authority: 'local' };
  const navigator = new PlaybackQueueNavigator(queue);
  const session: FakeSession = { state: 'playing', playbackSource: { kind: 'file', path: '/m/1.flac' }, metadata: { isRadio: false } };
  const engine = { id: 100 as number | null };
  /** Resolves the engine's report of the join; left pending until the test settles it. */
  let settleJoin: (joined: boolean) => void = () => undefined;
  const patches: Array<Record<string, unknown>> = [];
  const ctx = {
    id: 1,
    name: 'Room',
    queue,
    queueController: navigator,
    outputs: [{ type: options.outputType ?? 'dlna' }],
    inputMode: 'queue',
    state: { title: 'Track 1' },
    metadata: {},
    player: { updateStateForCrossfade: () => calls.push('clock') },
  } as unknown as ZoneContext;
  zones.set(1, ctx);
  const controller = new GaplessController({
    zoneRepo: zones,
    audioManager: {
      keyOfRoom: zoneSessionKey,
      getSession: () => session,
      armGapless: (_zone: number, source: { path?: string; url?: string }) => {
        calls.push(`arm:${source.path ?? source.url}`);
        return new Promise((resolve) => {
          settleJoin = (joined) =>
            resolve(joined ? { frames: 8_820_000, sampleRate: 44100, source, engineSession: engine.id } : null);
        });
      },
      adoptGaplessNext: (
        _zone: number,
        source: { path?: string; url?: string },
        meta: FakeSession['metadata'],
        engineSession: number | null,
      ) => {
        if (engineSession !== engine.id) return null;
        calls.push(`adopt:${source.path ?? source.url}`);
        // As the audio manager does: the session takes the metadata it is handed as its own.
        session.metadata = meta;
        session.duration = meta.duration ?? 0;
        return { ...session, playbackSource: source };
      },
      disarmGapless: () => {
        calls.push('disarm');
        settleJoin(false);
      },
      isOnEngineSession: (_zone: number, id: number | null) => id === engine.id,
    } as never,
    audioHelpers: {
      isRadioAudiopath: () => false,
      isMusicAssistantAudiopath: () => false,
      isSpotifyAudiopath: () => false,
      providerForAudiopath: () => 'library',
      getStateAudiotype: () => 2,
      resolveSourceName: () => undefined,
      getStateFileType: () => 0,
    } as never,
    contentPort: {
      resolvePlaybackSource: async ({ audiopath }: { audiopath: string }) => ({
        playbackSource: { kind: 'file', path: `/m/${audiopath.split(':').pop()}.flac` },
      }),
    } as never,
    configPort: {
      getSystemConfig: () => ({ audioserver: { crossfadeSec: options.crossfadeSec ?? 0, gapless: options.gapless } }),
    } as never,
    recentsManager: { record: async () => undefined } as never,
    log: { debug: () => {}, info: () => {}, warn: () => {} } as never,
    applyPatch: (_zone, patch) => {
      patches.push(patch as Record<string, unknown>);
      options.onPatch?.(patch as Record<string, unknown>, session);
    },
    isLocalQueueAuthority: () => true,
    songStation: options.songStation,
  });
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  return { controller, ctx, calls, patches, navigator, queue, engine, session, join: (ok: boolean) => settleJoin(ok), tick };
}

test('gapless: the next track is lined up near the end and taken over without starting anything', async () => {
  const h = harness();
  h.controller.onPosition(1, 100, 200);
  await h.tick();
  assert.deepEqual(h.calls, [], 'not yet: the end is far off');

  h.controller.onPosition(1, 185, 200);
  h.controller.onPosition(1, 186, 200);
  await h.tick();
  assert.deepEqual(h.calls, ['arm:/m/2.flac'], 'lined up once');

  h.join(true);
  await h.tick();
  assert.equal(await h.controller.takeOver(h.ctx), true);
  assert.deepEqual(h.calls, ['arm:/m/2.flac', 'adopt:/m/2.flac', 'clock']);
  assert.equal(h.navigator.currentIndex(), 1);
  assert.equal(h.patches.at(-1)?.title, 'Track 2');
  assert.equal(h.patches.at(-1)?.time, 0);

  // And the one after it, the same way.
  h.controller.onPosition(1, 190, 200);
  await h.tick();
  h.join(true);
  await h.tick();
  assert.equal(await h.controller.takeOver(h.ctx), true);
  assert.equal(h.navigator.currentIndex(), 2);
});

test('gapless: the clock reaching the end first waits for the join to be reported', async () => {
  const h = harness();
  h.controller.onPosition(1, 195, 200);
  await h.tick();
  const taking = h.controller.takeOver(h.ctx);
  await h.tick();
  h.join(true);
  assert.equal(await taking, true);
  assert.equal(h.navigator.currentIndex(), 1);
});

test('gapless: a join that does not happen leaves the track to end the ordinary way', async () => {
  const h = harness();
  h.controller.onPosition(1, 195, 200);
  await h.tick();
  h.join(false);
  await h.tick();
  assert.equal(await h.controller.takeOver(h.ctx), false);
  assert.equal(h.navigator.currentIndex(), 0, 'the queue has not moved; the caller starts the next track');
});

test('gapless: a queue edited after the line-up is not overruled by it', async () => {
  const h = harness();
  h.controller.onPosition(1, 195, 200);
  await h.tick();
  h.join(true);
  await h.tick();
  // Track 2 is taken out of the queue: what follows track 1 is now track 3.
  h.navigator.setItems([item(1), item(3)], 0);
  assert.equal(await h.controller.takeOver(h.ctx), false);
  assert.ok(h.calls.includes('disarm'));
  assert.ok(!h.calls.some((call) => call.startsWith('adopt')));
});

test('gapless: a join made in a session that has since been replaced is not claimed', async () => {
  const h = harness();
  h.controller.onPosition(1, 195, 200);
  await h.tick();
  h.join(true);
  await h.tick();
  // A seek restarted the engine: another session, without the join.
  h.engine.id = 101;
  assert.equal(await h.controller.takeOver(h.ctx), false);
  // And the stale line-up does not stand in the way of a new one.
  h.controller.onPosition(1, 190, 200);
  await h.tick();
  assert.equal(h.calls.filter((call) => call.startsWith('arm')).length, 2);
});

test('gapless: off by setting, under crossfade, at the last track and on Squeezelite', async () => {
  for (const options of [{ gapless: false }, { crossfadeSec: 5 }, { outputType: 'squeezelite' }]) {
    const h = harness(options);
    h.controller.onPosition(1, 195, 200);
    await h.tick();
    assert.deepEqual(h.calls, [], JSON.stringify(options));
  }
  const last = harness();
  last.navigator.setCurrentIndex(2);
  last.controller.onPosition(1, 195, 200);
  await last.tick();
  assert.deepEqual(last.calls, [], 'nothing follows the last track');
});

// Radio Paradise is one queue item that plays song after song, each a file of its own. Every song
// was started as a new session: the speaker let go of the stream and fetched another, seven to
// thirteen seconds of nothing between two songs (#479).

function stationHarness(
  next: { url: string; title: string; durationSec?: number } | null,
  options: { onPatch?: (patch: Record<string, unknown>, session: FakeSession) => void } = {},
) {
  const shown: Array<Record<string, unknown>> = [];
  let committed = 0;
  const h = harness({
    onPatch: options.onPatch,
    songStation: {
      isStationAudiopath: (audiopath) => audiopath.startsWith('radioparadise:'),
      peekNextSong: async () =>
        next && {
          song: {
            url: next.url,
            stationLabel: 'Radio Paradise - Main Mix',
            track: { title: next.title, artist: 'Artist', album: 'Album', coverurl: 'cover', durationSec: next.durationSec ?? 240 },
          },
          commit: () => {
            committed += 1;
            return true;
          },
        },
      showSong: (_zone, song) => shown.push(song),
    },
  });
  h.queue.items.splice(0, h.queue.items.length, { ...item(1), audiopath: 'radioparadise:0' });
  return { ...h, shown, committed: () => committed };
}

test('gapless: the next song of a station is joined on, and the station moves over when the room gets there', async () => {
  const h = stationHarness({ url: 'https://audio.example/g/2.flac', title: 'Next song' });
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0]!.startsWith('arm:') && h.calls[0]!.includes(encodeURIComponent('https://audio.example/g/2.flac')), h.calls[0]);
  assert.equal(h.committed(), 0, 'lined up is not moved over: a skip may still come');

  h.join(true);
  await h.tick();
  assert.equal(await h.controller.takeOver(h.ctx), true);
  assert.equal(h.committed(), 1);
  assert.equal(h.navigator.currentIndex(), 0, 'the station is still the queue item that plays');
  assert.deepEqual(h.shown, [
    { title: 'Next song', artist: 'Artist', album: 'Album', coverurl: 'cover', duration: 240, controllable: true },
  ]);
  assert.equal(h.patches.at(-1)?.time, 0);
});

test('gapless: a station with no next song to join leaves the end of the song as it was', async () => {
  const h = stationHarness(null);
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  assert.deepEqual(h.calls, []);
  assert.equal(await h.controller.takeOver(h.ctx), false);
  assert.equal(h.committed(), 0);
});

// A station announcement of a few seconds is over in the engine before the room has reached it, and
// the song after it can only be lined up once the room has: joined on, the stream ended behind it
// and the room went quiet with the zone still saying it played.
test('gapless: a station announcement is neither joined on nor joined onto', async () => {
  const promoNext = stationHarness({ url: 'https://audio.example/g/promo.flac', title: 'Station ID', durationSec: 5 });
  promoNext.controller.onPosition(1, 185, 200);
  await promoNext.tick();
  assert.deepEqual(promoNext.calls, [], 'a short next song is left to start by itself');
  assert.equal(await promoNext.controller.takeOver(promoNext.ctx), false);

  const promoNow = stationHarness({ url: 'https://audio.example/g/2.flac', title: 'Next song' });
  promoNow.controller.onPosition(1, 1, 5);
  await promoNow.tick();
  assert.deepEqual(promoNow.calls, [], 'nothing is joined onto a short song');
});

// The zone's clock passes no length for a station: the length the zone shows is set by the station.
// With a length of nothing, no song of a station was ever lined up and every one ended as before.
test('gapless: a station song is lined up by the length its session has', async () => {
  const h = stationHarness({ url: 'https://audio.example/g/2.flac', title: 'Next song' });
  Object.assign(h.session, { duration: 200, metadata: { isRadio: false, audiopath: 'radioparadise:0' } });
  h.controller.onPosition(1, 100, 0);
  await h.tick();
  assert.deepEqual(h.calls, [], 'not yet: the end is far off');
  h.controller.onPosition(1, 185, 0);
  await h.tick();
  assert.equal(h.calls.length, 1, 'lined up near the end of the song');
});

// A joined song takes the session over with its own length, and the patch that sets the clock back
// to 0 has the zone's state store write the length the zone still shows, the previous song's, into
// the session's metadata. Read from there, every joined song was shown by the length of the song
// before it: 199 for a song of almost seven minutes (#496).
test('gapless: a joined station song is shown with its own length, not the one before it', async () => {
  const shownLengthSec = 199;
  const h = stationHarness(
    { url: 'https://audio.example/g/2.flac', title: 'Going Down', durationSec: 406.76 },
    {
      onPatch: (patch, session) => {
        if ('time' in patch) {
          session.metadata.duration = shownLengthSec;
          session.duration = shownLengthSec;
        }
      },
    },
  );
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  h.join(true);
  await h.tick();
  assert.equal(await h.controller.takeOver(h.ctx), true);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0]?.duration, 406.76);
});

/**
 * A zone playing Spotify from its own queue: the session reads the zone's sound card, a pipe, and
 * the next track follows on in that card rather than in the engine.
 */
function spotifyHarness(options: { items?: QueueItem[] } = {}) {
  const calls: string[] = [];
  const zones = new ZoneRepository();
  const spotifyItem = (n: number): QueueItem => ({ ...item(n), audiopath: `spotify:track:${n}`, user: 'anna' });
  const items = options.items ?? [spotifyItem(1), spotifyItem(2), spotifyItem(3)];
  const queue: QueueState = { items, shuffle: false, repeat: 0, currentIndex: 0, authority: 'local' };
  const navigator = new PlaybackQueueNavigator(queue);
  const pipe = { kind: 'pipe', path: 'soloist-1' };
  const session: FakeSession = { state: 'playing', playbackSource: pipe, metadata: { isRadio: false } };
  const engine = { id: 100 as number | null };
  let settleLineUp: (gapMs: number | null) => void = () => undefined;
  const adopted: Array<{ source: unknown; meta: Record<string, unknown>; at: number }> = [];
  const ctx = {
    id: 1,
    name: 'Room',
    queue,
    queueController: navigator,
    outputs: [{ type: 'airplay' }],
    inputMode: 'queue',
    state: { title: 'Track 1' },
    metadata: {},
    player: { updateStateForCrossfade: () => calls.push('clock') },
  } as unknown as ZoneContext;
  zones.set(1, ctx);
  const controller = new GaplessController({
    zoneRepo: zones,
    audioManager: {
      keyOfRoom: zoneSessionKey,
      getSession: () => session,
      armGapless: () => {
        calls.push('arm');
        return Promise.resolve(null);
      },
      pipeContinuation: () => ({ source: pipe, engineSession: engine.id }),
      adoptGaplessNext: (_zone: number, source: unknown, meta: Record<string, unknown>, engineSession: number | null) => {
        if (engineSession !== engine.id) return null;
        calls.push('adopt');
        adopted.push({ source, meta, at: Date.now() });
        return { ...session, playbackSource: source };
      },
      disarmGapless: () => calls.push('disarm'),
      isOnEngineSession: (_zone: number, id: number | null) => id === engine.id,
    } as never,
    audioHelpers: {
      isRadioAudiopath: () => false,
      isMusicAssistantAudiopath: () => false,
      isSpotifyAudiopath: (path: string) => path.startsWith('spotify:'),
      providerForAudiopath: () => null,
      getStateAudiotype: () => 5,
      resolveSourceName: () => undefined,
      getStateFileType: () => 0,
    } as never,
    contentPort: {} as never,
    configPort: { getSystemConfig: () => ({ audioserver: { crossfadeSec: 0 } }) } as never,
    recentsManager: { record: async () => undefined } as never,
    log: { debug: () => {}, info: () => {}, warn: () => {} } as never,
    applyPatch: () => undefined,
    isLocalQueueAuthority: () => true,
    lineUpSpotify: (_zone, audiopath, user) => {
      calls.push(`lineUp:${audiopath}:${user}`);
      return new Promise((resolve) => {
        settleLineUp = (gapMs) => resolve(gapMs === null ? null : { gapMs });
      });
    },
    dropSpotifyLineUp: () => calls.push('drop'),
  });
  const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  /**
   * Wait for a take-over. Its timers are unref'd, as nothing should keep a server up for them, so
   * with nothing else running the test process would simply exit under them.
   */
  const awaitTakeOver = async (over: Promise<boolean>): Promise<boolean> => {
    const alive = setInterval(() => undefined, 1000);
    try {
      return await over;
    } finally {
      clearInterval(alive);
    }
  };
  return {
    awaitTakeOver,
    controller,
    ctx,
    calls,
    adopted,
    navigator,
    engine,
    pipe,
    settle: (gapMs: number | null) => settleLineUp(gapMs),
    tick,
  };
}

test('gapless spotify: the next track plays on in the sound card, and the zone moves over without a start', async () => {
  const h = spotifyHarness();
  h.controller.onPosition(1, 100, 200);
  await h.tick();
  assert.deepEqual(h.calls, [], 'not yet: the end is far off');

  h.controller.onPosition(1, 185, 200);
  h.controller.onPosition(1, 186, 200);
  await h.tick();
  assert.deepEqual(h.calls, ['lineUp:spotify:track:2:anna'], 'lined up once, from the account of its row');

  h.settle(0);
  await h.tick();
  assert.equal(await h.awaitTakeOver(h.controller.takeOver(h.ctx)), true);
  assert.deepEqual(h.calls, ['lineUp:spotify:track:2:anna', 'adopt', 'clock'], 'nothing armed in the engine');
  assert.equal(h.adopted[0]!.source, h.pipe, 'the stream the session already reads');
  assert.equal(h.adopted[0]!.meta.queueIndex, 1, 'and it says where in the queue it is, as a started track does');
  assert.equal(h.navigator.currentIndex(), 1);
});

test('gapless spotify: a stream sent with a set length is not played on in (#523)', async () => {
  // A Sonos gets its MP3 with a Content-Length of the track's length, and the stream is closed
  // there. The next track played on in it; the speaker dropped the stream at the boundary and the
  // room went quiet for the rest of that track.
  const h = spotifyHarness();
  (h.ctx as unknown as { outputs: unknown[] }).outputs = [
    { type: 'sonos', getHttpPreferences: () => ({ httpProfile: 'forced_content_length', icyEnabled: false }) },
  ];
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  assert.deepEqual(h.calls, [], 'the next track starts as a stream of its own');

  // The same speaker on FLAC gets a chunked stream with no end of its own.
  const chunked = spotifyHarness();
  (chunked.ctx as unknown as { outputs: unknown[] }).outputs = [
    { type: 'sonos', getHttpPreferences: () => ({ httpProfile: 'chunked', icyEnabled: false }) },
  ];
  chunked.controller.onPosition(1, 185, 200);
  await chunked.tick();
  assert.deepEqual(chunked.calls, ['lineUp:spotify:track:2:anna']);
});

test('gapless spotify: the zone moves over as late as the stream went without audio', async () => {
  // The clock reaches the end as the room hears the last of the outgoing track; the next one went
  // into the stream 120 ms after the outgoing one ended, so the room hears it 120 ms later.
  const h = spotifyHarness();
  h.controller.onPosition(1, 185, 200);
  h.settle(120);
  await h.tick();
  const asked = Date.now();
  assert.equal(await h.awaitTakeOver(h.controller.takeOver(h.ctx)), true);
  const waited = h.adopted[0]!.at - asked;
  assert.ok(waited >= 110, `moved over after ${waited} ms`);
});

test('gapless spotify: the clock reaching the end first waits for a run that is still signing in', async () => {
  // Measured on a slow NAS: thirteen seconds. Much longer than a decoder ever needs.
  const h = spotifyHarness();
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  const over = h.controller.takeOver(h.ctx);
  await h.tick(40);
  h.settle(30);
  assert.equal(await h.awaitTakeOver(over), true);
  assert.deepEqual(h.calls.slice(-2), ['adopt', 'clock']);
});

test('gapless spotify: a line-up that does not happen leaves the track to end the ordinary way', async () => {
  const h = spotifyHarness();
  h.controller.onPosition(1, 185, 200);
  h.settle(null);
  await h.tick();
  assert.equal(await h.awaitTakeOver(h.controller.takeOver(h.ctx)), false);
  assert.equal(h.navigator.currentIndex(), 0, 'the ordinary end of track moves the queue');
});

test('gapless spotify: clearing drops the line-up instead of disarming the engine', async () => {
  const h = spotifyHarness();
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  h.controller.clear(1);
  assert.deepEqual(h.calls, ['lineUp:spotify:track:2:anna', 'drop']);
});

test('gapless spotify: only one spotify track after another, both from the queue', async () => {
  const library = item(2);
  const h = spotifyHarness({
    items: [{ ...item(1), audiopath: 'spotify:track:1' }, library, { ...item(3), audiopath: 'spotify:track:3' }],
  });
  h.controller.onPosition(1, 185, 200);
  await h.tick();
  assert.deepEqual(h.calls, [], 'a library track after a spotify one starts as a session of its own');
});
