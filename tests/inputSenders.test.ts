import assert from 'node:assert/strict';
import { test } from './testHarness';
import { InputSenders, deviceNameFromHost } from '../src/application/playback/inputSenders';

test('input senders: nobody sending is an empty list', () => {
  assert.deepEqual(new InputSenders().list(), []);
});

test('input senders: a zone has one sender per input, the last one heard', () => {
  const senders = new InputSenders();
  senders.report({ zoneId: 5, input: 'airplay', name: 'Rudys iPhone', address: '192.168.1.20' });
  senders.report({ zoneId: 5, input: 'airplay', name: 'MacBook Pro' });
  senders.report({ zoneId: 1, input: 'airplay', name: 'iPad' });
  assert.deepEqual(senders.list(), [
    { zoneId: 1, input: 'airplay', name: 'iPad' },
    { zoneId: 5, input: 'airplay', name: 'MacBook Pro' },
  ]);
});

test('input senders: a session that ended names nobody', () => {
  const senders = new InputSenders();
  senders.report({ zoneId: 5, input: 'airplay', name: 'Rudys iPhone' });
  senders.clear(5, 'airplay');
  assert.deepEqual(senders.list(), []);
});

test('input senders: a session whose sender has no name is listed unnamed', () => {
  const senders = new InputSenders();
  senders.report({ zoneId: 5, input: 'airplay', name: '  ' });
  assert.deepEqual(senders.list(), [{ zoneId: 5, input: 'airplay', name: '' }]);
});

test('input senders: a session gets its name once the sender has said it', () => {
  const senders = new InputSenders();
  senders.report({ zoneId: 5, input: 'airplay', name: '' });
  senders.report({ zoneId: 5, input: 'airplay', name: 'Rudys iPhone', address: '192.168.1.20' });
  assert.deepEqual(senders.list(), [
    { zoneId: 5, input: 'airplay', name: 'Rudys iPhone', address: '192.168.1.20' },
  ]);
});

test('input senders: a device is named after the host it answers on', () => {
  assert.equal(deviceNameFromHost('Rudys-iPhone.local.'), 'Rudys iPhone');
  assert.equal(deviceNameFromHost('MacBook-Pro-van-Rudy.local'), 'MacBook Pro van Rudy');
  assert.equal(deviceNameFromHost('studio'), 'studio');
});

test('input senders: an address is not a name', () => {
  assert.equal(deviceNameFromHost('192.168.1.20'), '');
  assert.equal(deviceNameFromHost('fe80::1c2a'), '');
  assert.equal(deviceNameFromHost(undefined), '');
});
