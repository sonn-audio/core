import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosOutput } from '../src/adapters/outputs/sonos/sonosOutput';
import {
  enrichWithTopology,
  parseTopology,
  resolveSonosCoordinator,
} from '../src/adapters/outputs/sonos/sonosDiscovery';
import { SonosStateController } from '../src/application/zones/state/SonosStateController';
import { readSonosPort, resolveSonosApi } from '../src/shared/sonos/sonosEndpoint';

// Issue #527: the four zones of a Sonos Amp Multi share one address and differ in their UPnP port.
// With the port dropped, every zone was the first one: picked together in the admin, and played
// together on the speaker. Loopback, so that the S2 API's ports refuse at once.

const HOST = '127.0.0.1';
const udn = (port: number) => `RINCON_00112233445501${port}`;

const member = (port: number, name: string, extra = '') =>
  `<ZoneGroupMember UUID="${udn(port)}" Location="http://${HOST}:${port}/xml/device_description.xml" ZoneName="${name}"${extra}/>`;
const group = (port: number, members: string) =>
  `<ZoneGroup Coordinator="${udn(port)}" ID="${udn(port)}:1">${members}</ZoneGroup>`;

// Zones 1 and 2 on their own; 3 and 4 bonded as a pair, 4 only following.
const ZONE_GROUP_STATE =
  '<ZoneGroupState><ZoneGroups>' +
  group(1400, member(1400, 'Kitchen')) +
  group(1500, member(1500, 'Bath')) +
  group(1600, member(1600, 'Patio') + member(1700, 'Patio', ' Invisible="1"')) +
  '</ZoneGroups></ZoneGroupState>';

const description = (port: number) =>
  `<root><device><modelName>Sonos Amp Multi</modelName><UDN>uuid:${udn(port)}</UDN><serviceList>` +
  ['AVTransport', 'RenderingControl']
    .map(
      (name) =>
        `<service><serviceType>urn:schemas-upnp-org:service:${name}:1</serviceType>` +
        `<controlURL>/MediaRenderer/${name}/Control</controlURL></service>`,
    )
    .join('') +
  '</serviceList></device></root>';

async function withAmp(run: (calls: string[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const escaped = ZONE_GROUP_STATE.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const body =
      url.pathname === '/xml/device_description.xml'
        ? description(Number(url.port))
        : url.pathname === '/ZoneGroupTopology/Control'
          ? `<ZoneGroupState>${escaped}</ZoneGroupState>`
          : '';
    return { ok: true, status: 200, text: async () => body } as any;
  }) as typeof globalThis.fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const makeOutput = (config: Record<string, unknown>) =>
  new SonosOutput(7, 'Bath', { host: HOST, ...config }, {
    sonosGroup: { register: () => undefined, unregister: () => undefined },
  } as any) as any;

test('players on one address are kept apart by their port', () => {
  const { hosts } = parseTopology(ZONE_GROUP_STATE);
  assert.deepEqual(
    [...hosts].map(([key, info]) => [key, info.zoneName, info.udn, info.passiveSatellite]),
    [
      [HOST, 'Kitchen', udn(1400), false],
      [`${HOST}:1500`, 'Bath', udn(1500), false],
      [`${HOST}:1600`, 'Patio', udn(1600), false],
      [`${HOST}:1700`, 'Patio', udn(1700), true],
    ],
  );
});

test('every zone of an Amp Multi is listed, also when only the first answered the search', async () => {
  await withAmp(async () => {
    const devices = await enrichWithTopology(
      [{ host: HOST, name: 'Kitchen', model: 'Sonos Amp Multi', udn: udn(1400), householdId: 'H' }],
      undefined,
      1000,
    );
    assert.deepEqual(
      devices.map((device) => [device.name, device.port, device.udn, device.model]),
      [
        ['Kitchen', undefined, udn(1400), 'Sonos Amp Multi'],
        ['Bath', 1500, udn(1500), 'Sonos Amp Multi'],
        ['Patio', 1600, udn(1600), 'Sonos Amp Multi'],
      ],
      'and the bonded one that only follows is not',
    );
  });
});

test('a zone that only follows is played through the port of the one it follows', async () => {
  await withAmp(async () => {
    assert.deepEqual(await resolveSonosCoordinator({ host: HOST, port: 1700 }), { host: HOST, port: 1600 });
    assert.deepEqual(await resolveSonosCoordinator({ host: HOST, port: 1500 }), { host: HOST, port: 1500 });
  });
});

test('an output sends its commands to its own port', async () => {
  await withAmp(async (calls) => {
    const output = makeOutput({ port: '1500' });
    assert.equal(await output.ensureEndpoints(), true);
    assert.equal(output.controlUrl, `http://${HOST}:1500/MediaRenderer/AVTransport/Control`);
    assert.equal(output.renderingControlUrl, `http://${HOST}:1500/MediaRenderer/RenderingControl/Control`);
    assert.equal(await output.ensureDeviceInfo(), udn(1500), 'groups are joined by this id');
    assert.deepEqual(calls.filter((url) => new URL(url).port !== '1500'), []);
  });
});

test('a zone whose S2 port is not found is never spoken to on the first zone\'s', async () => {
  await withAmp(async () => {
    assert.deepEqual(await resolveSonosApi(HOST, 1500), { kind: 'upnp' });
    assert.equal(await makeOutput({ port: '1500' }).ensureS2Client(), null);
  });
});

test('the state of a zone is read from its own port', async () => {
  await withAmp(async (calls) => {
    const controller = new SonosStateController({
      zone: { id: 7, name: 'Bath', output: { id: 'sonos', host: HOST, port: '1500' } } as any,
      configPort: {} as any,
      onStatePatch: () => undefined,
    }) as any;
    await controller.fetchTransportState(controller.host, controller.port);
    await controller.stopSpeakerTransport();
    assert.deepEqual(new Set(calls), new Set([`http://${HOST}:1500/MediaRenderer/AVTransport/Control`]));
  });
});

test('a zone without a port, or with one that cannot be, is on 1400', () => {
  assert.equal(readSonosPort(undefined), 1400);
  assert.equal(readSonosPort(''), 1400);
  assert.equal(readSonosPort('abc'), 1400);
  assert.equal(readSonosPort(70000), 1400);
  assert.equal(readSonosPort('1500'), 1500);
});
