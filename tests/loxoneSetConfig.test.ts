import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createConfigHandlers } from '../src/adapters/loxone/commands/handlers/configHandlers';
import { excerptAtJsonError } from '../src/adapters/loxone/commands/utils/payload';
import { serializeResult } from '../src/adapters/loxone/commands/responses';
import { LoxoneConfigService } from '../src/adapters/loxone/services/loxoneConfigService';
import {
  buildZoneConfigs,
  extractZonesFromLoxoneConfig,
} from '../src/adapters/loxone/services/loxoneZoneExtractor';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { NotifierPort } from '../src/ports/NotifierPort';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { AudioServerConfig, ZoneConfig } from '../src/domain/config/types';

// The Miniserver's audio/cfg/setconfig, as tobsch traced it on a Miniserver stuck in its handshake:
// the reply went out keyed by the base64 payload (#440), players pushed without a name lost the
// names they had (#441), and every identical push rebuilt all zones, cutting off playback (#441).

const OUR_MAC = '000C29678C56';

function music(players: Array<{ playerid: number; name?: string | null }>): unknown {
  return [
    {
      [OUR_MAC]: {
        master: '504F9411157A',
        players: players.map((p) => ({ uuid: `uuid-${p.playerid}`, playerid: p.playerid, name: p.name, outputs: [] })),
        extensions: [],
      },
    },
  ];
}

function keyOf(result: unknown): string {
  return Object.keys(JSON.parse(serializeResult(result as never)))[0]!;
}

test('setconfig and miniservertime answer under their own names (#440)', async () => {
  const handlers = createConfigHandlers({} as never, {
    notifier: {} as never,
    configService: {
      setRawAudioConfig: async () => 'abcd1234',
      getCurrentConfigInfo: () => ({ crc32: 'abcd1234', extensions: [] }),
    } as never,
    configPort: {} as never,
    contentManager: {} as never,
    spotifyInputService: {} as never,
  });
  const encoded = Buffer.from(JSON.stringify(music([{ playerid: 1, name: 'Kitchen' }]))).toString('base64');
  assert.match(encoded, /^W3si/, 'a payload that starts like a word, which is what fooled the old guess');

  const setconfig = await handlers.setConfig(`audio/cfg/setconfig/${encoded}`);
  assert.equal(keyOf(setconfig), 'setconfig_result');
  assert.deepEqual((setconfig as { payload: unknown }).payload, { crc32: 'abcd1234', extensions: [] });

  const time = await handlers.miniserverTime('audio/cfg/miniservertime/1794746998');
  assert.equal(keyOf(time), 'miniservertime_result');
});

test('a player pushed without a name keeps the name it has (#441)', () => {
  const existing = [
    { id: 1, name: 'Kitchen', output: { type: 'sendspin' }, inputs: {}, volumes: {} },
    { id: 2, name: 'Office', output: null, inputs: {}, volumes: {} },
  ] as unknown as ZoneConfig[];
  const descriptors = extractZonesFromLoxoneConfig(
    music([{ playerid: 1, name: null }, { playerid: 2, name: 'Study' }, { playerid: 3, name: null }]),
    OUR_MAC,
  );
  const zones = buildZoneConfigs(descriptors, existing);

  assert.deepEqual(
    zones.map((z) => [z.id, z.name]),
    [
      [1, 'Kitchen'],
      [2, 'Study'],
      [3, 'Zone 3'],
    ],
    'a known room keeps its name, a real name still wins, only a new room gets a placeholder',
  );
  assert.deepEqual(zones[0]?.output, { type: 'sendspin' });
});

test('the same config pushed again leaves the zones alone (#441)', async () => {
  let rebuilds = 0;
  const cfg = {
    system: { audioserver: { macId: OUR_MAC, extensions: [] }, miniserver: {} },
    rawAudioConfig: { raw: null, rawString: null, crc32: null },
    zones: [],
    groups: { powerGroups: [], audioGroups: [] },
  } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (fn: (c: AudioServerConfig) => unknown) => {
      await fn(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
  const service = new LoxoneConfigService(
    {
      replaceAll: async () => {
        rebuilds += 1;
      },
    } as unknown as ZoneManagerFacade,
    configPort,
    { refreshFromConfig: () => {} } as unknown as ContentManager,
    {} as NotifierPort,
  );
  const push = (raw: unknown) => service.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });

  const first = await push(music([{ playerid: 1, name: 'Kitchen' }]));
  assert.equal(rebuilds, 1);
  assert.ok(first);

  const again = await push(music([{ playerid: 1, name: 'Kitchen' }]));
  assert.equal(rebuilds, 1, 'nothing changed, so nothing is rebuilt');
  assert.equal(again, first, 'and the Miniserver gets the same crc back');

  await push(music([{ playerid: 1, name: 'Kitchen' }, { playerid: 2, name: 'Office' }]));
  assert.equal(rebuilds, 2, 'a changed config still applies');
  assert.equal(cfg.zones.length, 2);

  // When it changed is when the checksum did: not a push of the same, and not a save of ours.
  const long = '2026-01-01T00:00:00.000Z';
  cfg.rawAudioConfig.changedAt = long;
  const stored = JSON.parse(cfg.rawAudioConfig.rawString ?? '');
  await push(stored);
  assert.equal(cfg.rawAudioConfig.changedAt, long);
  cfg.zones = [];
  await push(stored);
  assert.equal(cfg.rawAudioConfig.changedAt, long, 'taken again for its rooms, and still the same config');
  await push(music([{ playerid: 7, name: 'Attic' }]));
  assert.notEqual(cfg.rawAudioConfig.changedAt, long);
});

