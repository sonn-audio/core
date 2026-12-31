import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ApiEventHub } from '../src/adapters/http/api/apiEventHub';
import type { ApiEvent, ApiZoneState } from '../src/domain/zones/apiTypes';

test('api events: when a room goes, open pages get the rooms that are left', () => {
  const hub = new ApiEventHub();
  const events: ApiEvent[] = [];
  hub.subscribe((event) => void events.push(event));
  const zone = (id: number) => ({ id, name: `Room ${id}`, position: 0 }) as unknown as ApiZoneState;
  hub.publishZoneChanged(zone(1));
  hub.publishZoneChanged(zone(2));
  hub.publishSnapshot([zone(1)]);
  hub.publishZoneChanged(zone(1));
  hub.publishZoneChanged(zone(2));
  assert.deepEqual(events.map((event) => event.type), ['zone.changed', 'zone.changed', 'server.snapshot', 'zone.changed']);
});
