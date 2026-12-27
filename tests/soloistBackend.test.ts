import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import type { ConfigPort } from '../src/ports/ConfigPort';

/**
 * Soloist is the only Spotify client, so there is nothing to switch between and no flag saying
 * which one to use: the API key is what decides. It is personal and Premium-only, so it is never
 * there by accident — and its absence is a normal state a fresh install sits in, which is why the
 * one thing pinned here is that such a setup says what is missing rather than failing later.
 */

type ConfigShape = {
  zones?: Array<{ id: number; name?: string }>;
  content?: { spotify?: { soloist?: { apiKey?: string } } };
};

function fakeConfigPort(config: ConfigShape): ConfigPort {
  return {
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => {
      mutate(config);
    },
  } as unknown as ConfigPort;
}

test('an installation with no key does not play spotify', () => {
  // And does not advertise a room in anybody's Spotify app either: a key is the one thing that
  // cannot be defaulted or shipped, so its absence is what an untouched install looks like.
  for (const soloist of [undefined, {}, { apiKey: '' }, { apiKey: '   ' }]) {
    const service = new SoloistPlaybackService(
      fakeConfigPort({ content: { spotify: { soloist } }, zones: [{ id: 1 }] }),
    );
    assert.equal(service.isEnabled(), false, JSON.stringify(soloist));
  }
});

test('a key is the whole of switching it on', () => {
  // There is no second flag to set. One client, so a switch beside the key could only ever be on.
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } } }),
  );
  assert.equal(service.isEnabled(), true);
});

test('readiness names the step that is missing rather than just refusing', async () => {
  // The key is personal and Premium-only, so it can never be defaulted or shipped, which makes
  // "no key" a normal state the screen has to be able to explain rather than a failure.
  const noKey = new SoloistPlaybackService(fakeConfigPort({ content: { spotify: { soloist: {} } } }));
  assert.deepEqual(await noKey.readiness('acc'), { ready: false, reason: 'no_api_key' });

  // With a key but no account named, there is no store to restore a session from.
  const noAccount = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } } }),
  );
  const readiness = await noAccount.readiness('');
  assert.equal(readiness.ready, false);
  // Which of the two it reports depends on whether a program is installed on the host running the
  // tests, and both are honest answers; what matters is that it is named rather than swallowed.
  assert.ok(
    readiness.ready === false && ['no_binary', 'not_executable', 'no_account'].includes(readiness.reason),
    JSON.stringify(readiness),
  );
});

/**
 * The level a room shows in the Spotify app.
 *
 * Its own thing, separate from the level it plays at: Soloist applies no volume — it passes one to
 * the sound server, and ours records it without touching the samples — so what these pin is a
 * label being kept true, never a taper being applied. A device that is never told stands at the
 * 100 it was started with, which is what #372 was: rooms reading full while they were at twelve.
 */

type FakeWs = {
  isLoggedIn: boolean;
  isActive: boolean;
  setVolume: (level: number) => boolean;
};

function withRunner(args: { loggedIn: boolean; owner: string; zoneVolume?: number | null; active?: boolean }): {
  service: SoloistPlaybackService;
  sent: number[];
  login: () => void;
  activate: () => void;
} {
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 1 }] }),
  );
  const sent: number[] = [];
  const ws: FakeWs = {
    isLoggedIn: args.loggedIn,
    isActive: args.active === true,
    setVolume: (level: number) => {
      sent.push(level);
      return true;
    },
  };
  const runner = { ws, owner: args.owner, volume: null, volumeLatch: null, heldVolume: null };
  (service as unknown as { runners: Map<number, unknown> }).runners.set(1, runner);
  (service as unknown as { controller: unknown }).controller = {
    currentZoneVolume: () => args.zoneVolume ?? null,
  };
  const internals = service as unknown as {
    onEvent: (zoneId: number, event: { type: string; logged_in?: boolean }) => void;
  };
  return {
    service,
    sent,
    login: () => internals.onEvent(1, { type: 'auth_state', logged_in: true }),
    activate: () => {
      ws.isActive = true;
      internals.onEvent(1, { type: 'playback_state' });
    },
  };
}

