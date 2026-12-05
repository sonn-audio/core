import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';

// A seek right after a track ended raced the queue advance: both started an engine for the
// account, the loser exited at once ("another session is running for data directory"), and its
// start waited out the 30 s timeout twice before saying so (#467).

/** Start one track against a stand-in engine that runs `script`, and time the answer. */
async function startAgainst(script: string): Promise<{ result: unknown; ms: number }> {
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
    const result = await SoloistTrackRun.start({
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
    return { result, ms: Date.now() - startedAt };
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
