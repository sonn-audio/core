import assert from 'node:assert/strict';
import { test } from './testHarness';
import { buildConfigRoutes, type ConfigHandlerDeps } from '../src/adapters/http/adminApi/config/configHandlers';
import type { AudioServerConfig } from '../src/domain/config/types';

// A page open since before pairing still listed the zone pairing dropped, and saving that zone's output
// brought it back beside the Miniserver's zones, with no name (#473).

async function saveZones(loxoneEnabled: boolean, zones: unknown[], playback?: Record<string, unknown>) {
  const config = {
    system: { audioserver: { loxoneEnabled } },
    zones: [{ id: 5, name: 'Living room', output: null, ...(playback ? { playback } : {}) }],
  } as unknown as AudioServerConfig;
  const answers: Array<{ status: number; body: unknown }> = [];
  const deps = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    configPort: {
      getConfig: () => config,
      updateConfig: async (mutate: (cfg: AudioServerConfig) => void) => mutate(config),
    },
    zoneManager: { replaceAll: async () => undefined, replaceZones: async () => undefined },
    readJsonBody: async () => ({ zones }),
    sendJson: (_res: unknown, status: number, body: unknown) => answers.push({ status, body }),
  } as unknown as ConfigHandlerDeps;
  const route = buildConfigRoutes(deps).find((r) => r.method === 'POST' && r.pattern.test('/config/zones'))!;
  await route.handler({} as any, { writableEnded: false } as any, [] as unknown as RegExpMatchArray, '/config/zones');
  return { answers, ids: (config.zones ?? []).map((zone) => zone.id), playback: config.zones?.[0]?.playback };
}

test('with Loxone managing the zones, a save for a zone it does not list is refused (#473)', async () => {
  const { answers, ids } = await saveZones(true, [{ id: 1, output: { id: 'sonos', type: 'sonos' } }]);
  assert.equal(answers[0]?.status, 409);
  assert.deepEqual(answers[0]?.body, { error: 'loxone-managed', zones: [1] });
  assert.deepEqual(ids, [5], 'zone 1 did not come back');
});

test('a save for a zone the Miniserver lists still goes through', async () => {
  const { answers } = await saveZones(true, [{ id: 5, name: 'Living room' }]);
  assert.equal(answers[0]?.status, 204);
});

test('without Loxone a save may still add a zone', async () => {
  const { answers, ids } = await saveZones(false, [{ id: 2, name: 'Office' }]);
  assert.equal(answers[0]?.status, 204);
  assert.deepEqual(ids, [5, 2]);
});

// Whether a room plays on after its queue is switched in the room, by a client. The admin's form
// does not know it, and clears the whole of `playback` when its own switch goes off.

test('an admin save of a zone keeps what the room itself set', async () => {
  const cleared = await saveZones(true, [{ id: 5, playback: null }], { autoplay: true, resetVolumeOnPause: true });
  assert.deepEqual(cleared.playback, { autoplay: true });

  const switched = await saveZones(true, [{ id: 5, playback: { resetVolumeOnPause: true } }], { autoplay: true });
  assert.deepEqual(switched.playback, { resetVolumeOnPause: true, autoplay: true });

  const never = await saveZones(true, [{ id: 5, playback: null }], { resetVolumeOnPause: true });
  assert.equal(never.playback, null);
});
