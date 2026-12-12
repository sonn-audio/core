import assert from 'node:assert/strict';
import type { DacpCommand } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

function makeConfigPortStub(): ConfigPort {
  const fail = (): never => {
    throw new Error('config not configured');
  };
  return {
    load: async () => fail(),
    getConfig: fail,
    getSystemConfig: fail,
    getRawAudioConfig: fail,
    ensureInputs: fail,
    updateConfig: async () => fail(),
  };
}

/**
 * An output at level 25 whose receiver can call it back. `receiver` plays the
 * receiver's DACP calls; `commands` is what reached the zone.
 */
function prepare(
  options: { zoneMuted?: boolean; mode?: 'play' | 'pause' | 'stop'; receiverKnowsPaused?: boolean } = {},
): {
  output: AirPlayOutput;
  receiver: (command: DacpCommand) => void;
  commands: Array<[string, string | undefined]>;
  headers: { dacpId: string; activeRemote: string };
  sent: number[];
  released: () => boolean;
} {
  const ports = makeOutputPortsFake(makeConfigPortStub());
  let onCommand: ((command: DacpCommand) => void) | null = null;
  let released = false;
  ports.airplayRemote = {
    createRemote: (handler) => {
      onCommand = handler;
      return {
        dacpId: 'ABCDEF0123456789',
        activeRemote: '1234',
        headers: {},
        release: () => {
          released = true;
        },
      };
    },
  };
  const commands: Array<[string, string | undefined]> = [];
  ports.zoneManager = {
    ...ports.zoneManager,
    getZoneState: () => ({ muted: options.zoneMuted === true, mode: options.mode ?? 'play' }) as never,
    handleCommand: (_zoneId: number, command: string, payload?: string) => {
      commands.push([command, payload]);
    },
  };
  const output = new AirPlayOutput(1, 'Zone', { host: '127.0.0.1' }, ports, 25);
  const sent: number[] = [];
  const internals = output as unknown as Record<string, unknown>;
  const laneConfig = (internals.sender as { config: { dacp?: { dacpId: string; activeRemote: string } } }).config;
  internals.sender = {
    isRunning: () => true,
    setVolume: async (level: number) => {
      sent.push(level);
    },
    stop: () => undefined,
    pause: () => undefined,
    receiverKnowsPaused: () => options.receiverKnowsPaused ?? true,
  };
  internals.paused = options.mode === 'pause';
  assert.ok(onCommand, 'the output asked for a remote');
  return {
    output,
    receiver: onCommand,
    commands,
    headers: laneConfig.dacp as { dacpId: string; activeRemote: string },
    sent,
    released: () => released,
  };
}

const volume = (level: number): DacpCommand => ({
  type: 'volume',
  db: level === 0 ? -144 : -30 + (30 * level) / 100,
  volume: level,
});

test('the senders carry the output’s DACP identity', () => {
  const { headers } = prepare();
  assert.deepEqual(headers, { dacpId: 'ABCDEF0123456789', activeRemote: '1234' });
});

test('a level turned on the receiver becomes the zone’s level', async () => {
  const { output, receiver, commands, sent } = prepare();

  receiver(volume(40));

  assert.deepEqual(commands, [['volume_set', '40']]);
  // The zone answers by dispatching 40 back; that must not go to the receiver again.
  await output.setVolume(40);
  assert.deepEqual(sent, []);
});

test('the receiver reporting the level we hold is no change', () => {
  const { receiver, commands } = prepare();

  receiver(volume(25));

  assert.deepEqual(commands, []);
});

test('the receiver echoing a level we just sent is not adopted', async () => {
  const { output, receiver, commands, sent } = prepare();

  // Quick steps up from the zone; the receiver echoes an earlier one late.
  await output.setVolume(30);
  await output.setVolume(35);
  receiver(volume(30));

  assert.deepEqual(sent, [30, 35]);
  assert.deepEqual(commands, []);
});

test('mute on the receiver mutes the zone, so its level survives', () => {
  const { receiver, commands } = prepare();

  receiver(volume(0));

  assert.deepEqual(commands, [['mute', 'on']]);
});

test('a level on the receiver of a muted zone unmutes it at that level', () => {
  const { receiver, commands } = prepare({ zoneMuted: true });

  receiver(volume(0));
  receiver(volume(30));

  assert.deepEqual(commands, [
    ['mute', 'off'],
    ['volume_set', '30'],
  ]);
});

test('the receiver’s pause and play keys pause and play the zone', () => {
  const { receiver, commands } = prepare();

  receiver({ type: 'transport', command: 'pause' });
  receiver({ type: 'transport', command: 'play' });
  receiver({ type: 'transport', command: 'next' });
  receiver({ type: 'transport', command: 'previous' });

  assert.deepEqual(commands, [
    ['pause', undefined],
    ['play', undefined],
    ['next', undefined],
    ['previous', undefined],
  ]);
});

test('a play/pause toggle on the receiver goes by the zone’s state', () => {
  const playing = prepare({ mode: 'play' });
  playing.receiver({ type: 'transport', command: 'playpause' });
  assert.deepEqual(playing.commands, [['pause', undefined]]);

  const paused = prepare({ mode: 'pause' });
  paused.receiver({ type: 'transport', command: 'playpause' });
  assert.deepEqual(paused.commands, [['play', undefined]]);
});

test('a pause key from a receiver that has not heard of the pause yet plays the zone', () => {
  const unaware = prepare({ mode: 'pause', receiverKnowsPaused: false });
  unaware.receiver({ type: 'transport', command: 'pause' });
  assert.deepEqual(unaware.commands, [['play', undefined]]);

  const aware = prepare({ mode: 'pause', receiverKnowsPaused: true });
  aware.receiver({ type: 'transport', command: 'pause' });
  assert.deepEqual(aware.commands, [['pause', undefined]]);
});

test('volume steps from the receiver are left to the level it reports', () => {
  const { receiver, commands } = prepare();

  receiver({ type: 'transport', command: 'volumeup' });

  assert.deepEqual(commands, []);
});

test('disposing the output gives its remote back', async () => {
  const { output, released } = prepare();

  await output.dispose();

  assert.equal(released(), true);
});
