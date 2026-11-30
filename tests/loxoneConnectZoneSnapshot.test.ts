import assert from 'node:assert/strict';
import { test } from './testHarness';
import { LoxoneHttpService } from '../src/adapters/loxone/http/loxoneHttpService';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import type { ZoneState } from '../src/domain/zones/zoneState';

// The app works out a zone tile's playing state from the first state it gets, and only again on a
// state that differs. Sent before the app had authenticated, while the server was still
// "initializing" to it, a playing radio's tile stayed off until the next change (#469).

function service() {
  const zones = [{ id: 7, name: 'Living', mode: 'play', volume: 30, power: 'on' } as unknown as ZoneState];
  return new LoxoneHttpService({ servers: [] } as any, {
    host: 'localhost',
    processor: { execute: async () => '{"ok":true}' } as any,
    connectionRegistry: { registerConnection: () => {}, unregisterConnection: () => {} } as any,
    serverHeartbeat: { emit: () => {}, addMiniserver: () => {} } as any,
    notifier: { projectForLoxone: (state: ZoneState) => ({ playerid: state.id, mode: state.mode }) } as any,
    zoneManager: { getAllZoneStates: () => zones } as unknown as ZoneManagerFacade,
    groups: { getGroupSyncPayload: () => [] } as any,
    configPort: {} as any,
  });
}

function connect(svc: LoxoneHttpService, name: 'appHttp' | 'msHttp') {
  const sent: string[] = [];
  const handlers: Record<string, Array<(arg?: unknown) => unknown>> = {};
  const connection = {
    connected: true,
    sendUTF: (data: string) => void sent.push(data),
    on: (event: string, handler: (arg?: unknown) => unknown) => void (handlers[event] ??= []).push(handler),
    socket: { remoteAddress: '127.0.0.1' },
  };
  (svc as any).handleWebSocket({ name, port: 0, identification: 'LWSS V 16.0 | ~API:1.6~' }, connection);
  const zoneFrames = () => sent.filter((frame) => frame.includes('audio_event'));
  const say = async (command: string) => {
    for (const handler of handlers.message ?? []) await handler({ type: 'utf8', utf8Data: command });
  };
  const close = () => (handlers.close ?? []).forEach((handler) => handler());
  return { zoneFrames, say, close };
}

test('the app gets the zones once its authentication is answered, not before (#469)', async () => {
  const svc = service();
  const app = connect(svc, 'appHttp');
  assert.equal(app.zoneFrames().length, 0, 'nothing while it is still initializing');
  await app.say('secure/hello/abc/def');
  assert.equal(app.zoneFrames().length, 0);
  await app.say('secure/authenticate/token123');
  assert.equal(app.zoneFrames().length, 1);
  await app.say('secure/authenticate/token123');
  assert.equal(app.zoneFrames().length, 1, 'once');
  assert.equal((svc as any).awaitingAuthentication.size, 0, 'and nothing left waiting');
});

test('the Miniserver still gets the zones on connect, and a closed app connection leaves nothing behind', () => {
  const svc = service();
  assert.equal(connect(svc, 'msHttp').zoneFrames().length, 1);
  const app = connect(svc, 'appHttp');
  app.close();
  assert.equal((svc as any).awaitingAuthentication.size, 0);
});