test('a Miniserver that pairs ends the first run', async () => {
  // A new server connected to Loxone from its welcome has no local account and needs none: its
  // users sign in with their Loxone account. Pairing is the end of its first run.
  const cfg = {
    system: { audioserver: { macId: OUR_MAC, extensions: [], paired: false, loxoneEnabled: true }, miniserver: {} },
    rawAudioConfig: { raw: null, rawString: null, crc32: null },
    zones: [],
    groups: { powerGroups: [], audioGroups: [] },
  } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (fn: (c: AudioServerConfig) => unknown) => {
      await fn(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
  const service = new LoxoneConfigService(
    { replaceAll: async () => {} } as unknown as ZoneManagerFacade,
    configPort,
    { refreshFromConfig: () => {} } as unknown as ContentManager,
    {} as NotifierPort,
  );
  assert.notEqual(cfg.system.audioserver.setupComplete, true, 'a new server is in its first run');

  const raw = music([{ playerid: 1, name: 'Kitchen' }]);
  await service.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });

  assert.equal(cfg.system.audioserver.paired, true);
  assert.equal(cfg.system.audioserver.setupComplete, true, 'and paired, it is past it');
});

test('pairing gives the zone set up before it to the player that came in its place (#473)', () => {
  const existing = [
    { id: 1, name: 'Living', output: { id: 'sonos', type: 'sonos' }, inputs: { airplay: true }, volumes: {} },
  ] as unknown as ZoneConfig[];
  const descriptors = extractZonesFromLoxoneConfig(music([{ playerid: 5, name: 'Living room' }]), OUR_MAC);
  const changes = { dropped: [] as ZoneConfig[], carried: [] as Array<{ from: number; to: number }> };
  const zones = buildZoneConfigs(descriptors, existing, changes);

  assert.deepEqual(zones.map((z) => [z.id, z.name]), [[5, 'Living room']]);
  assert.deepEqual(zones[0]?.output, { id: 'sonos', type: 'sonos' }, 'the output went along');
  assert.deepEqual(zones[0]?.inputs, { airplay: true });
  assert.ok(zones[0]?.sourceSerial, 'the zone now has the Miniserver identity');
  assert.deepEqual(changes.carried, [{ from: 1, to: 5 }]);
  assert.deepEqual(changes.dropped.map((z) => z.id), [1]);
});

test('a player the Miniserver stopped listing is dropped and reported, never carried over', () => {
  const existing = [
    { id: 1, name: 'Kitchen', sourceSerial: OUR_MAC, output: { id: 'sonos' }, inputs: {}, volumes: {} },
    { id: 2, name: 'Office', sourceSerial: OUR_MAC, output: null, inputs: {}, volumes: {} },
  ] as unknown as ZoneConfig[];
  const descriptors = extractZonesFromLoxoneConfig(music([{ playerid: 2, name: 'Office' }, { playerid: 3, name: 'Hall' }]), OUR_MAC);
  const changes = { dropped: [] as ZoneConfig[], carried: [] as Array<{ from: number; to: number }> };
  const zones = buildZoneConfigs(descriptors, existing, changes);

  assert.equal(zones.find((z) => z.id === 3)?.output, null, 'a new player starts without an output');
  assert.deepEqual(changes.dropped.map((z) => z.id), [1]);
  assert.deepEqual(changes.carried, []);
});

test('a config that is not JSON is turned down and nothing is stored (#477)', async () => {
  let stored = 0;
  const handlers = createConfigHandlers({} as never, {
    notifier: {} as never,
    configService: { setRawAudioConfig: async () => void stored++ } as never,
    configPort: {} as never,
    contentManager: {} as never,
    spotifyInputService: {} as never,
  });
  // The start of the Miniserver's payload in #477: a fragment of the server section, then the whole.
  const broken = '[{"AABBCCDDEEFF":{"master":"FFEEDDCCBBAA","ip":80[{"AABBCCDDEEFF":{"master":"FFEEDDCCBBAA"}}]';
  const answer = await handlers.setConfig(`audio/cfg/setconfig/${Buffer.from(broken).toString('base64')}`);
  assert.equal(keyOf(answer), 'setconfig_result');
  assert.deepEqual((answer as { payload: unknown }).payload, { success: false, error: 'invalid-config' });
  assert.equal(stored, 0);
});

