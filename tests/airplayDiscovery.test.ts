import assert from 'node:assert/strict';
import { test } from './testHarness';
import { addAirplayService } from '../src/adapters/outputs/airplay/airplayDiscovery';
import type { AirplayDeviceDescriptor } from '../src/ports/OutputDiscoveryPort';

// What the mDNS search keeps of what it hears. One machine can run several AirPlay receivers,
// such as one Shairport Sync for each of its outputs: they share the address and differ in
// device id and port.

/** An AirPlay 2 advertisement (`_airplay._tcp`), as bonjour-service hands it over. */
const airplay2 = (name: string, port: number, deviceid?: string) => ({
  name,
  host: 'pi.local',
  port,
  addresses: ['192.168.1.60'],
  txt: { ...(deviceid ? { deviceid } : {}), pk: 'abc', model: 'Shairport Sync' },
});

/** The older advertisement (`_raop._tcp`): the hardware address is the front of its name. */
const raop = (name: string, port: number) => ({
  name,
  host: 'pi.local',
  port,
  addresses: ['192.168.1.60'],
  txt: { am: 'Shairport Sync' },
});

const found = (services: Map<string, AirplayDeviceDescriptor>) =>
  Array.from(services.values()).map((device) => [device.name, device.port, device.protocol]);

test('several airplay 2 receivers on one address are each found', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, airplay2('Kitchen', 7000, 'AA:BB:CC:DD:EE:01'), 'airplay');
  addAirplayService(services, airplay2('Bathroom', 7001, 'AA:BB:CC:DD:EE:02'), 'airplay');

  assert.deepEqual(found(services), [
    ['Kitchen', 7000, 'airplay'],
    ['Bathroom', 7001, 'airplay'],
  ]);
});

test('several older airplay receivers on one address are each found', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, raop('AABBCCDDEE01@Kitchen', 7000), 'raop');
  addAirplayService(services, raop('AABBCCDDEE02@Bathroom', 7001), 'raop');

  assert.deepEqual(found(services), [
    ['AABBCCDDEE01@Kitchen', 7000, 'raop'],
    ['AABBCCDDEE02@Bathroom', 7001, 'raop'],
  ]);
});

test('receivers on one address that name no device id are told apart by their port', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, airplay2('Kitchen', 7000), 'airplay');
  addAirplayService(services, airplay2('Bathroom', 7001), 'airplay');

  assert.deepEqual(found(services), [
    ['Kitchen', 7000, 'airplay'],
    ['Bathroom', 7001, 'airplay'],
  ]);
});

test('a receiver that answers the search twice is found once', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, airplay2('Kitchen', 7000, 'AA:BB:CC:DD:EE:01'), 'airplay');
  addAirplayService(services, airplay2('Kitchen', 7000, 'AA:BB:CC:DD:EE:01'), 'airplay');
  addAirplayService(services, airplay2('Bathroom', 7001), 'airplay');
  addAirplayService(services, airplay2('Bathroom', 7001), 'airplay');

  assert.deepEqual(found(services), [
    ['Kitchen', 7000, 'airplay'],
    ['Bathroom', 7001, 'airplay'],
  ]);
});

test('a receiver that announces itself both ways is found once in each, beside another on its address', () => {
  // How a Shairport Sync shows up: as AirPlay 2 and as the older AirPlay, on one port.
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, airplay2('Kitchen', 7000, 'AA:BB:CC:DD:EE:01'), 'airplay');
  addAirplayService(services, raop('AABBCCDDEE01@Kitchen', 7000), 'raop');
  addAirplayService(services, airplay2('Kitchen', 7000, 'AA:BB:CC:DD:EE:01'), 'airplay');
  addAirplayService(services, raop('AABBCCDDEE01@Kitchen', 7000), 'raop');
  addAirplayService(services, airplay2('Bathroom', 7001), 'airplay');
  addAirplayService(services, airplay2('Bathroom', 7001), 'airplay');

  assert.deepEqual(found(services), [
    ['Kitchen', 7000, 'airplay'],
    ['AABBCCDDEE01@Kitchen', 7000, 'raop'],
    ['Bathroom', 7001, 'airplay'],
  ]);
});

test('the room of another Sonn server is no speaker, by either of its advertisements', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, { ...airplay2('Living', 6001), txt: { model: 'SonnCoreAirplay' } }, 'airplay');
  addAirplayService(services, { ...raop('AABBCCDDEE03@Living', 6001), txt: { am: 'SonnCoreAirplay' } }, 'raop');

  assert.deepEqual(found(services), []);
});

test('an answer with an address takes the place of one without', () => {
  const services = new Map<string, AirplayDeviceDescriptor>();
  addAirplayService(services, { ...raop('AABBCCDDEE01@Kitchen', 7000), addresses: [] }, 'raop');
  addAirplayService(services, raop('AABBCCDDEE01@Kitchen', 7000), 'raop');

  assert.deepEqual(Array.from(services.values()).map((device) => device.address), ['192.168.1.60']);
});
