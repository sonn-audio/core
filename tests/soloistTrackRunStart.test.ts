import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { SoloistTrackRun } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';

// A seek right after a track ended raced the queue advance: both started an engine for the
// account, the loser exited at once ("another session is running for data directory"), and its
// start waited out the 30 s timeout twice before saying so (#467).

test('a track run whose engine exits at once reports a busy store without waiting (#467)', async () => {
  const originalCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-soloist-start-'));
  process.chdir(dir);
  try {
    const engine = path.join(dir, 'data', 'soloist', 'soloist');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(
      engine,
      '#!/bin/sh\necho \'Error: another session is running for data directory "x".\' >&2\nexit 1\n',
      { mode: 0o755 },
    );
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
    assert.deepEqual(result, { ok: false, failure: 'store_busy' });
    assert.ok(Date.now() - startedAt < 5_000, `answered in ${Date.now() - startedAt} ms, not after the start timeout`);
  } finally {
    process.chdir(originalCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