test('an idle room\'s level is held until it plays, not sent (#445)', () => {
  // Connect applied a level sent to an idle device to the account's session wherever it played:
  // a phone playing at 80 % dropped to a doorbell's 5 % in a room it had nothing to do with.
  const { service, sent, activate } = withRunner({ loggedIn: true, owner: 'idle' });
  assert.equal(service.setVolume(1, 12), true);
  assert.deepEqual(sent, [], 'nothing reaches Spotify while the device is idle');
  activate();
  assert.deepEqual(sent, [12], 'the room\'s level goes out once the device takes the account');
});

test('a daemon that has not signed in is not told anything', () => {
  // Before its login Soloist answers every command with "requires authentication" and the level
  // is simply lost, so there is nothing to be gained by saying it early.
  const { service, sent } = withRunner({ loggedIn: false, owner: 'idle' });
  assert.equal(service.setVolume(1, 12), false);
  assert.deepEqual(sent, []);
});

test('the level already agreed on is not said again', () => {
  // Every `set_volume` comes back as a `volume_changed`, so repeating one is how a loop starts.
  const { service, sent } = withRunner({ loggedIn: true, owner: 'connect', active: true });
  service.setVolume(1, 40);
  service.setVolume(1, 40);
  assert.deepEqual(sent, [40]);
});

test('signing in holds the room\'s level for when the device first plays', () => {
  // A daemon comes up at boot, long before anybody picks the room; its level waits for that.
  const { sent, login, activate } = withRunner({ loggedIn: true, owner: 'idle', zoneVolume: 34 });
  login();
  assert.deepEqual(sent, []);
  activate();
  assert.deepEqual(sent, [34]);
});

test('a zone this server does not have leaves the level alone', () => {
  // The reader answers `null` for it, and a room whose level is unknown is better left showing
  // whatever it has than pushed to a made-up number.
  const { sent, login } = withRunner({ loggedIn: true, owner: 'idle', zoneVolume: null });
  login();
  assert.deepEqual(sent, []);
});

/**
 * Quality is read out of a store when a process starts, so a setting that changes it has to reach
 * the processes that are already running or it does not mean anything until the next restart.
 */

function withRunners(owners: string[]): {
  service: SoloistPlaybackService;
  stopped: number[];
  left: number[];
} {
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } } }),
  );
  const stopped: number[] = [];
  const runners = (service as unknown as { runners: Map<number, unknown> }).runners;
  owners.forEach((owner, index) => {
    const zoneId = index + 1;
    runners.set(zoneId, {
      owner,
      track: null,
      stream: null,
      volume: null,
      volumeLatch: null,
      ws: { close: () => undefined },
      handle: { stop: () => stopped.push(zoneId), done: Promise.resolve(0) },
    });
  });
  return { service, stopped, left: [] };
}

test('a quality or key change gives up the rooms that are not playing', () => {
  // Dropping them is the whole mechanism: the syncZones that follows a settings save starts them
  // again, and starting is what writes the prefs.
  const { service, stopped } = withRunners(['idle', 'queue']);
  service.dropForSettingsChange();
  assert.deepEqual(stopped, [1, 2]);
  assert.equal((service as unknown as { runners: Map<number, unknown> }).runners.size, 0);
});

test('a room the app is playing through keeps its daemon', () => {
  // Taking somebody's music away to apply a preference they would hear on the next track is the
  // wrong way round; that room picks the change up when its session ends.
  const { service, stopped } = withRunners(['connect']);
  service.dropForSettingsChange();
  assert.deepEqual(stopped, []);
  assert.equal((service as unknown as { runners: Map<number, unknown> }).runners.size, 1);
});

/**
 * A room the Spotify app is asking for sound in, that has none.
 *
 * Adoption used to be gated on the track having changed, which is not the same question. The app
 * says `playing` for the track a room already believes is current every time somebody resumes it,
 * and the labels, queue and position keep arriving either way — so a room whose stream had gone
 * displayed perfect playback and stayed silent, with no event left that could open the pipe. #383.
 */

