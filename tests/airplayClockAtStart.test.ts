import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { AirPlayConnection, PtpEngine } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { computeGroupAnchorNtp, Ap2Sender } from '../src/adapters/outputs/airplay/ap2Sender';
import { ntpToUnixMs } from '../src/adapters/outputs/airplay/raopSender';

test('a receiver is given the clock after its session setup and before the stream', async () => {
  const calls: string[] = [];
  const open = AirPlayConnection.open;
  const { start, syncPeer } = PtpEngine.prototype;
  // No privileged ports and no receiver in a test; the stream is refused once the order is known.
  PtpEngine.prototype.start = async () => undefined;
  PtpEngine.prototype.syncPeer = (address: string) => void calls.push(`clock ${address}`);
  AirPlayConnection.open = (async () => ({
    sessionUrl: 'rtsp://10.0.0.2/1',
    hap: { sharedSecret: Buffer.alloc(32) },
    setupSession: async () => {
      calls.push('SETUP');
      return { wantsNtpTiming: false };
    },
    rtsp: {
      request: async (method: string) => {
        calls.push(method);
        return { status: 500, reason: 'no', headers: new Map(), body: Buffer.alloc(0) };
      },
    },
    close: () => undefined,
  })) as unknown as typeof AirPlayConnection.open;

  try {
    const sender = new Ap2Sender({ host: '10.0.0.2' }, { zoneId: 2, zoneName: 'Woonkeuken' });
    const source = new PassThrough();
    source.write(Buffer.alloc(100_000));
    assert.equal(await sender.start(source, 30), false);
    assert.deepEqual(calls, ['SETUP', 'clock 10.0.0.2', 'RECORD']);
  } finally {
    AirPlayConnection.open = open;
    Object.assign(PtpEngine.prototype, { start, syncPeer });
  }
});

test('the shared start of a group is the same moment on both lanes', () => {
  const at = ntpToUnixMs(computeGroupAnchorNtp(3000));
  assert.ok(Math.abs(at - Date.now() - 3000) < 50, `${new Date(at).toISOString()}`);
});
