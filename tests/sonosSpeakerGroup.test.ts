import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosStateController } from '../src/application/zones/state/SonosStateController';
import type { ZoneConfig } from '../src/domain/config/types';

// A room grouped in the Sonos app is in a group sonn knows nothing of (#481). Its controller names
// the speaker and the one leading its group, so the zone can be matched with the leader's zone.

function controller(): any {
  return new SonosStateController({
    zone: { id: 5, name: 'Room A', output: { host: '192.168.20.34' } } as unknown as ZoneConfig,
    configPort: { getSystemConfig: () => ({ audioserver: { ip: '192.168.1.10' } }) } as any,
    onStatePatch: () => {},
  });
}

test("a Sonos controller names its speaker and its group's leader (#481)", () => {
  const sonos = controller();
  assert.equal(sonos.getSpeakerGroup(), null, 'nothing before it is connected');
  sonos.client = { player: { id: 'RINCON_A', isCoordinator: false, group: { coordinatorId: 'RINCON_B' } } };
  assert.deepEqual(sonos.getSpeakerGroup(), { playerId: 'RINCON_A', coordinatorId: 'RINCON_B' });
  sonos.client = { player: { id: 'RINCON_A', isCoordinator: false, group: null } };
  assert.equal(sonos.getSpeakerGroup(), null, 'nor while it is in no group');
});