function withConnectRunner(state: { currentUri: string | null; stream: unknown; plays?: boolean }): {
  service: SoloistPlaybackService;
  runner: { owner: string; track: unknown; currentUri: string | null; stream: unknown; currentTrack: unknown };
  adopted: string[];
  calls: string[];
  fire: (event: Record<string, unknown>) => void;
} {
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 1 }] }),
  );
  const adopted: string[] = [];
  const calls: string[] = [];
  const runner = {
    owner: 'connect',
    paused: false,
    currentUri: state.currentUri,
    currentTrack: { id: 'x' },
    stream: state.stream,
    adopting: false,
    track: null as unknown,
    queue: { previous: [], upcoming: [] },
    volume: null,
    volumeLatch: null,
    ws: { isActive: true, isLoggedIn: true, requestQueue: () => undefined },
  };
  (service as unknown as { runners: Map<number, unknown> }).runners.set(1, runner);
  (service as unknown as { controller: unknown }).controller = {
    pausePlayback: () => calls.push('pause'),
    resumePlayback: () => calls.push('resume'),
    stopPlayback: () => calls.push('stop'),
    updateQueue: () => undefined,
    updateMetadata: () => undefined,
    updateTiming: () => undefined,
    ...(state.plays === undefined ? {} : { playsStream: () => state.plays }),
  };
  (service as unknown as { adoptConnectPlayback: unknown }).adoptConnectPlayback = (
    _zoneId: number,
    event: { item?: { uri?: string } },
  ): Promise<void> => {
    adopted.push(event.item?.uri ?? '');
    return Promise.resolve();
  };
  const internals = service as unknown as { onEvent: (id: number, event: unknown) => void };
  return { service, runner, adopted, calls, fire: (event) => internals.onEvent(1, event) };
}

test('playing with nothing carrying the audio is adopted, same track or not', () => {
  const { adopted, fire } = withConnectRunner({ currentUri: 'spotify:track:same', stream: null });
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(adopted, ['spotify:track:same']);
});

test('playing the track that is already sounding is left alone', () => {
  // The app reports `playing` continually while a room plays; acting on those would tear the
  // stream down and open it again under every one of them.
  const { adopted, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
  });
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(adopted, []);
});

test('a room that stopped reading the stream is taken over again on the next track (#486)', () => {
  // The speaker closed its connection and the zone ended its session on its own, so the stream
  // was still on the runner: the next track only moved the labels and the room stayed silent.
  let destroyed = false;
  const { adopted, runner, fire } = withConnectRunner({
    currentUri: 'spotify:track:old',
    stream: { destroy: () => { destroyed = true; } },
    plays: false,
  });
  fire({ type: 'track_changed', item: { uri: 'spotify:track:next' } });
  assert.deepEqual(adopted, ['spotify:track:next']);
  assert.equal(runner.stream, null);
  assert.equal(destroyed, true);
});

test('a room whose own queue let go is taken over when the app picks it (#457)', () => {
  // The queue's track ended when the app skipped it, and the room was still marked as playing its
  // own queue: the app picked it, the daemon became the active device and nothing took its stream.
  const { adopted, runner, fire } = withConnectRunner({
    currentUri: null,
    stream: { destroy: () => undefined },
  });
  runner.owner = 'queue';
  fire({ type: 'device_changed', is_active: true, item: { uri: 'spotify:track:picked' } });
  assert.deepEqual(adopted, ['spotify:track:picked']);
  assert.equal(runner.owner, 'idle');
  assert.equal(runner.stream, null);
});

test('a room playing a run of its own queue does not hear its daemon', () => {
  const { adopted, runner, fire } = withConnectRunner({ currentUri: null, stream: null });
  runner.owner = 'queue';
  runner.track = { uri: 'spotify:track:queue' };
  fire({ type: 'device_changed', is_active: true, item: { uri: 'spotify:track:picked' } });
  assert.deepEqual(adopted, []);
  assert.equal(runner.owner, 'queue');
});

