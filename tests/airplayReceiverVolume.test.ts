import assert from 'node:assert/strict';
import type { DacpCommand } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { AirPlayOutput, preventsPlayback } from '../src/adapters/outputs/airplay/airplayOutput';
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
  options: {
    zoneMuted?: boolean;
    mode?: 'play' | 'pause' | 'stop';
    receiverKnowsPaused?: boolean;
    /** What the zone makes of its speaker being taken over. */
    yielded?: 'paused' | 'left' | 'stepped_out' | 'none';
  } = {},
): {
  output: AirPlayOutput;
  receiver: (command: DacpCommand) => void;
  commands: Array<[string, string | undefined]>;
  headers: { dacpId: string; activeRemote: string };
  sent: number[];
  released: () => boolean;
  yields: number[];
  detached: () => number;
  /** What reached the sender: `stop`, `resume`. */
  senderCalls: string[];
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
  const yields: number[] = [];
  ports.zoneManager = {
    ...ports.zoneManager,
    getZoneState: () => ({ muted: options.zoneMuted === true, mode: options.mode ?? 'play' }) as never,
    handleCommand: (_zoneId: number, command: string, payload?: string) => {
      commands.push([command, payload]);
    },
    yieldSpeaker: (zoneId: number) => {
      yields.push(zoneId);
      return options.yielded ?? 'paused';
    },
  };
  let detached = 0;
  ports.airplayGroup = {
    ...ports.airplayGroup,
    detachMember: async (member) => {
      detached += 1;
      member.clearLeaderAttachment();
    },
  };
  const output = new AirPlayOutput(1, 'Zone', { host: '127.0.0.1' }, ports, 25);
  const sent: number[] = [];
  const internals = output as unknown as Record<string, unknown>;
  const laneConfig = (internals.sender as { config: { dacp?: { dacpId: string; activeRemote: string } } }).config;
  const senderCalls: string[] = [];
  let senderRunning = true;
  internals.sender = {
    isRunning: () => senderRunning,
    setVolume: async (level: number) => {
      sent.push(level);
    },
    stop: () => {
      senderCalls.push('stop');
      senderRunning = false;
    },
    resume: () => {
      senderCalls.push('resume');
    },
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
    yields,
    detached: () => detached,
    senderCalls,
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

const preventPlayback = (flag: 0 | 1): DacpCommand => ({
  type: 'other',
  command: `setproperty?dmcp.device-prevent-playback=${flag}`,
});

test('the receiver’s prevent-playback flag is read out of its setproperty call', () => {
  assert.equal(preventsPlayback('setproperty?dmcp.device-prevent-playback=1'), true);
  assert.equal(preventsPlayback('setproperty?dmcp.device-prevent-playback=0'), false);
  assert.equal(preventsPlayback('setproperty?dmcp.volume=40'), false);
  assert.equal(preventsPlayback('nowplaying?dmcp.device-prevent-playback=1'), false);
});

test('a receiver taken over by another source makes the zone give it up, and its 0 after is left alone', () => {
  // As a Sonos with a TV did: prevent-playback 1, then 0 13 ms later while the TV still played.
  const { output, receiver, commands, yields } = prepare();
  (output as unknown as { running: boolean }).running = true;

  receiver(preventPlayback(1));
  receiver(preventPlayback(0));

  assert.deepEqual(yields, [1]);
  assert.deepEqual(commands, [], 'the zone decides; the output sends no command of its own');
});

test('a room alone whose receiver is taken over ends the session, and resumes on a new one', async () => {
  // Live test, 1 January 2027: the pause kept the session the Sonos had given up to the TV, and
  // resume and play went on sending to it, heard by nobody. Only a new session played.
  const { output, receiver, senderCalls } = prepare({ yielded: 'paused' });
  const internals = output as unknown as { running: boolean; paused: boolean; lastSession: unknown };
  internals.running = true;
  const session = { stream: { id: 's1' } };
  internals.lastSession = session;
  const started: unknown[] = [];
  (output as unknown as { play: (target: unknown) => Promise<void> }).play = async (target) => {
    started.push(target);
  };

  receiver(preventPlayback(1));
  assert.deepEqual(senderCalls, ['stop'], 'the session the receiver gave up ends');

  internals.paused = true;
  await output.resume(null);
  assert.deepEqual(senderCalls, ['stop'], 'no resume on the old session');
  assert.deepEqual(started, [session], 'a new session for what was playing');
});

test('a receiver taken over while nothing of ours plays is no business of the zone', () => {
  const { output, receiver, yields } = prepare({ mode: 'stop' });
  (output as unknown as { sender: { stop: () => void } }).sender.stop();

  receiver(preventPlayback(1));

  assert.deepEqual(yields, []);
});

test('a room paused by hand whose receiver is taken over ends the session it kept', async () => {
  // Live test, 1 January 2027: taken over while paused, nothing was done, and the next play
  // resumed on the session the Sonos had given up, and stayed silent.
  const { output, receiver, yields, senderCalls } = prepare({ mode: 'pause', yielded: 'none' });
  const internals = output as unknown as { paused: boolean; lastSession: unknown };
  internals.paused = true;
  const session = { stream: { id: 's1' } };
  internals.lastSession = session;
  const started: unknown[] = [];
  (output as unknown as { play: (target: unknown) => Promise<void> }).play = async (target) => {
    started.push(target);
  };

  receiver(preventPlayback(1));
  assert.deepEqual(yields, [1], 'the zone is asked, and stays paused');
  assert.deepEqual(senderCalls, ['stop'], 'the kept session ends');

  await output.resume(null);
  assert.deepEqual(senderCalls, ['stop'], 'no resume on the old session');
  assert.deepEqual(started, [session], 'a new session for what was paused');
});

test('a group room whose receiver is taken over ends its sender on the group’s music as it steps out', () => {
  const { output, receiver, yields, detached } = prepare({ yielded: 'stepped_out' });
  output.markAttachedToLeader(7);

  receiver(preventPlayback(1));

  assert.deepEqual(yields, [1]);
  assert.equal(detached(), 1);
  assert.equal(output.getAttachedLeaderId(), null);
});

test('a group room that left its group is stopped by the group, not by its output', () => {
  const { output, receiver, detached } = prepare({ yielded: 'left' });
  output.markAttachedToLeader(7);

  receiver(preventPlayback(1));

  assert.equal(detached(), 0);
});

test('a group room that left its group keeps its sender to the group, which stops it', () => {
  const { output, receiver, senderCalls } = prepare({ yielded: 'left' });
  (output as unknown as { running: boolean }).running = true;

  receiver(preventPlayback(1));

  assert.deepEqual(senderCalls, []);
});
