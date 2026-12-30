import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { Roles, sendspinCore, type SendspinSession, type SendspinSessionHooks } from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { buildTransportsRoutes, type TransportsHandlerDeps } from '../src/adapters/http/adminApi/transports/transportsHandlers';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import { SendspinClientConnector } from '../src/adapters/outputs/sendspin/sendspinClientConnector';
import type { ZoneConfig } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { MdnsPort } from '../src/ports/MdnsPort';

/*
 * A player that is announced and configured as `living-room` and reports its MAC as its id (#520).
 * The connector and the outputs are real, the player is a socket that says its id.
 */
const NAME = 'living-room';
const MAC = '02:00:00:00:00:01';

const CORE_METHODS = [
  'handleConnection', 'getSessionByClientId', 'getSessionBySocket', 'getPairingRequired', 'listClients',
  'getVisualizerSupport', 'sendStreamStart', 'sendStreamEnd', 'endPlaybackStreams', 'sendStreamClear',
  'sendPcmFrameToClient', 'setClientPlaybackState', 'setClientMetadata', 'setPlaybackActive', 'clearLeadStats',
] as const;

async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

async function setup() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  let dials = 0;
  server.on('connection', (ws) => {
    dials += 1;
    ws.send(JSON.stringify({ type: 'client/hello', payload: { client_id: MAC } }));
  });

  const session = {
    getClientId: () => MAC,
    getRoles: () => [Roles.PLAYER],
    getNegotiatedRoles: () => ['player@v1'],
    getSourceSupport: () => null,
    getLastGoodbyeReason: () => null,
    getPairingRequired: () => null,
    getPlayerSupportedCommands: () => ['volume'],
    getStreamFormat: () => ({ codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 }),
    sendServerCommand: () => {},
  } as unknown as SendspinSession;
  let connected = false;
  const core = sendspinCore as unknown as Record<string, unknown>;
  const saved = CORE_METHODS.map((name) => [name, Object.getOwnPropertyDescriptor(core, name)] as const);
  for (const name of CORE_METHODS) core[name] = () => undefined;
  core.getSessionByClientId = (id: string) => (connected && id === MAC ? session : null);
  core.getSessionBySocket = () => null;
  core.getPairingRequired = () => null;
  core.listClients = () => (connected ? [{ clientId: MAC, name: 'Living Room', remote: '127.0.0.1', roles: ['player@v1'] }] : []);

  const record = { name: NAME, host: '127.0.0.1', port, txt: {} };
  const mdns = {
    browse: (_options: unknown, onService: (service: unknown) => void) => {
      onService({ ...record });
      return { stop: () => {} };
    },
    publish: () => ({ stop: () => {} }),
    shutdown: () => {},
  } as unknown as MdnsPort;
  const connector = new SendspinClientConnector(mdns);

  const ports = makeOutputPortsFake({} as ConfigPort);
  ports.sendspinConnector = connector;
  const hooks = new Map<string, Set<SendspinSessionHooks>>();
  ports.sendspinHooks = {
    register: (clientId, clientHooks) => {
      const set = hooks.get(clientId) ?? new Set();
      hooks.set(clientId, set.add(clientHooks));
      return () => set.delete(clientHooks);
    },
  };
  const playing = { state: 'playing', source: 'test', playbackSource: { kind: 'url', url: 'http://example.invalid/a.flac' }, metadata: {} };
  ports.audioManager = { ...ports.audioManager, getSession: () => playing } as never;
  ports.zoneManager = { ...ports.zoneManager, getZoneState: () => ({ volume: 25 }), handleCommand: () => {} } as never;

  return {
    connector,
    mdns,
    dials: () => dials,
    /** The room's Sendspin output; stream starts to a player that is there are counted. */
    build: (transport: Record<string, unknown> = { clientId: NAME }) => {
      const zone = {
        id: 2, name: 'Living room', sourceMac: '00:11:22:33:44:02', transports: [{ id: 'sendspin', ...transport }],
        volumes: { default: 30, alarm: 50, fire: 50, bell: 50, buzzer: 50, tts: 50, volstep: 2, fading: 0, maxVolume: 100 },
        inputs: { airplay: { enabled: false }, spotify: { enabled: false }, musicassistant: { enabled: false }, lineIn: { enabled: false } },
      } as unknown as ZoneConfig;
      const output = buildZoneOutputs(zone, ports).find((o) => o.type === 'sendspin') as unknown as Record<string, any>;
      output.starts = 0;
      output.startStream = async () => {
        if (output.clientConnected) output.starts += 1;
      };
      return output;
    },
    /** The player answers the dial and its handshake finishes. */
    identify: async () => {
      await until(() => connector.resolveClientId(NAME) === MAC, 'the player says its id');
      connected = true;
      for (const listener of [...(hooks.get(MAC) ?? [])]) listener.onIdentified?.(session, null as never);
      await settle();
    },
    hangUp: async () => {
      connected = false;
      for (const client of server.clients) client.terminate();
      await settle();
    },
    close: async () => {
      for (const [name, had] of saved) {
        if (had) Object.defineProperty(core, name, had);
        else delete core[name];
      }
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('#520: a player that reports another id than the configured one plays on through a rebuilt output', async () => {
  const env = await setup();
  try {
    const first = env.build();
    await env.identify();
    assert.equal(first.starts, 1);
    await first.dispose();

    for (const round of ['once', 'and once more']) {
      const rebuilt = env.build();
      await settle();
      assert.equal(rebuilt.clientConnected, true, `taken up ${round}`);
      assert.equal(rebuilt.activeClientId(), MAC);
      assert.equal(rebuilt.starts, 1, `the music starts ${round}`);
      await rebuilt.dispose();
    }
    assert.equal(env.dials(), 1, 'its socket stayed open all along');
  } finally {
    await env.close();
  }
});

test('#520: a satellite that reports another id than the configured one is taken up by a rebuilt output', async () => {
  const env = await setup();
  try {
    const transport = { clientId: 'elsewhere', satellites: [NAME] };
    const first = env.build(transport);
    await env.identify();
    assert.equal(first.satellites[0].isConnected(), true);
    await first.dispose();

    const rebuilt = env.build(transport);
    await settle();
    assert.equal(rebuilt.satellites[0].isConnected(), true);
    await rebuilt.dispose();
  } finally {
    await env.close();
  }
});

test('the id a player reported is forgotten with its socket once no room has the player', async () => {
  const env = await setup();
  try {
    const output = env.build();
    await env.identify();
    await output.dispose();
    assert.equal(env.connector.resolveClientId(NAME), MAC);
    assert.equal(env.connector.configuredIdFor(MAC), null, 'no room has it under that id now');
    await env.hangUp();
    assert.equal(env.connector.resolveClientId(NAME), NAME);
  } finally {
    await env.close();
  }
});

test('#520: a player that reports another id than it is announced by is listed once, as its room has it', async () => {
  const env = await setup();
  try {
    const answers: any[] = [];
    const routes = buildTransportsRoutes({
      log: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
      mdns: env.mdns,
      sendspinConnector: env.connector,
      sendJson: (_res: ServerResponse, _status: number, body: unknown) => answers.push(body),
    } as unknown as TransportsHandlerDeps);
    const ask = async (query: string): Promise<string[]> => {
      const path = '/transports/sendspin/clients';
      const route = routes.find((entry) => entry.pattern.test(path))!;
      await route.handler({ url: path + query } as IncomingMessage, {} as ServerResponse, path.match(route.pattern)!, path);
      return answers.pop().clients.map((client: { clientId: string }) => client.clientId);
    };
    const output = env.build();
    await env.identify();
    assert.deepEqual(await ask('?mdnsTimeoutMs=250'), [NAME]);
    assert.deepEqual(await ask('?role=player@v1'), [NAME]);

    await output.dispose();
    assert.deepEqual(await ask('?mdnsTimeoutMs=250'), [MAC], 'no room has it: its own id, and still once');
  } finally {
    await env.close();
  }
});
