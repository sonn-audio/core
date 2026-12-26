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

// The rooms of this server are on the network as receivers for a phone. A search finds them as it
// finds any speaker; they are not one, and a room set to play through its own receiver would play
// into itself.
test('the server\'s own receivers are no speakers: its AirPlay rooms and DLNA renderers are left out', () => {
  const speakers = mergeSpeakers(
    {
      airplay: [
        { id: 'r1', name: '5E700DA8B393@Living room', host: 'sonn.local', address: '192.168.1.10', port: 7001, protocol: 'raop', txt: { am: 'SonnCoreAirplay' } },
        // Another receiver on the same machine, shairport say, is somebody's speaker.
        { id: 'r2', name: 'AABBCCDDEEFF@Shelf', host: 'sonn.local', address: '192.168.1.10', port: 5000, protocol: 'raop' },
        { id: 'a1', name: 'Bedroom', host: 'tv.local', address: '192.168.1.20', port: 7000, protocol: 'airplay', txt: { deviceid: '5E:70:0D:A8:B3:94' } },
      ],
      dlna: [
        { id: 'uuid:sonn-renderer-0001-0000-0000-000000000000', name: 'Living room', host: '192.168.1.10', location: 'http://192.168.1.10:7090/dlna-renderer/1/desc.xml' },
        { id: 'uuid:other', name: 'Bedroom TV', host: '192.168.1.20', location: 'http://192.168.1.20/desc.xml' },
      ],
    },
    { airplay: new Set(['5e700da8b393']), dlna: new Set(['uuid:sonn-renderer-0001-0000-0000-000000000000']) },
  );

  assert.deepEqual(speakers.map((speaker) => [speaker.address, speaker.name, speaker.ways.map((way) => way.protocol)]), [
    ['192.168.1.10', 'AABBCCDDEEFF@Shelf', ['airplay']],
    ['192.168.1.20', 'Bedroom', ['airplay', 'dlna']],
  ]);
});

test('an AirPlay 2 advertisement of a room of this server is known by its device id', () => {
  const speakers = mergeSpeakers(
    { airplay: [{ id: 'a1', name: 'Living room', host: 'sonn.local', address: '192.168.1.10', port: 7000, protocol: 'airplay', txt: { deviceid: '5E:70:0D:A8:B3:93' } }] },
    { airplay: new Set(['5e700da8b393']), dlna: new Set() },
  );
  assert.deepEqual(speakers, []);
});
