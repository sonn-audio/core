import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { test } from './testHarness';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';

// A seek right after a track ended raced the queue advance: both started an engine for the
// account, the loser exited at once ("another session is running for data directory"), and its
// start waited out the 30 s timeout twice before saying so (#467).

/** Start one track against a stand-in engine that runs `script`, and time the answer. */
async function startAgainst(
  script: string,
  meanwhile?: (dir: string) => Promise<void>,
): Promise<{ result: unknown; ms: number }> {
  const originalCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-soloist-start-'));
  process.chdir(dir);
  try {
    const engine = path.join(dir, 'data', 'soloist', 'soloist');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(engine, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    await fs.mkdir(path.join(dir, 'data', 'soloist', 'account-anna', 'data', 'settings', 'Users', 'anna'), {
      recursive: true,
    });

    const startedAt = Date.now();
    const starting = SoloistTrackRun.start({
      zoneId: 5,
      uri: 'spotify:track:abc',
      accountId: 'anna',
      apiKey: 'spak_test',
      deviceName: 'Test',
      lossless: false,
      normalize: true,
      seekPositionMs: 0,
      env: {},
      onEnd: () => undefined,
    });
    await meanwhile?.(dir);
    const result = await starting;
    if (result.ok) {
      await result.run.stop();
    }
    return { result: result.ok ? { ok: true } : result, ms: Date.now() - startedAt };
  } finally {
    process.chdir(originalCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a track run whose engine exits at once reports a busy store without waiting (#467)', async () => {
  const { result, ms } = await startAgainst(
    'echo \'Error: another session is running for data directory "x".\' >&2\nexit 1',
  );
  assert.deepEqual(result, { ok: false, failure: 'store_busy' });
  assert.ok(ms < 5_000, `answered in ${ms} ms, not after the start timeout`);
});

// Measured on 2.0.0.5: a wrong key and a start without network both log this line, and the engine
// then stays up rather than exiting, so nothing but the line says the track is not coming.
test('a track run whose engine cannot sign in says so at once, though the engine stays up', async () => {
  const { result, ms } = await startAgainst(
    "echo '2026-12-05 10:00:00.000: login failed: make sure the API key is valid'\nexec sleep 60",
  );
  assert.deepEqual(result, { ok: false, failure: 'login_failed' });
  assert.ok(ms < 8_000, `answered in ${ms} ms, not after the start timeout`);
});

test('a track run for an account without Premium names that as the reason', async () => {
  const { result } = await startAgainst("echo 'Single-track mode requires Spotify Premium.'\nexit 1");
  assert.deepEqual(result, { ok: false, failure: 'premium_required' });
});

// A presence start puts a track run down and starts the next one at once, and that one, on a warm
// store, was playing before the control channel's 250 ms retry got through. The engine greets a
// new socket with its sign-in and a snapshot saying it plays, both in the same moment, and the
// start only began listening for "playing" after the sign-in: it waited out the full 30 s for a
// track that was already sounding, and the room never switched its output on (#495).
test('a track run already playing when its control channel opens is taken as playing (#495)', async () => {
  let server: WebSocketServer | null = null;
  try {
    const { result, ms } = await startAgainst('echo "$@" > args\nexec sleep 60', async (dir) => {
      // The port is bound only after the first tries were refused, and by an engine that is
      // already playing: the channel's retry landing after the track started.
      let args = '';
      for (let tries = 0; !args && tries < 100; tries++) {
        args = await fs.readFile(path.join(dir, 'args'), 'utf8').catch(() => '');
        if (!args) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(args)?.[1]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      server = new WebSocketServer({ host: '127.0.0.1', port });
      server.on('connection', (socket) => {
        socket.send(JSON.stringify({ type: 'auth_state', logged_in: true, is_active: true }));
        socket.send(
          JSON.stringify({
            type: 'playback_state',
            status: 'playing',
            is_active: true,
            item: { uri: 'spotify:track:abc' },
            position: { position_ms: 40 },
          }),
        );
      });
    });
    assert.deepEqual(result, { ok: true });
    assert.ok(ms < 5_000, `answered in ${ms} ms, not after the start timeout`);
  } finally {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  }
});
