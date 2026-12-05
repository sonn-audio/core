import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { test } from './testHarness';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { readTrack, SoloistWsClient } from '../src/adapters/inputs/spotify/soloist/soloistWsClient';
import type { ConfigPort } from '../src/ports/ConfigPort';

/**
 * The buttons of a room the Spotify app is driving: they belong to the app's queue, so they are
 * passed to Soloist, and what Soloist reports back is shown rather than acted on a second time.
 * Shapes as measured on Soloist 2.0.0.5.
 */

type Modes = { shuffle: boolean; repeat: string };

function connectRoom(owner: 'connect' | 'queue' = 'connect') {
  const config = { content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones: [{ id: 1 }] };
  const service = new SoloistPlaybackService({
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort);
  const sent: Array<[string, Record<string, unknown>?]> = [];
  const send = (command: string, extra?: Record<string, unknown>): boolean => {
    sent.push(extra ? [command, extra] : [command]);
    return true;
  };
  const runner = {
    owner,
    paused: false,
    currentUri: 'spotify:track:same',
    currentTrack: { uri: 'spotify:track:same' },
    stream: { destroy: () => undefined },
    adopting: false,
    track: null,
    queue: { previous: [], upcoming: [] },
    volume: null,
    volumeLatch: null,
    modes: null,
    modesPublished: false,
    ws: {
      isActive: true,
      isLoggedIn: true,
      requestQueue: () => undefined,
      pause: () => send('pause'),
      resume: () => send('play'),
      setShuffle: (enabled: boolean) => send('set_shuffle', { enabled }),
      setRepeat: (mode: string) => send(`repeat:${mode}`),
    },
  };
  (service as unknown as { runners: Map<number, unknown> }).runners.set(1, runner);
  const calls: string[] = [];
  const modes: Modes[] = [];
  (service as unknown as { controller: unknown }).controller = {
    pausePlayback: () => calls.push('pause'),
    resumePlayback: () => calls.push('resume'),
    stopPlayback: () => calls.push('stop'),
    updateQueue: () => undefined,
    updateMetadata: () => undefined,
    updateTiming: () => undefined,
    updateModes: (_zoneId: number, reported: Modes) => modes.push(reported),
  };
  const fire = (event: Record<string, unknown>): void =>
    (service as unknown as { onEvent: (id: number, event: unknown) => void }).onEvent(1, event);
  return { service, runner, sent, calls, modes, fire };
}

test('a room the app drives pauses soloist too, and the pause coming back is not passed on', () => {
  // Paused only at this end, soloist played on into the card and spotify moved to the next track.
  const { service, sent, calls, fire } = connectRoom();
  assert.equal(service.setPaused(1, true), true);
  fire({ type: 'playback_changed', status: 'paused' });
  fire({ type: 'playback_state', status: 'paused', item: { uri: 'spotify:track:same' } });
  assert.equal(service.setPaused(1, false), true);
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' } });
  assert.deepEqual(sent, [['pause'], ['play']]);
  assert.deepEqual(calls, [], 'the zone is not told what it just did itself');
});

test('a pause from the app is passed to the zone once, and the zone following it sends nothing', () => {
  const { service, sent, calls, fire } = connectRoom();
  fire({ type: 'playback_state', status: 'paused', item: { uri: 'spotify:track:same' } });
  fire({ type: 'playback_state', status: 'paused', item: { uri: 'spotify:track:same' } });
  // The zone pausing in turn comes back through the same route as a pause pressed in the room.
  assert.equal(service.setPaused(1, true), true);
  assert.deepEqual(calls, ['pause']);
  assert.deepEqual(sent, []);
});

test('a room playing its own queue is not paused through the app', () => {
  const { service, sent } = connectRoom('queue');
  assert.equal(service.setPaused(1, true), false);
  assert.deepEqual(sent, []);
});

test('shuffle and repeat from the app reach the zone once per change', () => {
  const { modes, fire } = connectRoom();
  const options = (shuffle: boolean, repeat: string) => ({
    shuffle,
    repeat,
    playback_speed: 1,
    modes: { context_enhancement: 'NONE' },
  });
  fire({ type: 'options_changed', options: options(true, 'off') });
  // They ride on every snapshot as well; the same values again are not news.
  fire({ type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:same' }, options: options(true, 'off') });
  fire({ type: 'options_changed', options: options(true, 'context') });
  fire({ type: 'options_changed', options: options(false, 'track') });
  assert.deepEqual(modes, [
    { shuffle: true, repeat: 'off' },
    { shuffle: true, repeat: 'all' },
    { shuffle: false, repeat: 'one' },
  ]);
});

test('shuffle and repeat pressed in the room go to the app, not to the mirror', () => {
  const { service, sent } = connectRoom();
  assert.equal(service.setShuffle(1, true), true);
  assert.equal(service.setRepeat(1, 'all'), true);
  assert.equal(service.setRepeat(1, 'one'), true);
  assert.deepEqual(sent, [['set_shuffle', { enabled: true }], ['repeat:context'], ['repeat:track']]);
});

test('a room playing its own queue keeps its own shuffle', () => {
  const { service, sent } = connectRoom('queue');
  assert.equal(service.setShuffle(1, true), false);
  assert.deepEqual(sent, []);
});

test('an advertisement is shown as one, not as the next song', () => {
  const track = readTrack({
    uri: 'spotify:ad:abc',
    entity_type: 'ad',
    decorations: { identity: { name: 'Buy things' }, playback: { duration_ms: 30_000 } },
  });
  assert.equal(track.isAd, true);
  assert.equal(track.title, 'Advertisement');
  assert.equal(track.artist, 'Spotify');
  assert.equal(track.durationSec, 30);
  assert.equal(readTrack({ uri: 'spotify:track:x', entity_type: 'track' }).isAd, undefined);
});

test('a command learns its answer: confirmed by name, refused in the order sent', async () => {
  // Measured on 2.0.0.5: every control command gets exactly one answer, a `command_result` naming
  // it or an `error` that names nothing, in the order the commands went out.
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const port = await new Promise<number>((resolve) => {
    server.on('listening', () => resolve((server.address() as { port: number }).port));
  });
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { command: string; enabled?: unknown };
      if (frame.command === 'set_shuffle' && typeof frame.enabled !== 'boolean') {
        socket.send(JSON.stringify({ type: 'error', message: 'set_shuffle requires an explicit enabled value' }));
        return;
      }
      socket.send(JSON.stringify({ type: 'command_result', command: frame.command }));
    });
  });
  const ws = new SoloistWsClient(1, port);
  try {
    assert.equal(await ws.connect(3000), true);
    const paused = ws.command('pause');
    const refused = ws.command('set_shuffle', { enabled: 'yes' });
    const played = ws.command('play');
    assert.deepEqual(await paused.answer, { ok: true });
    assert.deepEqual(await refused.answer, {
      ok: false,
      message: 'set_shuffle requires an explicit enabled value',
    });
    assert.deepEqual(await played.answer, { ok: true });
  } finally {
    ws.close();
    server.close();
  }
});

test('a command still waiting when the channel closes is answered, not left hanging', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const port = await new Promise<number>((resolve) => {
    server.on('listening', () => resolve((server.address() as { port: number }).port));
  });
  const ws = new SoloistWsClient(1, port);
  try {
    assert.equal(await ws.connect(3000), true);
    const pending = ws.command('pause');
    ws.close();
    assert.deepEqual(await pending.answer, { ok: false, message: 'closed' });
  } finally {
    server.close();
  }
});
