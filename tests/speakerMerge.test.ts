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

// A player that comes to the server itself, Sendspin, Squeezelite or Snapcast, is a speaker like
// the ones a search finds, and the way to take when the speaker answers to more.
test('a player that came to the server is one speaker with what a search found at its address', () => {
  const speakers = mergeSpeakers({
    airplay: [{ id: 'a1', name: 'Kitchen', host: 'pi.local', address: '192.168.1.50', port: 5000, protocol: 'raop' }],
    squeezelite: [{ playerId: 'aa:bb:cc:dd:ee:01', name: 'Kitchen Pi', address: '::ffff:192.168.1.50' }],
    sendspin: [{ clientId: 'amp-1', name: 'Study', address: '::ffff:192.168.1.51' }],
    dlna: [{ id: 'd1', name: 'Study amp', host: '192.168.1.51', location: 'http://192.168.1.51/desc.xml' }],
  });

  assert.deepEqual(speakers.map((speaker) => [speaker.address, speaker.name, speaker.suggested, speaker.ways.map((way) => way.protocol)]), [
    ['192.168.1.50', 'Kitchen Pi', 'squeezelite', ['squeezelite', 'airplay']],
    ['192.168.1.51', 'Study', 'sendspin', ['sendspin', 'dlna']],
  ]);
});

test('several players of one kind on one machine are each a speaker of their own', () => {
  const speakers = mergeSpeakers({
    airplay: [{ id: 'a1', name: 'Rack', host: 'rack.local', address: '192.168.1.60', port: 5000, protocol: 'raop' }],
    squeezelite: [
      { playerId: 'aa:bb:cc:dd:ee:01', name: 'Bath', address: '192.168.1.60' },
      { playerId: 'aa:bb:cc:dd:ee:02', name: 'Hall', address: '192.168.1.60' },
    ],
  });

  assert.deepEqual(speakers.map((speaker) => [speaker.name, speaker.address, speaker.ways.map((way) => way.protocol)]), [
    ['Bath', '192.168.1.60', ['squeezelite']],
    ['Hall', '192.168.1.60', ['squeezelite']],
    ['Rack', '192.168.1.60', ['airplay']],
  ]);
});

test('several airplay receivers on one machine are each a speaker, each with both its advertisements', () => {
  const speakers = mergeSpeakers({
    airplay: [
      { id: 'a1', name: 'Kitchen', host: 'pi.local', address: '192.168.1.60', port: 7000, protocol: 'airplay', txt: { deviceid: 'AA:BB:CC:DD:EE:01' } },
      { id: 'r1', name: 'AABBCCDDEE01@Kitchen', host: 'pi.local', address: '192.168.1.60', port: 7000, protocol: 'raop' },
      { id: 'a2', name: 'Bathroom', host: 'pi.local', address: '192.168.1.60', port: 7001, protocol: 'airplay', txt: { deviceid: 'AA:BB:CC:DD:EE:02' } },
      { id: 'r2', name: 'AABBCCDDEE02@Bathroom', host: 'pi.local', address: '192.168.1.60', port: 7001, protocol: 'raop' },
    ],
  });

  // The AirPlay way of each is the older advertisement, the one the output speaks.
  assert.deepEqual(speakers.map((speaker) => [speaker.address, speaker.ways.map((way) => way.device.id)]).sort(), [
    ['192.168.1.60', ['r1']],
    ['192.168.1.60', ['r2']],
  ]);
});

test('two airplay advertisements on one port are one speaker, also when their device ids do not agree', () => {
  const airplay = (deviceid?: string) => ({ id: 'a', name: 'Kitchen', host: 'pi.local', address: '192.168.1.60', port: 7000, protocol: 'airplay' as const, txt: deviceid ? { deviceid } : {} });
  const raop = { id: 'r', name: 'AABBCCDDEE01@Kitchen', host: 'pi.local', address: '192.168.1.60', port: 7000, protocol: 'raop' as const };

  for (const device of [airplay(), airplay('AA:BB:CC:DD:EE:09')]) {
    const speakers = mergeSpeakers({ airplay: [device, raop] });
    assert.deepEqual(speakers.map((speaker) => speaker.ways.map((way) => way.device.id)), [['r']]);
  }
});

test('one airplay receiver with a port for each advertisement is one speaker by its device id', () => {
  const speakers = mergeSpeakers({
    airplay: [
      { id: 'a', name: 'Kitchen', host: 'tv.local', address: '192.168.1.60', port: 7000, protocol: 'airplay', txt: { deviceid: 'AA:BB:CC:DD:EE:01' } },
      { id: 'r', name: 'AABBCCDDEE01@Kitchen', host: 'tv.local', address: '192.168.1.60', port: 5000, protocol: 'raop' },
    ],
  });
  assert.deepEqual(speakers.map((speaker) => speaker.ways.map((way) => way.device.id)), [['r']]);
});

test('a Snapcast client is listed by its id, and a Sonn Client is not listed as a player', () => {
  const speakers = mergeSpeakers(
    {
      snapcast: [{ clientId: 'snap-attic' }],
      sendspin: [
        { clientId: 'sonn-woonkamer', name: 'Woonkamer', address: '192.168.1.70' },
        { clientId: 'esp-shed', name: 'Shed', address: '192.168.1.71' },
      ],
    },
    { airplay: new Set(), dlna: new Set(), sonnClients: new Set(['sonn-woonkamer']) },
  );

  assert.deepEqual(speakers.map((speaker) => [speaker.name, speaker.address, speaker.suggested]), [
    ['Shed', '192.168.1.71', 'sendspin'],
    ['snap-attic', '', 'snapcast'],
  ]);
  assert.equal(speakers[0]!.ways[0]!.device.clientId, 'esp-shed');
});
