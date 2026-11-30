import assert from 'node:assert/strict';
import { test } from './testHarness';
import { RadioParadiseBlockService } from '../src/application/zones/radioparadise/radioParadiseBlockService';

// A speaker that played a 5 s promo let go of it before the zone's clock had run out and reported
// a source of its own, which blanked the zone's audiopath. The ticker took that for the zone having
// left Radio Paradise and dropped the session, so the block after the promo was never started (#479).

function zone(stateAudiopath: string, queueAudiopath: string | undefined) {
  return {
    id: 2,
    state: { audiopath: stateAudiopath, mode: 'stop' },
    queueController: { current: () => (queueAudiopath ? { audiopath: queueAudiopath } : undefined) },
    player: { getState: () => ({ time: 0 }) },
  };
}

function serviceFor(ctx: ReturnType<typeof zone>) {
  const service = new RadioParadiseBlockService({
    getZone: () => ctx as any,
    updateRadioMetadata: () => {},
  }) as any;
  service.sessions.set(2, { stationId: '0', current: { url: 'u', lengthSec: 5, tracks: [] }, mode: 'block' });
  return service;
}

test('the radio paradise ticker keeps the session while the queue is still on radio paradise (#479)', () => {
  const service = serviceFor(zone('', 'radioparadise:0'));
  service.tick(2);
  assert.equal(service.canSkip(2), true, 'the next block can still be started');
});

test('the radio paradise ticker drops the session once the queue has moved on', () => {
  const service = serviceFor(zone('', 'library:local:track:1'));
  service.tick(2);
  assert.equal(service.canSkip(2), false);
});

test('a station picked over another one leaves one ticker running, not two (#478)', async () => {
  const ctx = zone('radioparadise:0', 'radioparadise:0');
  const service = serviceFor(ctx);
  const cleared: unknown[] = [];
  const realClear = globalThis.clearInterval;
  globalThis.clearInterval = ((id: unknown) => {
    cleared.push(id);
    realClear(id as NodeJS.Timeout);
  }) as typeof clearInterval;
  try {
    service.ensureTicker(2);
    const first = service.sessions.get(2).timer;
    service.fetchBlock = async () => null;
    service.resolveStream = () => ({ streamUrl: 'https://stream.example/rp', nowPlayingUrl: 'https://np.example' });
    service.fetchNowPlayingTrack = async () => null;
    await service.resolveStart(2, '1');
    assert.ok(cleared.includes(first), 'the old ticker is stopped');
    service.stop(2);
  } finally {
    globalThis.clearInterval = realClear;
  }
});