test('a room whose own queue is paused is taken over when the app picks it (#457)', () => {
  // Loxone has only play and pause, so a paused queue that kept the room could never be handed to
  // the app from there.
  const { adopted, runner, fire } = withConnectRunner({ currentUri: null, stream: null });
  let stopped = false;
  runner.owner = 'queue';
  runner.track = {
    uri: 'spotify:track:queue',
    accountId: 'a',
    isPaused: true,
    stop: () => {
      stopped = true;
      return Promise.resolve();
    },
  };
  fire({ type: 'device_changed', is_active: true, item: { uri: 'spotify:track:picked' } });
  assert.equal(stopped, true);
  assert.equal(runner.track, null);
  assert.deepEqual(adopted, ['spotify:track:picked']);
  assert.equal(runner.owner, 'idle');
});

test('a room starting a track of its own queue does not hear its daemon', () => {
  const { service, adopted, runner, fire } = withConnectRunner({ currentUri: null, stream: null });
  runner.owner = 'queue';
  (service as unknown as { queueStarts: Map<number, number> }).queueStarts.set(1, 1);
  fire({ type: 'device_changed', is_active: true, item: { uri: 'spotify:track:picked' } });
  assert.deepEqual(adopted, []);
  assert.equal(runner.owner, 'queue');
});

test('a room whose own queue let go does not read the account\'s playback as its own', () => {
  const { adopted, runner, fire } = withConnectRunner({ currentUri: null, stream: null });
  runner.owner = 'queue';
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:elsewhere' } });
  assert.deepEqual(adopted, []);
  assert.equal(runner.owner, 'queue');
});

test('a room that stopped reading the stream is taken over again when the app plays (#486)', () => {
  const { adopted, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
    plays: false,
  });
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(adopted, ['spotify:track:same']);
});

test('a room still reading the stream keeps it', () => {
  const { adopted, runner, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
    plays: true,
  });
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(adopted, []);
  assert.notEqual(runner.stream, null);
});

test('the stream going takes what it was playing with it', () => {
  // The other half of #383: a room stopped here kept the app's last track on the runner, so the
  // app resuming that same track read as "already current" and never reached the adopt above.
  const { service, runner } = withConnectRunner({
    currentUri: 'spotify:track:old',
    stream: { destroy: () => undefined },
  });
  (service as unknown as { finishTrack: (id: number) => void }).finishTrack(1);
  assert.equal(runner.currentUri, null);
  assert.equal(runner.currentTrack, null);
  assert.equal(runner.stream, null);
});

/**
 * Moving one account from room to room (#388).
 *
 * The store is the account's, not the room's: one directory, one lock, one run. So a room paused
 * on an account holds that account's directory for as long as it stays paused, and the room that
 * asks for it next has to take it — and, because the lock outlives the kill, wait for it to
 * actually be let go of before spawning into it.
 */

type FakeRun = {
  accountId: string;
  uri: string;
  stopped: boolean;
  stop: () => Promise<void>;
};

function fakeRun(accountId: string, release: Promise<void> = Promise.resolve()): FakeRun {
  const run: FakeRun = {
    accountId,
    uri: `spotify:track:${accountId}`,
    stopped: false,
    stop: () => {
      run.stopped = true;
      return release;
    },
  };
  return run;
}

function withRuns(): {
  service: SoloistPlaybackService;
  orphans: Map<number, FakeRun>;
  draining: Map<string, Promise<void>>;
  stops: number[];
  release: (accountId: string, forZoneId: number) => Promise<void>;
} {
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } } }),
  );
  const stops: number[] = [];
  const internals = service as unknown as {
    orphanRuns: Map<number, FakeRun>;
    draining: Map<string, Promise<void>>;
    controller: unknown;
    releaseAccount: (accountId: string, forZoneId: number) => Promise<void>;
  };
  internals.controller = {
    transport: (zoneId: number, action: string) => {
      if (action === 'stop') {
        stops.push(zoneId);
      }
    },
  };
  return {
    service,
    orphans: internals.orphanRuns,
    draining: internals.draining,
    stops,
    release: (accountId, forZoneId) => internals.releaseAccount(accountId, forZoneId),
  };
}

