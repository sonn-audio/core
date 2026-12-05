import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { test } from './testHarness';
import { readTrack, SoloistWsClient } from '../src/adapters/inputs/spotify/soloist/soloistWsClient';

/**
 * The buttons of a room the Spotify app is driving: they belong to the app's queue, so they are
 * passed to Soloist, and what Soloist reports back is shown rather than acted on a second time.
 * Shapes as measured on Soloist 2.0.0.5.
 */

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
