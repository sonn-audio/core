import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createApiZoneResolvers } from '../src/runtime/apiZoneResolvers';

// Whether a zone's speaker is there. Only an output that holds a connection also when nothing
// plays can say so; one that reaches out to a renderer to play says nothing, so that a speaker
// that is merely silent is not called unreachable.

function resolvers(link: { connected: boolean; id?: string | null } | null) {
  return createApiZoneResolvers({
    configPort: () =>
      ({
        getConfig: () => ({ zones: [{ id: 4, name: 'Study', output: { id: 'sendspin', clientId: 'study' } }] }),
      }) as never,
    zoneManager: () => ({ getOutputDeviceLink: (zoneId: number) => (zoneId === 4 ? link : null) }) as never,
    audioManager: () => ({}) as never,
    squeezeliteCore: () => ({ players: [] }) as never,
  });
}

test('a zone whose output holds a connection reports whether it stands', () => {
  assert.deepEqual(resolvers({ connected: false, id: 'study' }).resolveOutputDevice(4), {
    id: 'study',
    name: null,
    connected: false,
  });
  assert.equal(resolvers({ connected: true }).resolveOutputDevice(4)?.connected, true);
});

test('a zone whose output only reaches out to play reports no device', () => {
  assert.equal(resolvers(null).resolveOutputDevice(4), undefined);
  assert.equal(resolvers({ connected: true }).resolveOutputDevice(9), undefined);
});