test('an account paused in one room is let go of when another room asks for it', async () => {
  // The reported case. Zone 1 is paused on AccountB — its run is alive and holding the store — and
  // zone 2 asking for AccountB used to be refused the directory until something else happened to
  // end that run.
  const { orphans, stops, release } = withRuns();
  const held = fakeRun('AccountB');
  orphans.set(1, held);
  await release('AccountB', 2);
  assert.equal(held.stopped, true);
  assert.equal(orphans.has(1), false);
  // The room that lost it is showing a track nothing is sending it any more, and nobody else is
  // going to tell it: this is not a stop it asked for.
  assert.deepEqual(stops, [1]);
});

test('a room on another account keeps playing when an account moves', async () => {
  const { orphans, stops, release } = withRuns();
  const other = fakeRun('AccountA');
  orphans.set(1, other);
  await release('AccountB', 2);
  assert.equal(other.stopped, false);
  assert.deepEqual(stops, []);
});

test('the room asking for the account does not put its own run down twice', async () => {
  // Its own previous run has already been finished by the caller; reaching it here would stop the
  // room it is starting.
  const { orphans, stops, release } = withRuns();
  const mine = fakeRun('AccountB');
  orphans.set(2, mine);
  await release('AccountB', 2);
  assert.equal(mine.stopped, false);
  assert.deepEqual(stops, []);
});

test('starting waits for the store to be free, not for the room that freed it', async () => {
  // The bug underneath: the drain was kept per room, so a run put down in zone 1 was something
  // only zone 1 ever waited for — and zone 2 spawned into a directory still locked.
  const { orphans, draining, release } = withRuns();
  let letGo = () => undefined as void;
  const released = new Promise<void>((resolve) => {
    letGo = () => resolve();
  });
  orphans.set(1, fakeRun('AccountB', released));
  let done = false;
  const waiting = release('AccountB', 2).then(() => {
    done = true;
  });
  await Promise.resolve();
  assert.equal(done, false, 'started while the previous run still held the store');
  letGo();
  await waiting;
  assert.equal(done, true);
  assert.equal(draining.has('AccountB'), false);
});

test('a takeover announced four times opens one stream', async () => {
  // `playing` is the one adopt here that is not edge-triggered: it keeps arriving while the app
  // plays, and the adoption it starts waits for the player's format before it has a stream to
  // show for itself. Without a guard each event starts its own and `takeStream` tears down the
  // one before it, so a room could be taken over into a stream nothing was reading.
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 1 }] }),
  );
  const runner = {
    owner: 'connect',
    currentUri: 'spotify:track:same',
    currentTrack: { uri: 'spotify:track:same' },
    stream: null,
    adopting: false,
    track: null,
    queue: { previous: [], upcoming: [] },
    volume: null,
    volumeLatch: null,
    ws: { isActive: true, isLoggedIn: true, requestQueue: () => undefined },
  };
  (service as unknown as { runners: Map<number, unknown> }).runners.set(1, runner);

  let opened = 0;
  let started = 0;
  // The format only arrives once the test lets it, which is the window every extra event lands in.
  let releaseSpec = (): void => undefined;
  const spec = new Promise<void>((resolve) => {
    releaseSpec = resolve;
  });
  const internals = service as unknown as {
    audio: unknown;
    openAudio: unknown;
    controller: unknown;
    onEvent: (id: number, event: unknown) => void;
  };
  internals.audio = { waitForSpec: () => spec };
  internals.openAudio = (): { stream: unknown; source: unknown } => {
    opened += 1;
    return { stream: { destroy: () => undefined }, source: { kind: 'pipe' } };
  };
  internals.controller = {
    startPlayback: () => {
      started += 1;
    },
    updateQueue: () => undefined,
    updateMetadata: () => undefined,
    updateTiming: () => undefined,
  };

  for (let i = 0; i < 4; i += 1) {
    internals.onEvent(1, {
      type: 'playback_state',
      status: 'playing',
      item: { uri: 'spotify:track:same' },
    });
  }
  releaseSpec();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(opened, 1, 'one stream');
  assert.equal(started, 1, 'one start');
});

