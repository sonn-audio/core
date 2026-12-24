import assert from 'node:assert/strict';
import { test } from './testHarness';
import { mergeSpeakers } from '../src/adapters/http/adminApi/transports/speakers';

// A speaker that answers to several protocols is one speaker with several ways to it, not an
// entry in each protocol's list.

test('a speaker found by several searches is listed once, its own protocol first', () => {
  const speakers = mergeSpeakers({
    sonos: [{ host: '192.168.1.40', roomName: 'Kitchen', model: 'Sonos One', udn: 'uuid:RINCON_1' }],
    airplay: [
      { id: 'a1', name: 'Kitchen', host: 'Sonos-1.local', address: '192.168.1.40', port: 7000, protocol: 'airplay' },
      { id: 'a2', name: 'Kitchen', host: 'Sonos-1.local', address: '192.168.1.40', port: 7000, protocol: 'raop' },
    ],
    dlna: [{ id: 'd1', name: 'Kitchen - Sonos One Media Renderer', host: '192.168.1.40', location: 'http://192.168.1.40:1400/desc.xml' }],
  });

  assert.equal(speakers.length, 1);
  const kitchen = speakers[0]!;
  assert.equal(kitchen.name, 'Kitchen');
  assert.equal(kitchen.model, 'Sonos One');
  assert.equal(kitchen.suggested, 'sonos');
  assert.deepEqual(kitchen.ways.map((way) => way.protocol), ['sonos', 'airplay', 'dlna']);
  // The AirPlay way is the advertisement the output speaks.
  assert.equal(kitchen.ways.find((way) => way.protocol === 'airplay')?.device.protocol, 'raop');
});

test('speakers at different addresses stay apart and are listed by name', () => {
  const speakers = mergeSpeakers({
    googleCast: [{ id: 'c1', name: 'TV', host: 'tv.local', address: '192.168.1.60', port: 8009, model: 'Beovision' }],
    airplay: [{ id: 'a1', name: 'TV', host: 'tv.local', address: '192.168.1.60', port: 7000, protocol: 'raop' }],
    bluos: [{ id: 'b1', name: 'Attic', host: '192.168.1.70', port: 11000, brand: 'Bluesound', model: 'NODE' }],
  });

  assert.deepEqual(speakers.map((entry) => [entry.name, entry.suggested, entry.ways.length]), [
    ['Attic', 'bluos', 1],
    ['TV', 'airplay', 2],
  ]);
  assert.equal(speakers[0]?.model, 'Bluesound NODE');
});

test('a surround speaker is no room of its own, and nothing found is nothing listed', () => {
  assert.deepEqual(mergeSpeakers({ sonos: [{ host: '192.168.1.41', roomName: 'Kitchen', passiveSatellite: true }] }), []);
  assert.deepEqual(mergeSpeakers({}), []);
});
