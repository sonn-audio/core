import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { test } from './testHarness';
import { homeAssistantUrl, HomeAssistantService } from '../src/adapters/homeassistant/homeAssistantService';
import { buildConfigRoutes, defaultConfig, defaultZoneVolumes } from '../src/adapters/http/adminApi/config/configHandlers';
import { buildHomeAssistantRoutes } from '../src/adapters/http/adminApi/homeassistant/homeAssistantHandlers';
import type { AudioServerConfig, ZoneConfig } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { MdnsPort, MdnsServiceRecord } from '../src/ports/MdnsPort';

/** As much of Home Assistant as the integration talks to: the sign-in, its areas and their event. */
class FakeHomeAssistant {
  public areas = [
    { area_id: 'kitchen', name: 'Kitchen' },
    { area_id: 'living', name: 'Living room' },
    { area_id: 'meter', name: 'Meter cupboard' },
  ];
  public tokens = new Set(['lasting']);
  public revoked: string[] = [];
  public exchanged: Record<string, string> = {};
  public hacs = true;
  public market: { warning_accepted: boolean; github_connected: boolean } | null = null;
  public listed = false;
  public installed = false;
  /** Found only by a start after it was installed. */
  public integration = false;
  public entries: Array<{ entry_id: string }> = [];
  public devices: Array<{ id?: string; area_id?: string | null; identifiers: string[][] }> = [];
  private deviceEvents: number | null = null;
  public offered: unknown[] = [];
  public reaches: string[] = ['127.0.0.1'];
  private readonly sockets = new Map<WebSocket, number | null>();
  private readonly server: Server;
  private readonly wss: WebSocketServer;

