import assert from 'node:assert/strict';
import { Roles, sendspinCore, type SendspinSession, type SendspinSessionHooks } from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import type { ZoneConfig } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import { makeOutputPortsFake } from './fakes/outputPorts';

const CORE_METHODS = [
  'getSessionByClientId',
  'getVisualizerSupport',
  'sendStreamStart',
  'sendStreamEnd',
  'endPlaybackStreams',
  'sendStreamClear',
  'setClientPlaybackState',
  'setClientMetadata',
  'setPlaybackActive',
  'clearLeadStats',
] as const;

/** Stub the Sendspin core with the sessions already connected, keyed by client id. */
function stubCore(connected: Map<string, SendspinSession>): () => void {
  const core = sendspinCore as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  for (const name of CORE_METHODS) {
    saved.set(name, Object.getOwnPropertyDescriptor(core, name) ? core[name] : undefined);
    core[name] = (clientId: unknown) =>
      name === 'getSessionByClientId' ? (connected.get(clientId as string) ?? null) : undefined;
  }
  return () => {
    for (const name of CORE_METHODS) {
      const had = saved.get(name);
      if (had === undefined) delete core[name];
      else core[name] = had;
    }
  };
}

function makeZone(id: number): ZoneConfig {
  return {
    id,
    name: `Zone ${id}`,
    sourceMac: '00:11:22:33:44:02',
    transports: [{ id: 'sendspin', clientId: 'woonkamer' } as never],
    volumes: {
      default: 30,
      alarm: 50,
      fire: 50,
      bell: 50,
      buzzer: 50,
      tts: 50,
      volstep: 2,
      fading: 0,
      maxVolume: 100,
    },
    inputs: {
      airplay: { enabled: false },
      spotify: { enabled: false },
      musicassistant: { enabled: false },
      lineIn: { enabled: false },
    },
  };
}

/** Every command sent to a client, as `name volume`. */
const sentCommands: string[] = [];

function playerSession(): SendspinSession {
  return {
    getClientId: () => 'woonkamer',
    getRoles: () => [Roles.PLAYER],
    getLastGoodbyeReason: () => null,
    getPairingRequired: () => null,
    getPlayerSupportedCommands: () => ['volume'],
    getStreamFormat: () => ({ codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 }),
    sendServerCommand: (name: string, args: { volume?: number }) => void sentCommands.push(`${name} ${args?.volume}`),
  } as unknown as SendspinSession;
}

type Output = Record<string, unknown> & {
  play(session: PlaybackSession): Promise<void>;
  dispose(): Promise<void>;
};

/** Build a zone's sendspin output over an audio session in `state`; stream starts are counted. */
function build(state: PlaybackSession['state'], zoneId = 2, groupStream = false) {
  const audioSession = {
    state,
    source: 'test',
    playbackSource: { kind: 'url', url: 'http://example.invalid/a.flac' },
    metadata: {},
  } as unknown as PlaybackSession;
  const ports = makeOutputPortsFake({} as ConfigPort);
  ports.audioManager = { ...ports.audioManager, getSession: () => audioSession } as never;
  const commands: string[] = [];
  ports.zoneManager = {
    ...ports.zoneManager,
    getZoneState: () => ({ volume: 25 }),
    handleCommand: (_zoneId: number, command: string, payload?: string) => void commands.push(`${command} ${payload}`),
  } as never;
  const joined: number[] = [];
  ports.sendspinGroup = {
    ...ports.sendspinGroup,
    joinGroupStream: (memberZoneId) => {
      joined.push(memberZoneId);
      return groupStream;
    },
  };
  const hooks = new Map<string, SendspinSessionHooks>();
  ports.sendspinHooks = {
    register: (clientId, clientHooks) => {
      hooks.set(clientId, clientHooks);
      return () => hooks.delete(clientId);
    },
  };
  const output = buildZoneOutputs(makeZone(zoneId), ports).find((o) => o.type === 'sendspin') as unknown as Output;
  const starts: boolean[] = [];
  // Whether the client was there when the stream was started: without it the start is skipped.
  output.startStream = async () => {
    starts.push(output.clientConnected === true);
  };
  const identify = () => hooks.get('woonkamer')!.onIdentified!(playerSession(), null as never);
  const report = (volume: number) =>
    hooks.get('woonkamer')!.onPlayerState!(playerSession(), { state: 'synchronized', volume, muted: false } as never);
  return { handlers: ports.outputHandlers as Record<string, unknown>, output, audioSession, starts, identify, joined, commands, report };
}