/** A takeover whose stream opens only when the test says so, as Soloist's does once it plays. */
function withLateStream(ws: Record<string, unknown> = {}): {
  runner: { owner: string; currentTrack: unknown; stream: unknown };
  waits: number[];
  started: Array<{ title?: string; audiopath?: string }>;
  published: Array<{ title?: string; artist?: string; duration?: number; audiopath?: string }>;
  timings: Array<[number, number]>;
  fire: (event: Record<string, unknown>) => void;
  openStream: () => Promise<void>;
} {
  const service = new SoloistPlaybackService(
    fakeConfigPort({ content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 1 }] }),
  );
  const runner = {
    owner: 'idle',
    paused: false,
    currentUri: null,
    currentTrack: null,
    stream: null,
    adopting: false,
    track: null,
    queue: { previous: [], upcoming: [] },
    volume: null,
    volumeLatch: null,
    ws: { isActive: true, isLoggedIn: true, requestQueue: () => undefined, ...ws },
  };
  (service as unknown as { runners: Map<number, unknown> }).runners.set(1, runner);
  const waits: number[] = [];
  const started: Array<{ title?: string; audiopath?: string }> = [];
  const published: Array<{ title?: string; artist?: string; duration?: number; audiopath?: string }> = [];
  const timings: Array<[number, number]> = [];
  let release = (): void => undefined;
  const spec = new Promise<void>((resolve) => {
    release = resolve;
  });
  const internals = service as unknown as {
    audio: unknown;
    openAudio: unknown;
    controller: unknown;
    onEvent: (id: number, event: unknown) => void;
  };
  internals.audio = {
    waitForSpec: (_id: number, timeoutMs: number) => {
      waits.push(timeoutMs);
      return spec;
    },
  };
  internals.openAudio = () => ({ stream: { destroy: () => undefined }, source: { kind: 'pipe' } });
  internals.controller = {
    startPlayback: (_id: number, _label: string, _source: unknown, metadata: { title?: string; audiopath?: string }) =>
      started.push(metadata),
    updateQueue: () => undefined,
    updateMetadata: (_id: number, metadata: { title?: string; audiopath?: string }) => published.push(metadata),
    updateTiming: (_id: number, elapsed: number, duration: number) => timings.push([elapsed, duration]),
  };
  return {
    runner,
    waits,
    started,
    published,
    timings,
    fire: (event) => internals.onEvent(1, event),
    openStream: async () => {
      release();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('a takeover waits for a stream that opens long after the app picked the room (#457)', async () => {
  // Picked while paused: Soloist opens its stream when somebody presses play, and the five seconds
  // a takeover used to wait had run out by then.
  const { waits, started, fire, openStream } = withLateStream();
  fire({ type: 'device_changed', status: 'paused', item: { uri: 'spotify:track:first', name: 'First' } });
  assert.ok((waits[0] ?? 0) >= 60_000, `waits ${waits[0]} ms`);
  // The app moved on before the stream came; the room shows where it is now.
  fire({ type: 'track_changed', item: { uri: 'spotify:track:second', name: 'Second' } });
  await openStream();
  assert.equal(started.length, 1);
  assert.equal(started[0]?.audiopath, 'spotify:track:second');
});

test('a room that stopped being the app\'s while its stream was awaited is left alone', async () => {
  const { runner, started, fire, openStream } = withLateStream();
  fire({ type: 'device_changed', status: 'paused', item: { uri: 'spotify:track:first' } });
  runner.owner = 'idle';
  await openStream();
  assert.equal(started.length, 0);
  assert.equal(runner.stream, null);
});

test('a takeover announced without a track asks soloist what it plays (#487)', async () => {
  // The app picked the room with a `device_changed` that named no track, and Soloist said nothing
  // more about it once the device was active: the room showed its own name, with no artist, cover
  // or length, until the next track came minutes later. Asked, Soloist answers with its state.
  let answer: (event: Record<string, unknown>) => void = () => undefined;
  const asked: string[] = [];
  const late = withLateStream({
    requestState: () => {
      asked.push('get_state');
      setImmediate(() =>
        answer({
          type: 'playback_state',
          status: 'playing',
          is_active: true,
          item: {
            uri: 'spotify:track:dai-dai',
            decorations: {
              identity: { name: 'Dai Dai' },
              creators: [{ entity: { decorations: { identity: { name: 'Shakira' } } } }],
              playback: { duration_ms: 223_000 },
            },
          },
        }),
      );
      return true;
    },
  });
  answer = late.fire;
  late.fire({ type: 'device_changed', is_active: true });
  await late.openStream();
  assert.equal(late.started.length, 1);
  assert.equal(late.started[0]?.audiopath, undefined, 'nothing named the track at the takeover');
  assert.deepEqual(asked, ['get_state']);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const shown = late.published.at(-1);
  assert.equal(shown?.audiopath, 'spotify:track:dai-dai');
  assert.equal(shown?.title, 'Dai Dai');
  assert.equal(shown?.artist, 'Shakira');
  assert.equal(shown?.duration, 223);
});

test('a takeover that names its track does not ask for it again', async () => {
  const asked: string[] = [];
  const { started, fire, openStream } = withLateStream({
    requestState: () => asked.push('get_state') > 0,
  });
  fire({ type: 'device_changed', is_active: true, item: { uri: 'spotify:track:first' } });
  await openStream();
  assert.equal(started[0]?.audiopath, 'spotify:track:first');
  assert.deepEqual(asked, []);
});

test('a track moved over from another device keeps its position in the room (#497)', async () => {
  // Transferred 28 s in: the speaker played on from there, the zone's clock started at zero and
  // stayed 28 s behind for the rest of the track.
  const { timings, fire, openStream } = withLateStream();
  fire({
    type: 'playback_state',
    status: 'playing',
    is_active: true,
    position: { position_ms: 28_000 },
    item: { uri: 'spotify:track:rondo', decorations: { playback: { duration_ms: 409_000 } } },
  });
  await openStream();
  assert.deepEqual(timings.at(-1), [28, 409]);
});

test('a takeover of a track that just started leaves the clock at zero', async () => {
  const { timings, fire, openStream } = withLateStream();
  fire({ type: 'playback_state', status: 'playing', is_active: true, position: { position_ms: 0 }, item: { uri: 'spotify:track:new' } });
  await openStream();
  assert.deepEqual(timings, []);
});

test('a position reported for another track is not carried into a takeover', async () => {
  const { timings, fire, openStream } = withLateStream();
  fire({ type: 'device_changed', status: 'paused', is_active: true, position: { position_ms: 90_000 }, item: { uri: 'spotify:track:old' } });
  fire({ type: 'track_changed', item: { uri: 'spotify:track:next' } });
  await openStream();
  assert.deepEqual(timings, []);
});

test('a room the app paused carries on when the app resumes it', () => {
  // `paused` holds the zone and nothing ever let it go again: the app showed its bar moving while
  // the room stayed silent, and only the next track brought it back.
  const { calls, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
  });
  fire({ type: 'playback_state', status: 'paused', item: { uri: 'spotify:track:same' } });
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(calls, ['pause', 'resume']);
});

test('a room that was playing all along is not told to carry on', () => {
  // The reason this hangs off the pause rather than off `playing`: the app repeats that event for
  // the length of a track, and a zone resumed while it is already playing restarts its position
  // clock and sends a resume to every one of its outputs for nothing.
  const { calls, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
  });
  for (let i = 0; i < 5; i += 1) {
    fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  }
  assert.deepEqual(calls, []);
});

test('a pause the app asked for does not outlive the stream it held', () => {
  // A room stopped while the app had it paused must not come back resuming: the next thing to
  // reach it is a takeover, which starts the zone itself.
  const { service, runner, calls, fire } = withConnectRunner({
    currentUri: 'spotify:track:same',
    stream: { destroy: () => undefined },
  });
  fire({ type: 'playback_state', status: 'paused', item: { uri: 'spotify:track:same' } });
  (service as unknown as { finishTrack: (id: number) => void }).finishTrack(1);
  assert.equal((runner as unknown as { paused: boolean }).paused, false);
  assert.deepEqual(calls, ['pause']);
});
