import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

const ZONE = 81;

const sessionOf = (id: string): Parameters<AirPlayOutput['play']>[0] =>
  ({
    zoneId: ZONE,
    stream: { id },
    playbackSource: { kind: 'url', url: `http://localhost/${id}.flac` },
  }) as unknown as Parameters<AirPlayOutput['play']>[0];

/**
 * A room on AirPlay with what its sender is told recorded. By default its session is kept through a
 * pause; `kept: false` is a room whose session the pause ended.
 */
function keptSession({ kept = true } = {}): { output: AirPlayOutput; calls: string[] } {
  const ports = makeOutputPortsFake({} as ConfigPort);
  let running = kept;
  Object.assign(ports, {
    engine: { ...ports.engine, hasSession: () => true },
    airplayGroup: new Proxy(
      {},
      { get: (_t, name) => (name === 'keepsToClock' ? () => false : async () => false) },
    ),
  });
  const output = new AirPlayOutput(ZONE, 'Kitchen', { host: '127.0.0.1' }, ports, 25);
  const calls: string[] = [];
  const sender = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === 'isRunning') return () => running;
        if (name === 'pause' && !kept) {
          return () => {
            calls.push('pause');
            running = false;
          };
        }
        if (name === 'receiverKnowsPaused') return () => true;
        if (name === 'then') return undefined;
        return (..._args: unknown[]) => {
          calls.push(String(name));
          return name === 'start' || name === 'setVolume' ? Promise.resolve(true) : undefined;
        };
      },
    },
  );
  const stream = new PassThrough();
  const streamSession = {
    setPlaybackSource: () => undefined,
    switchTrack: () => calls.push('switchTrack'),
    getStream: () => stream,
    findPlace: () => undefined,
    dispose: () => undefined,
    setOnResubscribe: () => undefined,
  };
  Object.assign(output, {
    sender,
    streamSession,
    running: true,
    lastSession: sessionOf('first'),
    waitForPcmStream: async () => true,
  });
  return { output, calls };
}

test('a new track after a pause sets a kept session going again', async () => {
  const { output, calls } = keptSession();
  try {
    await output.pause(sessionOf('first'));
    calls.length = 0;

    await output.play(sessionOf('second'));

    assert.ok(calls.includes('switchTrack'), calls.join(', '));
    assert.ok(calls.includes('resume'), `the sender should go on, but was told: ${calls.join(', ')}`);
  } finally {
    await output.dispose();
  }
});

test('a new track while playing only switches the source', async () => {
  const { output, calls } = keptSession();
  try {
    await output.play(sessionOf('second'));

    assert.ok(calls.includes('switchTrack'), calls.join(', '));
    assert.equal(calls.includes('resume'), false, calls.join(', '));
  } finally {
    await output.dispose();
  }
});

test('a new track after a pause that ended the session starts without the old tail', async () => {
  const { output, calls } = keptSession({ kept: false });
  try {
    await output.pause(sessionOf('first'));
    calls.length = 0;

    await output.play(sessionOf('second'));

    const start = calls.indexOf('start');
    assert.ok(start >= 0, `the sender should start afresh, but was told: ${calls.join(', ')}`);
    assert.ok(calls.indexOf('switchTrack') >= 0 && calls.indexOf('switchTrack') < start, calls.join(', '));
    assert.ok(calls.indexOf('clearBuffer') >= 0 && calls.indexOf('clearBuffer') < start, calls.join(', '));
  } finally {
    await output.dispose();
  }
});

test('the same track after a pause that ended the session keeps what was queued', async () => {
  const { output, calls } = keptSession({ kept: false });
  try {
    await output.pause(sessionOf('first'));
    calls.length = 0;

    await output.play(sessionOf('first'));

    assert.ok(calls.includes('start'), calls.join(', '));
    assert.equal(calls.includes('clearBuffer'), false, calls.join(', '));
    assert.equal(calls.includes('switchTrack'), false, calls.join(', '));
  } finally {
    await output.dispose();
  }
});
