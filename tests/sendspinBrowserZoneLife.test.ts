import assert from 'node:assert/strict';
import { sendspinCore } from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { SendspinGateway } from '../src/adapters/http/sendspin/sendspinGateway';
import { resolveAnchorLeadMs } from '../src/adapters/outputs/sendspin/sendspinOutput';
import { BrowserZoneRegistry } from '../src/application/zones/browserZoneRegistry';
import type { ZoneManagerFacade } from '../src/application/zones/createZoneManager';

// Since Sendspin 1.0.0-rc1 a browser announces its public key instead of `browser-…`, and a tab
// that was playing lost its zone half a minute after it registered: the gateway only counted the
// prefixed ids as connected.

const KEY = 'Q_bmkdxLZ3pdch34pIlCVguDN71KKoFk57mqM2VKGh4';

const newRegistry = () =>
  new BrowserZoneRegistry({
    replaceZones: async () => undefined,
    removeZone: async () => undefined,
  } as unknown as ZoneManagerFacade);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A gateway whose polls and clock the test runs itself, over the given connected ids. */
async function withGateway(
  run: (env: { registry: BrowserZoneRegistry; online: Set<string>; pollAt: (ms: number) => Promise<void> }) => Promise<void>,
): Promise<void> {
  const registry = newRegistry();
  const online = new Set<string>();
  const core = sendspinCore as unknown as { getSessions: () => unknown };
  const getSessions = core.getSessions;
  const now = Date.now;
  const gateway = new SendspinGateway(registry);
  gateway.close();
  core.getSessions = () =>
    [...online].map((id) => ({
      getClientId: () => id,
      getClientName: () => 'This browser',
      getRoles: () => ['player@v1'],
      getRemoteAddress: () => '192.168.1.20',
      getConnectionReason: () => 'discovery',
    }));
  try {
    await run({
      registry,
      online,
      pollAt: async (ms) => {
        Date.now = () => ms;
        (gateway as unknown as { pollConnections: () => void }).pollConnections();
        await settle();
      },
    });
  } finally {
    core.getSessions = getSessions;
    Date.now = now;
  }
}

test('a browser known by its key keeps its zone for as long as it is connected', async () => {
  await withGateway(async ({ registry, online, pollAt }) => {
    const { zoneId } = await registry.register({ name: 'This browser', serial: KEY });
    await pollAt(1_000);
    online.add(KEY);
    for (const at of [3_000, 32_000, 600_000]) {
      await pollAt(at);
      assert.equal(registry.ownerOf(zoneId), KEY, `still there after ${at} ms`);
    }
    online.delete(KEY);
    await pollAt(602_000);
    assert.equal(registry.ownerOf(zoneId), KEY, 'a dropped connection gets its grace');
    await pollAt(633_000);
    assert.equal(registry.ownerOf(zoneId), null, 'and then the zone goes');
  });
});

test('a browser that comes back after its zone was let go has the same one again', async () => {
  const registry = newRegistry();
  const first = await registry.register({ serial: KEY });
  await registry.unregister(first.zoneId);
  const other = await registry.register({ serial: 'another' });
  assert.notEqual(other.zoneId, first.zoneId);
  assert.equal((await registry.register({ serial: KEY })).zoneId, first.zoneId);
});

test('only a registered client is a browser tab', async () => {
  const registry = newRegistry();
  await registry.register({ serial: KEY });
  assert.equal(registry.isRegistered(KEY), true);
  assert.equal(registry.isRegistered('sonn-woonkamer'), false);
});

test('a browser known by its key gets the lead of a browser', () => {
  assert.equal(resolveAnchorLeadMs(KEY, 9000), 1000);
  assert.equal(resolveAnchorLeadMs(KEY, 5), 250, 'the same id in a room is a receiver');
});