  private constructor() {
    this.server = createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => (text += String(chunk)));
      req.on('end', () => {
        if (req.url?.startsWith('/api/config/config_entries/flow')) {
          res.end(JSON.stringify(req.headers.authorization === 'Bearer lasting' ? this.flow(req.url, text) : {}));
          return;
        }
        const form = Object.fromEntries(new URLSearchParams(text));
        if (req.url === '/auth/providers') {
          res.end('{"providers":[]}');
          return;
        }
        if (req.url === '/auth/revoke') {
          this.revoked.push(form.token ?? '');
          res.end();
          return;
        }
        this.exchanged = form;
        const good = form.code === 'good';
        if (good) this.tokens.add('short');
        res.writeHead(good ? 200 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(good ? { access_token: 'short', refresh_token: 'refresh' } : { error: 'invalid_request' }));
      });
    });
    this.wss = new WebSocketServer({ server: this.server, path: '/api/websocket' });
    this.wss.on('connection', (socket) => {
      socket.send(JSON.stringify({ type: 'auth_required' }));
      socket.on('message', (raw) => this.answer(socket, JSON.parse(String(raw)) as Record<string, any>));
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  public static async open(): Promise<FakeHomeAssistant> {
    const fake = new FakeHomeAssistant();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
    return fake;
  }

  public get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  public changed(): void {
    for (const [socket, id] of this.sockets) if (id !== null) socket.send(JSON.stringify({ id, type: 'event', event: {} }));
  }

  public deviceMade(device: { id: string; area_id: string | null; identifiers: string[][] }): void {
    this.devices.push(device);
    for (const socket of this.sockets.keys()) socket.send(JSON.stringify({ id: this.deviceEvents, type: 'event', event: { data: { action: 'create' } } }));
  }

  public async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private flow(path: string, text: string): unknown {
    const body = JSON.parse(text || '{}') as { host?: string };
    if (!path.endsWith('/f1')) return { type: 'form', flow_id: 'f1' };
    this.offered.push(body);
    if (!this.reaches.includes(body.host ?? '')) return { type: 'form', flow_id: 'f1', errors: { base: 'cannot_connect' } };
    this.entries.push({ entry_id: 'e1' });
    return { type: 'create_entry', result: { entry_id: 'e1' } };
  }

  private answer(socket: WebSocket, message: Record<string, any>): void {
    if (message.type === 'auth') {
      const ok = this.tokens.has(message.access_token);
      if (ok) this.sockets.set(socket, null);
      socket.send(JSON.stringify({ type: ok ? 'auth_ok' : 'auth_invalid' }));
      return;
    }
    let result: unknown = null;
    const refuse = (code: string): void => socket.send(JSON.stringify({ id: message.id, type: 'result', success: false, error: { code, message: code } }));
    if (message.type === 'manifest/get' && !this.integration) return refuse('not_found');
    if (String(message.type).startsWith('hacs/') && !this.hacs) return refuse('unknown_command');
    if (String(message.type).startsWith('marketplace/')) {
      if (!this.market) return refuse('unknown_command');
      if (message.type === 'marketplace/info') result = { disabled_reason: null, ...this.market };
      if (message.type === 'marketplace/repositories/add') this.listed = true;
      if (message.type === 'marketplace/repositories/list') result = this.listed ? [{ id: '7', full_name: 'sonn-audio/sonn-ha', installed: this.installed, can_install: true }] : [];
      if (message.type === 'marketplace/repository/install') this.installed = this.integration = true;
    }
    if (message.type === 'manifest/get') result = { domain: 'sonn' };
    if (message.type === 'hacs/info') result = { disabled_reason: null };
    if (message.type === 'hacs/repositories/add') this.listed = true;
    if (message.type === 'hacs/repositories/list') result = this.listed ? [{ id: '7', full_name: 'sonn-audio/sonn-ha', installed: this.installed, can_download: true }] : [];
    if (message.type === 'hacs/repository/download') this.installed = message.repository === '7';
    if (message.type === 'config_entries/get') result = this.entries;
    if (message.type === 'config/device_registry/list') result = this.devices;
    if (message.type === 'call_service' && message.service === 'restart') {
      this.integration = this.installed;
      socket.terminate();
      return;
    }
    if (message.type === 'config/area_registry/list') result = this.areas;
    if (message.type === 'get_config') result = { location_name: 'Home' };
    if (message.event_type === 'area_registry_updated') this.sockets.set(socket, message.id);
    if (message.event_type === 'device_registry_updated') this.deviceEvents = message.id;
    if (message.type === 'config/device_registry/update') {
      const device = this.devices.find((entry) => entry.id === message.device_id);
      if (device) device.area_id = message.area_id;
    }
    if (message.type === 'auth/long_lived_access_token') result = 'lasting';
    socket.send(JSON.stringify({ id: message.id, type: 'result', success: true, result }));
  }
}

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw new Error('did not come about');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function setup(zones: Partial<ZoneConfig>[] = [], integrated?: { url: string; token?: string }) {
  const cfg: AudioServerConfig = { ...defaultConfig(), zones: zones as ZoneConfig[] };
  if (integrated) cfg.system.homeAssistant = { enabled: true, url: integrated.url, token: integrated.token ?? 'lasting' };
  const config = {
    getConfig: () => cfg,
    updateConfig: async (mutate: (c: AudioServerConfig) => void) => {
      mutate(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
  const loaded: number[][] = [];
  const renamed: Array<[number, string]> = [];
  let announce: (service: MdnsServiceRecord) => void = () => undefined;
  const service = new HomeAssistantService({
    config,
    zones: {
      replaceAll: async (list: ZoneConfig[]) => void loaded.push(list.map((zone) => zone.id)),
      replaceZones: async () => undefined,
      renameZone: (id: number, name: string) => void renamed.push([id, name]),
    } as never,
    mdns: {
      browse: (_options: unknown, onService: typeof announce) => {
        announce = onService;
        return { stop: () => undefined };
      },
    } as unknown as MdnsPort,
    defaultVolumes: defaultZoneVolumes,
    httpPort: 7090,
  });
  return { cfg, config, service, loaded, renamed, announce: (record: MdnsServiceRecord) => announce(record) };
}

async function withHome(run: (home: FakeHomeAssistant) => Promise<void>): Promise<void> {
  const home = await FakeHomeAssistant.open();
  try {
    await run(home);
  } finally {
    await home.close();
  }
}

test('home assistant: an address may be typed short, and only an address is taken', () => {
  assert.equal(homeAssistantUrl('192.168.1.5'), 'http://192.168.1.5:8123');
  assert.equal(homeAssistantUrl('http://ha.local:8123/lovelace'), 'http://ha.local:8123');
  assert.equal(homeAssistantUrl('https://ha.example.org'), 'https://ha.example.org');
  assert.equal(homeAssistantUrl('file:///etc/passwd'), null);
  assert.equal(homeAssistantUrl(' '), null);
});

test('home assistant: one on the network is offered at the address it gives for the house', () => {
  const { service, announce } = setup();
  service.start();
  announce({ name: 'Thuis', port: 8123, addresses: ['10.0.0.9'], txt: { internal_url: 'http://192.168.1.198:8123' } });
  announce({ name: 'Other', port: 8123, addresses: ['10.0.0.8'], txt: {} });
  assert.deepEqual(service.status().found, [
    { name: 'Thuis', url: 'http://192.168.1.198:8123' },
    { name: 'Other', url: 'http://10.0.0.8:8123' },
  ]);
  service.stop();
});

test('home assistant: the sign-in there ends in a lasting token and a connection', () =>
  withHome(async (home) => {
    const { service, cfg } = setup();
    const authorize = new URL(service.beginSignIn(home.url, 'http://sonn.local:7090/ui/', true) ?? '');
    assert.equal(authorize.origin, home.url);
    assert.equal(authorize.searchParams.get('client_id'), 'http://sonn.local:7090/');
    assert.equal(authorize.searchParams.get('redirect_uri'), 'http://sonn.local:7090/ui/');
    await service.finishSignIn('good', authorize.searchParams.get('state') ?? '');
    assert.equal(home.exchanged.client_id, 'http://sonn.local:7090/');
    assert.deepEqual(home.revoked, ['refresh']);
    assert.equal(cfg.system.homeAssistant?.token, 'lasting');
    assert.equal(cfg.system.homeAssistant?.name, 'Home');
    const status = service.status();
    assert.equal(status.connected, true);
    assert.deepEqual(status.areas.map((area) => area.name), ['Kitchen', 'Living room', 'Meter cupboard']);
    assert.ok(!JSON.stringify(status).includes('lasting'));
    service.stop();
  }));

test('home assistant: a sign-in that was not begun here is refused, and one is used once', () =>
  withHome(async (home) => {
    const { service, cfg } = setup();
    const state = new URL(service.beginSignIn(home.url, 'http://sonn.local:7090/ui/', true) ?? '').searchParams.get('state') ?? '';
    await assert.rejects(service.finishSignIn('good', 'made-up'));
    await assert.rejects(service.finishSignIn('good', state));
    assert.equal(cfg.system.homeAssistant, undefined);
    service.stop();
  }));

test('home assistant: the areas chosen are the rooms, and a room of the same name is taken over', () =>
  withHome(async (home) => {
    const output = { id: 'sonos', host: '10.0.0.4' };
    const { service, cfg, loaded } = setup([{ id: 4, name: 'kitchen', output }, { id: 5, name: 'Shed' }], home);
    service.start();
    await until(() => service.status().connected);
    assert.deepEqual(service.status().elsewhere, [4, 5]);
    assert.equal(await service.chooseAreas(['kitchen', 'living']), 'ok');
    assert.deepEqual(cfg.zones.map((zone) => [zone.id, zone.name, zone.homeAssistantArea]), [
      [4, 'Kitchen', 'kitchen'],
      [5, 'Shed', undefined],
      [1, 'Living room', 'living'],
    ]);
    assert.deepEqual(cfg.zones[0]?.output, output);
    assert.deepEqual(loaded, [[4, 5, 1]]);
    assert.equal(await service.chooseAreas(['living']), 'ok');
    assert.deepEqual(cfg.zones.map((zone) => zone.id), [5, 1]);
    assert.equal(await service.chooseAreas(['nowhere']), 'unknown-area');
    service.stop();
  }));

test('home assistant: more areas than rooms fit changes nothing', () =>
  withHome(async (home) => {
    home.areas = Array.from({ length: 25 }, (_, n) => ({ area_id: `a${n}`, name: `Area ${n}` }));
    const { service, cfg } = setup([], home);
    service.start();
    await until(() => service.status().connected);
    assert.equal(await service.chooseAreas(home.areas.map((area) => area.area_id)), 'zone-limit-reached');
    assert.equal(cfg.zones.length, 0);
    service.stop();
  }));

test('home assistant: a name follows the area, and an area that goes leaves its room', () =>
  withHome(async (home) => {
    const { service, cfg, renamed } = setup([{ id: 1, name: 'Kitchen', homeAssistantArea: 'kitchen' }], home);
    service.start();
    await until(() => service.status().connected);
    home.areas[0]!.name = 'Cookery';
    home.changed();
    await until(() => renamed.length === 1);
    assert.deepEqual(renamed, [[1, 'Cookery']]);
    assert.equal(cfg.zones[0]?.name, 'Cookery');
    assert.equal(service.mayRemove(1), false);
    home.areas = home.areas.slice(1);
    home.changed();
    await until(() => service.mayRemove(1));
    assert.equal(cfg.zones.length, 1);
    service.stop();
  }));

test('home assistant: a token taken back is said, and no room looks removed for it', () =>
  withHome(async (home) => {
    home.tokens.clear();
    const { service } = setup([{ id: 1, name: 'Kitchen', homeAssistantArea: 'kitchen' }], home);
    service.start();
    await until(() => service.status().problem !== null);
    assert.equal(service.status().problem, 'signed-out');
    assert.equal(service.mayRemove(1), false);
    service.stop();
  }));

function ask(routes: ReturnType<typeof buildHomeAssistantRoutes>, method: string, path: string) {
  const route = routes.find((entry) => (entry.method ?? method) === method && entry.pattern.test(path));
  assert.ok(route, `${method} ${path}`);
  return route.handler({} as never, { writableEnded: false } as never, path.match(route.pattern) as RegExpMatchArray, path);
}

test('home assistant: while it decides, a room is not made, renamed or removed here', async () => {
  const { cfg, config } = setup([{ id: 1, name: 'Kitchen', homeAssistantArea: 'kitchen' }], { url: 'http://10.0.0.1:8123' });
  let answer: { status: number; body: unknown } | null = null;
  let body: unknown = { name: 'Attic' };
  const routes = buildConfigRoutes({
    configPort: config,
    homeAssistant: { mayRemove: () => false, reload: () => undefined },
    zoneManager: { replaceAll: async () => undefined, replaceZones: async () => undefined },
    readJsonBody: async () => body,
    sendJson: (_res: unknown, status: number, said: unknown) => void (answer = { status, body: said }),
  } as never);
  await ask(routes, 'POST', '/config/zones/create');
  assert.deepEqual(answer, { status: 409, body: { error: 'home-assistant-managed' } });
  await ask(routes, 'DELETE', '/config/zones/1');
  assert.deepEqual(answer, { status: 409, body: { error: 'home-assistant-managed' } });
  body = { zones: [{ id: 1, name: 'Mine' }] };
  await ask(routes, 'POST', '/config/zones');
  assert.equal(cfg.zones[0]?.name, 'Kitchen');
});

test('home assistant: the token is in no export, and stays when the export is put back', async () => {
  const { cfg, config } = setup([], { url: 'http://10.0.0.1:8123', token: 'secret-token' });
  let answer: any = null;
  let body: unknown = null;
  let reloaded = 0;
  const routes = buildConfigRoutes({
    configPort: config,
    log: { info: () => undefined, warn: () => undefined },
    homeAssistant: { mayRemove: () => false, reload: () => void (reloaded += 1) },
    zoneManager: { replaceAll: async () => undefined },
    readJsonBody: async () => body,
    sendJson: (_res: unknown, _status: number, said: unknown) => void (answer = said),
  } as never);
  await ask(routes, 'GET', '/config');
  assert.ok(!JSON.stringify(answer).includes('secret-token'));
  assert.equal(cfg.system.homeAssistant?.token, 'secret-token');
  const exported = JSON.stringify(answer.config);
  body = JSON.parse(exported);
  await ask(routes, 'POST', '/config/import');
  assert.equal(cfg.system.homeAssistant?.token, 'secret-token');
  body = JSON.parse(exported.replace('10.0.0.1', '10.0.0.2'));
  await ask(routes, 'POST', '/config/import');
  assert.equal(cfg.system.homeAssistant?.token, '');
  assert.equal(reloaded, 2);
});

test('home assistant: with the Miniserver deciding, no sign-in for rooms is begun', async () => {
  const { cfg, config } = setup();
  cfg.system.audioserver.loxoneEnabled = true;
  let answer: { status: number; body: unknown } | null = null;
  const routes = buildHomeAssistantRoutes({
    configPort: config,
    homeAssistant: { beginSignIn: () => assert.fail('begun') } as never,
    readJsonBody: async () => ({ url: 'http://10.0.0.1:8123', returnTo: 'http://sonn/ui/' }),
    sendJson: (_res, status, said) => void (answer = { status, body: said }),
  });
  await ask(routes, 'POST', '/homeassistant/connect');
  assert.deepEqual(answer, { status: 409, body: { error: 'loxone-managed' } });
});

test('home assistant: the browser is only sent to an address that answers', () =>
  withHome(async (home) => {
    const { service, config } = setup();
    let url = home.url;
    let answer: { status: number; body: any } = { status: 0, body: null };
    const routes = buildHomeAssistantRoutes({
      configPort: config,
      homeAssistant: service,
      readJsonBody: async () => ({ url, returnTo: 'http://sonn/ui/' }),
      sendJson: (_res, status, said) => void (answer = { status, body: said }),
    });
    await ask(routes, 'POST', '/homeassistant/connect');
    assert.equal(answer.status, 200);
    assert.ok(answer.body.authorize.startsWith(home.url));
    url = 'http://127.0.0.1:9';
    await ask(routes, 'POST', '/homeassistant/connect');
    assert.deepEqual(answer, { status: 502, body: { error: 'home-assistant-unreachable' } });
  }));

test('home assistant: the rooms become players there, a restart in between', () =>
  withHome(async (home) => {
    const { service, cfg } = setup([{ id: 1, name: 'Kitchen', homeAssistantArea: 'kitchen' }], home);
    cfg.system.audioserver.ip = '10.9.9.9';
    service.start();
    await until(() => service.status().connected);
    assert.deepEqual(await service.players(), { step: 'install', working: false });
    // A page that is behind takes no step it does not show.
    await service.takePlayersStep('restart');
    assert.equal(home.installed, false);
    await service.takePlayersStep('install');
    assert.equal((await service.players()).step, 'restart');
    await service.takePlayersStep('restart');
    assert.equal((await service.players()).step, 'restarting');
    await until(() => home.entries.length === 1);
    await until(() => service.status().connected);
    assert.deepEqual(home.offered, [
      { host: '10.9.9.9', port: 7090 },
      { host: '127.0.0.1', port: 7090 },
    ]);
    assert.equal((await service.players()).step, 'added');
    service.stop();
  }));

test('home assistant: its Marketplace needs no restart, but what it asks its owner is not agreed to from here', () =>
  withHome(async (home) => {
    home.market = { warning_accepted: false, github_connected: false };
    const { service } = setup([], home);
    service.start();
    await until(() => service.status().connected);
    assert.equal((await service.players()).step, 'prepare');
    await service.takePlayersStep('install');
    assert.equal(home.installed, false);
    home.market = { warning_accepted: true, github_connected: true };
    assert.equal((await service.players()).step, 'install');
    await service.takePlayersStep('install');
    assert.equal((await service.players()).step, 'added');
    service.stop();
  }));

test('home assistant: a player there goes to the area its room is, unless it was put somewhere', () =>
  withHome(async (home) => {
    const { service, cfg } = setup([{ id: 1, name: 'Kitchen', homeAssistantArea: 'kitchen' }, { id: 2, name: 'Living room', homeAssistantArea: 'living' }, { id: 3, name: 'Shed' }], home);
    cfg.system.audioserver.macId = '504F94FF0001';
    home.devices = [
      { id: 'a', area_id: null, identifiers: [['sonn', '504F94FF0001_1']] },
      { id: 'b', area_id: 'meter', identifiers: [['sonn', '504F94FF0001_2']] },
      { id: 'c', area_id: null, identifiers: [['sonn', '504F94FF0002_1']] },
      { id: 'd', area_id: null, identifiers: [['sonn', '504F94FF0001_3']] },
    ];
    service.start();
    await until(() => home.devices[0]?.area_id === 'kitchen');
    cfg.zones.push({ id: 4, name: 'Meter cupboard', homeAssistantArea: 'meter' } as ZoneConfig);
    home.deviceMade({ id: 'e', area_id: null, identifiers: [['sonn', '504F94FF0001_4']] });
    await until(() => home.devices[4]?.area_id === 'meter');
    assert.deepEqual(home.devices.map((device) => device.area_id), ['kitchen', 'meter', null, null, 'meter']);
    service.stop();
  }));

test('home assistant: after a sign-in the rooms become players there by themselves, once', () =>
  withHome(async (home) => {
    home.market = { warning_accepted: true, github_connected: true };
    const { service, cfg } = setup();
    const signIn = async (rooms: boolean): Promise<void> => {
      const state = new URL(service.beginSignIn(home.url, 'http://sonn.local:7090/ui/', rooms) ?? '').searchParams.get('state') ?? '';
      await service.finishSignIn('good', state);
    };
    await signIn(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(home.installed, false);
    await service.chooseAreas(['kitchen']);
    assert.equal((await service.players()).working, true);
    await until(() => home.entries.length === 1 && cfg.system.homeAssistant?.playersPending === undefined);
    // Taken out there: a new connection does not bring it back.
    home.entries = [];
    service.reload();
    await until(() => service.status().connected);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(home.entries.length, 0);
    service.stop();
  }));

test('home assistant: beside Loxone the rooms are players there, in the area of their name, and nothing else', () =>
  withHome(async (home) => {
    const { service, cfg, renamed } = setup([{ id: 1, name: 'KITCHEN' }]);
    cfg.system.audioserver.macId = '504F94FF0001';
    cfg.system.audioserver.loxoneEnabled = true;
    home.integration = true;
    const state = new URL(service.beginSignIn(home.url, 'http://sonn.local:7090/ui/', false) ?? '').searchParams.get('state') ?? '';
    await service.finishSignIn('good', state);
    await until(() => home.entries.length === 1);
    home.deviceMade({ id: 'a', area_id: null, identifiers: [['sonn', '504F94FF0001_1']] });
    await until(() => home.devices[0]?.area_id === 'kitchen');
    const status = service.status();
    assert.equal(status.connected, true);
    assert.equal(status.suppliesRooms, false);
    assert.deepEqual(status.elsewhere, []);
    assert.equal(await service.chooseAreas(['living']), 'not-connected');
    assert.deepEqual(renamed, []);
    // Loxone left, its areas can be the rooms without signing in again; and no longer, on the same connection.
    cfg.system.audioserver.loxoneEnabled = false;
    assert.equal(await service.supplyRooms(true), true);
    assert.equal(await service.chooseAreas(['kitchen']), 'ok');
    assert.equal(cfg.zones[0]?.homeAssistantArea, 'kitchen');
    await service.supplyRooms(false);
    assert.equal(service.status().connected, true);
    assert.equal(service.status().suppliesRooms, false);
    service.stop();
  }));

test('home assistant: another Sonn added there is not this one, and without HACS it is done by hand', () =>
  withHome(async (home) => {
    const { service, cfg } = setup([], home);
    cfg.system.audioserver.macId = '504F94FF0001';
    home.hacs = false;
    service.start();
    await until(() => service.status().connected);
    assert.equal((await service.players()).step, 'by-hand');
    home.integration = true;
    home.entries = [{ entry_id: 'other' }];
    home.devices = [{ identifiers: [['sonn', '504F94FF0002_1']] }];
    assert.equal((await service.players()).step, 'add');
    home.devices.push({ identifiers: [['sonn', '504F94FF0001_1']] });
    assert.equal((await service.players()).step, 'added');
    home.entries = [];
    home.devices = [];
    home.reaches = [];
    await assert.rejects(service.takePlayersStep('add'), { problem: 'not-reached' });
    service.stop();
  }));
