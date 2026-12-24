import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildBinaryPlist, PlistInt64 } from '@sonn-audio/node-airplay';
import { test } from './testHarness';
import { findAirplayDevices, readAirplayDevice } from '../src/adapters/outputs/airplay/airplayDiscovery';
import { isAirplayHost } from '../src/shared/airplay/airplayEndpoint';

/** A receiver that answers `GET /info` with `body`, and nothing else. */
async function receiver(answer: (path: string) => { status: number; body: Buffer }): Promise<{ port: number; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const server: Server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const { status, body } = answer(req.url ?? '');
    res.writeHead(status, { 'Content-Type': 'application/x-apple-binary-plist', 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    asked,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// A speaker on another subnet is never in the mDNS list. Asked by its address it says who it is
// itself, in the words the list would have used.
test('an airplay 2 receiver is read by its address', async () => {
  const info = buildBinaryPlist({
    name: 'Tv Kamer',
    model: 'BeoVision Eclipse',
    manufacturer: 'Bang And Olufsen',
    deviceID: '50:1E:2D:00:00:01',
    features: new PlistInt64(496155769145856n),
    statusFlags: 1028,
    sourceVersion: '366.0',
  });
  const device = await receiver(() => ({ status: 200, body: info }));
  try {
    const found = await readAirplayDevice('127.0.0.1', 2000, device.port);
    assert.deepEqual(device.asked, ['GET /info']);
    assert.ok(found);
    assert.equal(found.name, 'Tv Kamer');
    assert.equal(found.host, '127.0.0.1');
    assert.equal(found.address, '127.0.0.1');
    assert.equal(found.port, device.port);
    assert.equal(found.protocol, 'airplay');
    // The low half first, then the high half: as the device advertises it.
    assert.equal(found.txt?.features, '0x445F8A00,0x1C340');
    assert.equal(found.txt?.flags, '0x404');
    assert.equal(found.txt?.model, 'BeoVision Eclipse');
  } finally {
    await device.close();
  }
});

test('an address where no airplay receiver answers gives nothing, not an error', async () => {
  const other = await receiver(() => ({ status: 404, body: Buffer.alloc(0) }));
  try {
    assert.equal(await readAirplayDevice('127.0.0.1', 2000, other.port), null);
  } finally {
    await other.close();
  }
  // Nothing listening there any more.
  assert.equal(await readAirplayDevice('127.0.0.1', 1000, other.port), null);
});

test('an answer that is no description gives nothing', async () => {
  const other = await receiver(() => ({ status: 200, body: Buffer.from('<html>hello</html>') }));
  try {
    assert.equal(await readAirplayDevice('127.0.0.1', 2000, other.port), null);
  } finally {
    await other.close();
  }
});

test('an address typed with its port or as a link is refused before anything is asked', async () => {
  for (const host of ['192.168.20.10', 'tv-kamer.local', 'tv_kamer', 'fe80::1']) assert.equal(isAirplayHost(host), true, host);
  for (const host of ['192.168.20.10:7000', 'http://192.168.20.10', '192.168.20.10/info', 'tv kamer', '']) assert.equal(isAirplayHost(host), false, host);
  await assert.rejects(findAirplayDevices({ host: '192.168.20.10:7000' }), RangeError);
});
