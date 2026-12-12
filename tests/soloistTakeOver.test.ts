import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  SoloistPlaybackService,
  type SpotifyPlaybackLookup,
} from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';
import type { ConfigPort } from '../src/ports/ConfigPort';

// With taking over switched off, a room started from the Miniserver leaves an account that is
// playing on somebody's phone where it is, and says so, rather than cutting it off.

type Playback = Awaited<ReturnType<SpotifyPlaybackLookup>>;

function harness(options: { takeOver?: boolean; playback?: () => Promise<Playback> }) {
  const soloist: Record<string, unknown> = { apiKey: 'spak_test' };
  if (options.takeOver !== undefined) soloist.takeOver = options.takeOver;
  const config = {
    content: { spotify: { soloist } },
    zones: [
      { id: 5, name: 'Kitchen' },
      { id: 6, name: 'Office' },
    ],
  };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort) as any;
  service.readiness = async () => ({ ready: true });
  service.releaseAccount = async () => undefined;
  service.controller = { transport: () => undefined };
  service.deviceIdIn = async () => null;
  service.audio = {
    ensure: async () => true,
    forgetSpec: () => undefined,
    discardPending: () => undefined,
    childEnv: async () => ({}),
    waitForSpec: () => new Promise((resolve) => setTimeout(resolve, 5)),
  };
  service.openAudio = () => ({ stream: {}, source: { kind: 'pipe' } });
  let asked = 0;
  service.setPlaybackLookup(async () => {
    asked += 1;
    return options.playback ? options.playback() : null;
  });
  const started: string[] = [];
  const ends: Array<(end: { reason: string }) => void> = [];
  const original = SoloistTrackRun.start;
  (SoloistTrackRun as any).start = async (params: any) => {
    started.push(params.uri);
    ends.push(params.onEnd);
    return {
      ok: true,
      run: {
        uri: params.uri,
        accountId: params.accountId,
        gone: new Promise(() => undefined),
        stop: () => Promise.resolve(),
        alive: true,
      },
    };
  };
  const restore = () => ((SoloistTrackRun as any).start = original);
  const play = (uri: string, zoneId = 5) => service.getPlaybackSource(zoneId, uri, 0, 'anna');
  return { service, play, started, ends, restore, asked: () => asked };
}

const onPhone: Playback = { isPlaying: true, deviceId: 'phone-id', deviceName: "Anna's iPhone" };

test('taking over is the default: the room starts without asking where the account plays', async () => {
  const h = harness({ playback: async () => onPhone });
  try {
    assert.ok(await h.play('spotify:track:one'));
    assert.equal(h.asked(), 0);
  } finally {
    h.restore();
  }
});

test('with taking over off, a room does not start an account playing on a phone, and names it', async () => {
  const h = harness({ takeOver: false, playback: async () => onPhone });
  try {
    await assert.rejects(h.play('spotify:track:one'), (error: any) => {
      assert.equal(error.name, 'SpotifyPlayingElsewhereError');
      assert.equal(error.device, "Anna's iPhone");
      return true;
    });
    assert.deepEqual(h.started, [], 'no run was started, so nothing was taken from the phone');
  } finally {
    h.restore();
  }
});

test('with taking over off, an account that is paused elsewhere, or playing nowhere, starts', async () => {
  for (const playback of [{ ...onPhone, isPlaying: false }, null]) {
    const h = harness({ takeOver: false, playback: async () => playback });
    try {
      assert.ok(await h.play('spotify:track:one'));
    } finally {
      h.restore();
    }
  }
});

test('with taking over off, an account playing in one of the rooms starts in another', async () => {
  const byName = harness({
    takeOver: false,
    playback: async () => ({ isPlaying: true, deviceId: 'whatever', deviceName: 'office' }),
  });
  try {
    assert.ok(await byName.play('spotify:track:one'), 'known by the room name');
  } finally {
    byName.restore();
  }
  const byId = harness({ takeOver: false, playback: async () => ({ ...onPhone, deviceId: 'room-6' }) });
  byId.service.deviceIdIn = async (dir: string) => (dir.includes('zone-6') ? 'room-6' : null);
  try {
    assert.ok(await byId.play('spotify:track:one'), "known by the id in the room's store");
  } finally {
    byId.restore();
  }
});

test('with taking over off, a slow answer from Spotify starts the room', async () => {
  const h = harness({ takeOver: false, playback: () => new Promise(() => undefined) });
  try {
    const startedAt = Date.now();
    assert.ok(await h.play('spotify:track:one'));
    assert.ok(Date.now() - startedAt < 3000);
  } finally {
    h.restore();
  }
});

test("with taking over off, the room's own queue goes on without asking", async () => {
  let playback: Playback = null;
  const h = harness({ takeOver: false, playback: async () => playback });
  try {
    assert.ok(await h.play('spotify:track:one'));
    assert.equal(h.asked(), 1);
    // Spotify reports the account on a phone from here on; the room's own listening is not that.
    playback = onPhone;
    assert.ok(await h.play('spotify:track:two'), 'a skip, with the run still holding the account');
    h.ends.at(-1)!({ reason: 'ended' });
    assert.ok(await h.play('spotify:track:three'), 'the next track, just after the run let go');
    assert.ok(await h.play('spotify:track:four', 6), 'the account moving to another room');
    assert.equal(h.asked(), 1);
  } finally {
    h.restore();
  }
});

test('with taking over off, a room whose track was taken in the app asks again', async () => {
  let playback: Playback = null;
  const h = harness({ takeOver: false, playback: async () => playback });
  try {
    assert.ok(await h.play('spotify:track:one'));
    playback = onPhone;
    h.ends.at(-1)!({ reason: 'taken' });
    await assert.rejects(h.play('spotify:track:one'), { name: 'SpotifyPlayingElsewhereError' });
    await assert.rejects(h.play('spotify:track:one'), { name: 'SpotifyPlayingElsewhereError' });
    assert.equal(h.asked(), 2, 'the refusal answers for a moment without asking again');
  } finally {
    h.restore();
  }
});
