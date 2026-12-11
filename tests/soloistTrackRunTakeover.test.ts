import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { test } from './testHarness';
import { SoloistTrackRun, type TrackRunEnd } from '../src/adapters/inputs/spotify/soloist/soloistTrackRun';

// Somebody pressed play on another track in their Spotify app while a room was playing one. The run
// read the engine moving to it as the track's end, and the room went on playing out its buffer over
// and over until the clock said the track was done, then took the account back for the next (#507).

const TRACK = 'spotify:track:abc';
const OTHER = 'spotify:track:xyz';

function playing(uri: string, positionMs: number, durationMs: number): string {
  return JSON.stringify({
    type: 'playback_state',
    status: 'playing',
    is_active: true,
    item: { uri, decorations: { playback: { duration_ms: durationMs } } },
    position: { position_ms: positionMs },
  });
}

/** Play TRACK at `positionMs` of `durationMs` against a stand-in engine, then have it move on. */
async function moveOnAt(positionMs: number, durationMs: number): Promise<TrackRunEnd> {
  const originalCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-soloist-takeover-'));
  process.chdir(dir);
  let server: WebSocketServer | null = null;
  let socket: WebSocket | null = null;
  try {
    const engine = path.join(dir, 'data', 'soloist', 'soloist');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(engine, '#!/bin/sh\necho "$@" > args\nexec sleep 60\n', { mode: 0o755 });
    await fs.mkdir(path.join(dir, 'data', 'soloist', 'account-anna', 'data', 'settings', 'Users', 'anna'), {
      recursive: true,
    });
    let ended: (end: TrackRunEnd) => void = () => undefined;
    const end = new Promise<TrackRunEnd>((resolve) => {
      ended = resolve;
    });
    const starting = SoloistTrackRun.start({
      zoneId: 5,
      uri: TRACK,
      accountId: 'anna',
      apiKey: 'spak_test',
      deviceName: 'Test',
      lossless: false,
      normalize: true,
      seekPositionMs: 0,
      env: {},
      onEnd: (e) => ended(e),
    });
    let args = '';
    for (let tries = 0; !args && tries < 200; tries++) {
      args = await fs.readFile(path.join(dir, 'args'), 'utf8').catch(() => '');
      if (!args) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(args)?.[1]);
    const ws = new WebSocketServer({ host: '127.0.0.1', port });
    server = ws;
    ws.on('connection', (s) => {
      socket = s;
      s.send(JSON.stringify({ type: 'auth_state', logged_in: true, is_active: true }));
      s.send(playing(TRACK, positionMs, durationMs));
    });
    const started = await starting;
    assert.equal(started.ok, true, 'the run starts');
    (socket as WebSocket | null)?.send(playing(OTHER, 0, 393_000));
    const result = await Promise.race([
      end,
      new Promise<TrackRunEnd>((_, reject) => setTimeout(() => reject(new Error('the run never ended')), 5000)),
    ]);
    if (started.ok) await started.run.stop();
    return result;
  } finally {
    process.chdir(originalCwd);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('another track chosen in a Spotify app mid-track takes the room off it (#507)', async () => {
  const end = await moveOnAt(310_000, 577_000);
  assert.equal(end.reason, 'taken', 'the account went elsewhere; the room stops rather than play out its buffer');
});

test('the engine moving on at the end of the track is still the track ending', async () => {
  const end = await moveOnAt(570_000, 577_000);
  assert.equal(end.reason, 'ended');
});