test('a delay set on the player itself becomes that of the room, one we sent or that it repeats does not', async () => {
  let says: number | undefined = 50;
  const client = Object.assign(playerSession(), { getPlayerTiming: () => ({ staticDelayMs: says }), getPlayerSupportedCommands: () => ['volume', 'set_static_delay'] });
  const restore = stubCore(new Map([['woonkamer', client]]));
  const kept: number[] = [];
  let isRoom = true;
  const { output, report, handlers } = build('stopped') as never as { output: any; report(volume: number): void; handlers: Record<string, unknown> };
  handlers.onOutputDelay = (_zoneId: number, ms: number) => (isRoom && kept.push(ms), isRoom);
  try {
    // Connected before the room had it, and the room has no delay of its own.
    await Promise.resolve();
    assert.deepEqual([kept, output.getSyncStatus().delayMs], [[50], 50]);
    says = 40;
    report(20);
    assert.deepEqual([kept, output.getSyncStatus().delayMs], [[50, 40], 40]);
    // Set here: until the player says so its session holds the old one.
    output.setLatencyMs(5);
    report(21);
    assert.deepEqual([kept, output.getSyncStatus().delayMs], [[50, 40], 5]);
    // A browser is no room in the config: it keeps the delay it was given.
    isRoom = false;
    says = 0;
    report(22);
    assert.equal(output.getSyncStatus().delayMs, 5);
  } finally {
    await output.dispose();
    restore();
  }
});

/** The zone plays, and its output is replaced by a new one, as a config change does. */
async function rebuiltWhilePlaying() {
  const first = build('playing');
  await first.output.play(first.audioSession);
  await first.output.dispose();
  return build('playing');
}

test('#520: a client that connects after its playing zone was rebuilt is sent the stream', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, starts, identify } = await rebuiltWhilePlaying();
    identify();
    assert.deepEqual(starts, [true]);
    await output.dispose();
  } finally {
    restore();
  }
});

test('#520: a client still connected when its playing zone is rebuilt is sent the stream', async () => {
  const restore = stubCore(new Map([['woonkamer', playerSession()]]));
  try {
    const { output, starts } = await rebuiltWhilePlaying();
    await Promise.resolve();
    assert.deepEqual(starts, [true]);
    await output.dispose();
  } finally {
    restore();
  }
});

test('#520: a play skipped for a client that was away starts once it connects', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, audioSession, starts, identify } = build('playing');
    await output.play(audioSession);
    identify();
    assert.deepEqual(starts, [false, true]);
    await output.dispose();
  } finally {
    restore();
  }
});

test('a client that connects to a zone that does not play is left alone', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, starts, identify } = build('paused');
    identify();
    assert.deepEqual(starts, []);
    await output.dispose();
  } finally {
    restore();
  }
});

test('a client another zone plays on is not taken from it by a zone that also plays', async () => {
  const restore = stubCore(new Map());
  try {
    const owner = build('playing', 3);
    await owner.output.play(owner.audioSession);
    const { output, starts, identify } = build('playing', 2);
    identify();
    assert.deepEqual(starts, []);
    await output.dispose();
    await owner.output.dispose();
  } finally {
    restore();
  }
});

// The room's music is its group's, which another room streams to this client as to every member.
// Taking the room up started a second stream on that music in this client's format, and the
// engine started over in it for the whole group (#538).
test('a client of a room its group streams to hears the group, its room starts nothing', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, starts, identify, joined } = build('playing', 2, true);
    identify();
    assert.deepEqual(joined, [2]);
    assert.deepEqual(starts, []);
    await output.dispose();
  } finally {
    restore();
  }
});

// A room in a group owns no stream: it plays the one another room produces. Its volume was sent
// only to a client its zone owned, so every change to it stayed on the server (#538).
test('a client of a room its group streams to takes the room\'s volume, then and on every change', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, identify } = build('playing', 2, true);
    sentCommands.length = 0;
    identify();
    (output as unknown as { setVolume(level: number): void }).setVolume(40);
    assert.deepEqual(sentCommands, ['volume 25', 'volume 40']);
    await output.dispose();
  } finally {
    restore();
  }
});

test('a client another zone plays on does not take this zone\'s volume', async () => {
  const restore = stubCore(new Map());
  try {
    const owner = build('playing', 3);
    await owner.output.play(owner.audioSession);
    const { output, identify } = build('playing', 2);
    identify();
    sentCommands.length = 0;
    (output as unknown as { setVolume(level: number): void }).setVolume(40);
    assert.deepEqual(sentCommands, []);
    await output.dispose();
    await owner.output.dispose();
  } finally {
    restore();
  }
});

// A slider sends level after level, and the client answers each one after the next has gone out.
// Only the last level sent counted as an answer, so an earlier one was taken for a change on the
// speaker: the room went back to it and sent it again, and the two chased each other (#538).
test('a client answering any level it was just sent is not taken for a change on the speaker', async () => {
  const restore = stubCore(new Map());
  try {
    const { output, identify, commands, report } = build('playing', 2, true);
    identify();
    report(25);
    const setVolume = (output as unknown as { setVolume(level: number): void }).setVolume.bind(output);
    setVolume(20);
    setVolume(28);
    report(20);
    report(28);
    const volumeSets = () => commands.filter((command) => command.startsWith('volume_set'));
    assert.deepEqual(volumeSets(), []);
    report(60);
    assert.deepEqual(volumeSets(), ['volume_set 60'], 'a level nobody sent is the speaker\'s own');
    await output.dispose();
  } finally {
    restore();
  }
});