test('a config the Miniserver wrote double is taken from its complete part, and nothing else is (#550)', async () => {
  const taken: Array<{ raw: unknown; rawString: string }> = [];
  const handlers = createConfigHandlers({} as never, {
    notifier: {} as never,
    configService: {
      getCurrentConfigInfo: () => ({ crc32: null, extensions: [] }),
      setRawAudioConfig: async (payload: { raw: unknown; rawString: string }) => {
        taken.push(payload);
        return 'abcd1234';
      },
    } as never,
    configPort: {} as never,
    contentManager: {} as never,
    spotifyInputService: {} as never,
  });
  const push = async (text: string): Promise<unknown> => {
    const answer = await handlers.setConfig(`audio/cfg/setconfig/${Buffer.from(text).toString('base64')}`);
    return (answer as { payload: unknown }).payload;
  };
  // A Miniserver Compact: its own Audioserver comes first, and the entry of this one is cut.
  const own = '{"504F9411157A":{"master":"504F9411157A","ip":"localhost","port":80,"name":"Říčany","players":[]}}';
  const cut = `[${own},{"${OUR_MAC}":{"master":"504F9411157A","ip":`;
  const whole = `${cut}"miniserver","port":80,"players":[{"playerid":3}]}}]`;

  assert.deepEqual(await push(`${cut}80${whole}`), { crc32: 'abcd1234', extensions: [] });
  assert.deepEqual(taken, [{ raw: JSON.parse(whole), rawString: `${cut}80${whole}` }], 'the text stays as received');

  const refused = { success: false, error: 'invalid-config' };
  assert.deepEqual(await push(`${cut}80${whole.replace('localhost', 'elsewhere')}`), refused, 'another beginning');
  assert.deepEqual(await push(`${cut}80${whole.slice(0, -2)}`), refused, 'the second part is not whole either');
  assert.equal(taken.length, 1);
});

test('the log shows the text where the config breaks, without serials, uuids or passwords (#550)', () => {
  const reasonOf = (raw: string): string => {
    try {
      JSON.parse(raw);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected broken JSON');
  };
  const whole =
    `[{"${OUR_MAC}":{"master":"504F9411157A","ip":"miniserver","port":80,"pwHash":"s3cr3t",` +
    '"uuid":"1a2b3c4d-0011-2233-445566778899aabb","players":[]}}]';

  // The start of the config, a port, and then the whole config again (#477).
  const doubled = `[{"${OUR_MAC}":{"master":"504F9411157A","ip":80${whole}`;
  const twice = excerptAtJsonError(doubled, reasonOf(doubled));
  assert.equal(
    twice,
    '[{"************":{"master":"************","ip":80[{"************":{"master":"************","ip":"miniserver",',
  );

  const cut = whole.slice(0, whole.indexOf(',"players"'));
  const tail = excerptAtJsonError(cut, reasonOf(cut)) ?? '';
  assert.ok(tail.endsWith(`"uuid":"${'*'.repeat(35)}"`), tail);
  assert.ok(!tail.includes('s3cr3t'), tail);

  assert.equal(excerptAtJsonError('nonsense', 'no place named'), null);
});

test('an extension the project now has is no longer one added here, so deleting it in Loxone removes it (#515)', async () => {
  const first = '000C29678C57';
  const second = '000C29678C58';
  const cfg = {
    system: {
      audioserver: { macId: OUR_MAC, extensions: [], announcedExtensions: [first, second] },
      miniserver: {},
    },
    rawAudioConfig: { raw: null, rawString: null, crc32: null },
    zones: [],
    groups: { powerGroups: [], audioGroups: [] },
  } as unknown as AudioServerConfig;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (fn: (c: AudioServerConfig) => unknown) => {
      await fn(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
  const service = new LoxoneConfigService(
    { replaceAll: async () => {} } as unknown as ZoneManagerFacade,
    configPort,
    { refreshFromConfig: () => {} } as unknown as ContentManager,
    {} as NotifierPort,
  );
  const raw = [
    {
      [OUR_MAC]: {
        master: '504F9411157A',
        players: [{ uuid: 'uuid-1', playerid: 1, name: 'Kitchen', outputs: [] }],
        extensions: [{ serial: first.toLowerCase(), name: 'Stereo Extension' }],
      },
    },
  ];
  await service.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });

  assert.deepEqual(cfg.system.audioserver.extensions.map((entry) => entry.mac), [first]);
  assert.deepEqual(cfg.system.audioserver.announcedExtensions, [second], 'only the one Loxone lacks is still offered');
});
