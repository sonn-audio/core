import assert from 'node:assert/strict';
import { test } from './testHarness';
import { OutsideListeners, listeningTabs, plainAddress } from '../src/application/playback/outsideListeners';
import { ConnectionRegistry } from '../src/adapters/loxone/ws/connectionRegistry';
import { rendererName } from '../src/adapters/mediaserver/trackStreamHandler';

const PHONE = { via: 'subsonic', client: 'Symfonium', user: 'rudy', address: '192.168.1.20' } as const;
const RENDERER = { via: 'dlna', client: 'BeoSound', address: '192.168.1.30' } as const;
const ONE = { audiopath: 'library://one.flac', provider: 'library', title: 'One', duration: 200 };
const TWO = { audiopath: 'library://two.flac', provider: 'library', title: 'Two', duration: 180 };

function first(listeners: OutsideListeners) {
  const row = listeners.list()[0];
  assert.ok(row, 'someone is listening');
  return row;
}

function clocked() {
  let now = 1_000_000;
  const listeners = new OutsideListeners(() => now);
  return { listeners, tick: (seconds: number) => (now += seconds * 1000) };
}

test('outside listeners: nobody listening is an empty list', () => {
  assert.deepEqual(clocked().listeners.list(), []);
});

test('outside listeners: an engine-made stream plays for as long as its connection is open', () => {
  const { listeners, tick } = clocked();
  const heard = listeners.begin(RENDERER, ONE, { direct: false, output: 'MP3 320k' });
  tick(150);
  const row = first(listeners);
  assert.equal(row.title, 'One');
  assert.equal(row.streaming, true);
  assert.equal(row.output, 'MP3 320k');
  heard.end();
  tick(5);
  assert.equal(listeners.list().length, 1, 'the gap to the next track still counts');
  assert.equal(first(listeners).streaming, false);
  tick(6);
  assert.deepEqual(listeners.list(), []);
});

test('outside listeners: a handed-over file counts until its duration has passed', () => {
  const { listeners, tick } = clocked();
  // Downloaded in two seconds, played from the phone's own buffer for the rest.
  const heard = listeners.begin(PHONE, ONE, { direct: true });
  tick(2);
  heard.end();
  tick(190);
  assert.equal(listeners.list().length, 1);
  tick(10);
  assert.deepEqual(listeners.list(), []);
});

test('outside listeners: ranges of one file are one listener, gone when the last closes', () => {
  const { listeners, tick } = clocked();
  const head = listeners.begin(PHONE, ONE, { direct: true });
  const tail = listeners.begin(PHONE, ONE, { direct: true });
  head.end();
  head.end();
  assert.equal(listeners.list().length, 1);
  assert.equal(first(listeners).streaming, true);
  tail.end();
  tick(201);
  assert.deepEqual(listeners.list(), []);
});

test('outside listeners: the next fetch of a client replaces its track', () => {
  const { listeners, tick } = clocked();
  listeners.begin(PHONE, ONE, { direct: true }).end();
  tick(30);
  listeners.begin(PHONE, TWO, { direct: true }).end();
  assert.equal(listeners.list().length, 1);
  assert.equal(first(listeners).title, 'Two');
});

test('outside listeners: two clients are two listeners, the longest listening first', () => {
  const { listeners, tick } = clocked();
  listeners.begin(RENDERER, ONE, { direct: false });
  tick(10);
  listeners.begin(PHONE, TWO, { direct: true });
  assert.deepEqual(
    listeners.list().map((row) => row.client),
    ['BeoSound', 'Symfonium'],
  );
});

test('outside listeners: a client that reports what it plays is believed over its look-ahead', () => {
  const { listeners, tick } = clocked();
  listeners.begin(PHONE, ONE, { direct: true }).end();
  listeners.report(PHONE, ONE);
  tick(170);
  // Thirty seconds before the end it fetches the next track.
  const ahead = listeners.begin(PHONE, TWO, { direct: true });
  ahead.describe({ title: 'not this one' });
  ahead.end();
  assert.equal(first(listeners).title, 'One');
  tick(30);
  listeners.report(PHONE, TWO);
  assert.equal(first(listeners).title, 'Two');
  assert.equal(first(listeners).direct, true, 'delivered the way its last fetch was');
});

test('outside listeners: what is learned later fills in, and never erases', () => {
  const { listeners } = clocked();
  const heard = listeners.begin(PHONE, { audiopath: ONE.audiopath, provider: 'library' }, { direct: true });
  heard.describe({ title: 'One', artist: 'A', duration: 200 });
  heard.describe({ title: '', artist: undefined });
  const row = first(listeners);
  assert.equal(row.title, 'One');
  assert.equal(row.artist, 'A');
});

test('outside listeners: a mapped IPv4 address reads as the address itself', () => {
  assert.equal(plainAddress('::ffff:192.168.1.20'), '192.168.1.20');
  assert.equal(plainAddress('fe80::1'), 'fe80::1');
  assert.equal(plainAddress(undefined), undefined);
});

test('outside listeners: a renderer is named by the product in its User-Agent', () => {
  assert.equal(rendererName('Linux/4.4 UPnP/1.0 BeoSound/1.2'), 'BeoSound');
  assert.equal(rendererName('VLC/3.0.20 LibVLC/3.0.20'), 'LibVLC');
  assert.equal(rendererName('Lavf/60.3.100'), undefined);
  assert.equal(rendererName('foobar2000'), 'foobar2000');
  assert.equal(rendererName(undefined), undefined);
});

test('loxone connections: who is connected is listed by kind, closed ones left out', () => {
  const registry = new ConnectionRegistry();
  const app = { connected: true, remoteAddress: '::ffff:192.168.1.5' };
  const miniserver = { connected: true, remoteAddress: '192.168.1.2' };
  const gone = { connected: false, remoteAddress: '192.168.1.6' };
  registry.registerConnection(app as never);
  registry.registerConnection(miniserver as never, 'miniserver');
  registry.registerConnection(gone as never);
  assert.deepEqual(
    registry.list().map((row) => [row.kind, row.address]),
    [
      ['app', '192.168.1.5'],
      ['miniserver', '192.168.1.2'],
    ],
  );
  registry.unregisterConnection(app as never);
  registry.unregisterConnection(miniserver as never);
  assert.deepEqual(registry.list(), []);
});

test('outside listeners: a browser tab is listed while it plays or was left paused, a room never', () => {
  const zones = [
    { id: 1, state: 'playing' },
    { id: 9000, state: 'playing' },
    { id: 9001, state: 'paused' },
    { id: 9002, state: 'stopped' },
  ];
  const tabs = listeningTabs(zones, (zoneId) => zoneId >= 9000);
  assert.deepEqual(
    tabs.map((zone) => zone.id),
    [9000, 9001],
  );
});
