import assert from 'node:assert/strict';
import {
  PlayerCommand,
  Roles,
  sendspinCore,
  type SendspinSession,
  type SendspinSessionHooks,
} from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import type { ZoneConfig } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

const CORE_METHODS = [
  'getSessionByClientId',
  'getVisualizerSupport',
  'sendStreamStart',
  'sendStreamEnd',
  'endPlaybackStreams',
  'sendStreamClear',
  'sendPcmFrameToClient',
  'setClientPlaybackState',
  'setPlaybackActive',
  'clearLeadStats',
] as const;

/**
 * Stub the Sendspin core with the sessions already connected, keyed by client id. Every call is
 * recorded as `[method, clientId]`.
 */
function stubCore(connected: Map<string, SendspinSession>): {
  calls: Array<[string, unknown]>;
  restore: () => void;
} {
  const calls: Array<[string, unknown]> = [];
  const core = sendspinCore as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  for (const name of CORE_METHODS) {
    saved.set(name, Object.getOwnPropertyDescriptor(core, name) ? core[name] : undefined);
    core[name] = (clientId: unknown) => {
      calls.push([name, clientId]);
      if (name === 'getSessionByClientId') {
        return connected.get(clientId as string) ?? null;
      }
      return name === 'getVisualizerSupport' ? null : undefined;
    };
  }
  return {
    calls,
    restore: () => {
      for (const name of CORE_METHODS) {
        const had = saved.get(name);
        if (had === undefined) delete core[name];
        else core[name] = had;
      }
    },
  };
}

function makeZone(): ZoneConfig {
  return {
    id: 2,
    name: 'Woonkamer',
    sourceMac: '00:11:22:33:44:02',
    transports: [{ id: 'sendspin', clientId: 'woonkamer', satellites: ['woonkamer-ledfx'] } as never],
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

type Output = Record<string, unknown> & {
  setVolume(level: number): void;
  dispose(): Promise<void>;
};

/** A satellite session that finished its handshake long ago, as node-sendspin holds it. */
function satelliteSession(commands: unknown[]): SendspinSession {
  return {
    getClientId: () => 'woonkamer-ledfx',
    getRoles: () => [Roles.PLAYER],
    getLastGoodbyeReason: () => null,
    getPlayerSupportedCommands: () => ['volume', 'mute', 'set_output_delay'],
    sendServerCommand: (command: unknown) => commands.push(command),
  } as unknown as SendspinSession;
}

/** Build the zone's sendspin output; node-sendspin never calls `onIdentified` twice for a session. */
function build(): { output: Output; hooks: Map<string, SendspinSessionHooks> } {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const hooks = new Map<string, SendspinSessionHooks>();
  ports.sendspinHooks = {
    register: (clientId, clientHooks) => {
      hooks.set(clientId, clientHooks);
      return () => hooks.delete(clientId);
    },
  };
  const output = buildZoneOutputs(makeZone(), ports).find((o) => o.type === 'sendspin') as unknown as Output;
  return { output, hooks };
}

test('#520: a satellite that was already connected is taken up again when its output is rebuilt', async () => {
  const commands: unknown[] = [];
  const core = stubCore(new Map([['woonkamer-ledfx', satelliteSession(commands)]]));
  try {
    const first = build();
    await first.output.dispose();
    const { output } = build();
    await Promise.resolve();

    const satellite = (output.satellites as Array<{ isConnected(): boolean }>)[0]!;
    assert.equal(satellite.isConnected(), true, 'the live session belongs to the new output');
    output.setVolume(40);
    assert.ok(commands.includes(PlayerCommand.VOLUME), 'the zone volume reaches it');
    await output.dispose();
  } finally {
    core.restore();
  }
});

test('#520: a satellite taken up while the zone plays is sent the stream', async () => {
  const commands: unknown[] = [];
  const core = stubCore(new Map([['woonkamer-ledfx', satelliteSession(commands)]]));
  try {
    const { output } = build();
    // The zone already plays when the satellite is picked up, on the next tick.
    output.playbackState = 'playing';
    output.isOwner = () => true;
    output.activeOutputFormat = { codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 };
    await Promise.resolve();

    assert.ok(core.calls.some(([name, id]) => name === 'sendStreamStart' && id === 'woonkamer-ledfx'));
    await output.dispose();
  } finally {
    core.restore();
  }
});

test('#520: a satellite is not taken up by an output disposed before the next tick', async () => {
  const commands: unknown[] = [];
  const core = stubCore(new Map([['woonkamer-ledfx', satelliteSession(commands)]]));
  try {
    const { output } = build();
    await output.dispose();
    await Promise.resolve();

    const satellite = (output.satellites as Array<{ isConnected(): boolean }>)[0]!;
    assert.equal(satellite.isConnected(), false);
  } finally {
    core.restore();
  }
});
