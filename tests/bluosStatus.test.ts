import assert from 'node:assert/strict';
import { test } from './testHarness';
import { BluOsXmlError, decodeXmlEntities, parseBluOsXml, xmlChildText } from '../src/shared/bluos/bluosXml';
import {
  BluOsParseError,
  deriveTransportCapabilities,
  diffStatus,
  isIdle,
  countsNoPosition,
  estimatePositionSeconds,
  parsePresets,
  parseStatus,
  parseSyncStatus,
  resolvePlayerUrl,
  volumeFromCommandReply,
} from '../src/shared/bluos/bluosStatus';
import {
  CAPTURED_PRESETS,
  CAPTURED_STATUS_AIRPLAY,
  CAPTURED_STATUS_AIRPLAY_MUTED,
  CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE,
  CAPTURED_STATUS_IDLE,
  CAPTURED_STATUS_RADIO_STREAM,
  CAPTURED_SYNCSTATUS_STANDALONE,
  CAPTURED_VOLUME,
  DOC_STATUS_QUEUE_PAUSED,
  DOC_STATUS_RADIO_ACTIONS,
  DOC_SYNCSTATUS_GROUP_PRIMARY,
  DOC_VOLUME_MUTED,
  SYNTHETIC_STATUS_FIXED_VOLUME,
  SYNTHETIC_STATUS_MUTED,
  SYNTHETIC_SYNCSTATUS_SECONDARY,
  withElement,
  withEtag,
} from './bluosFixtures';

const ORIGIN = 'http://192.0.2.10:11000';

// --- XML reader ---------------------------------------------------------------------------------

test('bluos xml: reads elements, attributes, text and self-closing tags', () => {
  const root = parseBluOsXml('<?xml version="1.0"?>\n<a x="1" y=\'two\'><b>text</b><c/><b>second</b></a>');
  assert.equal(root.name, 'a');
  assert.deepEqual({ ...root.attributes }, { x: '1', y: 'two' });
  assert.equal(root.children.length, 3);
  assert.equal(xmlChildText(root, 'b'), 'text');
  assert.equal(xmlChildText(root, 'c'), '');
  assert.equal(xmlChildText(root, 'missing'), null);
});

test('bluos xml: decodes entities and character references, keeps a stray ampersand', () => {
  assert.equal(decodeXmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#233; &#x263A;'), 'a & b <c> "d" \'e\' é ☺');
  assert.equal(decodeXmlEntities('/Artwork?service=Deezer&songid=1'), '/Artwork?service=Deezer&songid=1');
  assert.equal(decodeXmlEntities('&#0; &#xD800;'), '&#0; &#xD800;');
  const root = parseBluOsXml('<r k="a&amp;b"><t><![CDATA[<raw> & stuff]]></t><!-- note --></r>');
  assert.equal(root.attributes.k, 'a&b');
  assert.equal(xmlChildText(root, 't'), '<raw> & stuff');
});

test('bluos xml: accepts a byte order mark and surrounding comments', () => {
  const root = parseBluOsXml('﻿<!-- before --><r>1</r>\n<!-- after -->\n');
  assert.equal(root.text, '1');
});

test('bluos xml: refuses malformed replies', () => {
  const malformed = [
    '',
    '   ',
    'not xml',
    '<a>',
    '<a></b>',
    '<a><b></a>',
    '<a x=1></a>',
    '<a x="1" x="2"></a>',
    '<a x="1"y="2"></a>',
    '<a x="<"></a>',
    '<a></a><b></b>',
    '<a></a>trailing',
    '<!DOCTYPE a [<!ENTITY e "boom">]><a>&e;</a>',
    '<a><!ENTITY e "x"></a>',
    '<a><![CDATA[never closed</a>',
    '<a><!-- never closed</a>',
    '<1a></1a>',
    `${'<a>'.repeat(40)}${'</a>'.repeat(40)}`,
  ];
  for (const xml of malformed) {
    assert.throws(() => parseBluOsXml(xml), BluOsXmlError, JSON.stringify(xml));
  }
});

test('bluos xml: refuses absurdly large replies', () => {
  assert.throws(() => parseBluOsXml(`<a>${'x'.repeat(3 * 1024 * 1024)}</a>`), BluOsXmlError);
});

// --- /Status ------------------------------------------------------------------------------------

test('bluos status: a radio stream started on the player (captured)', () => {
  const status = parseStatus(CAPTURED_STATUS_RADIO_STREAM);
  assert.equal(status.etag, '4cf2827ce9e633936dd3cafa71d48b5b');
  assert.equal(status.state, 'stream');
  assert.equal(status.playback, 'playing');
  assert.equal(status.title1, 'RFM - Le Meilleur De La Musique');
  assert.equal(status.title2, '');
  assert.equal(status.title3, '');
  assert.equal(status.service, 'Airable');
  assert.equal(status.serviceName, 'Radio');
  assert.equal(status.serviceType, 'RadioService');
  assert.notEqual(status.streamUrl, null);
  assert.equal(status.canSeek, false);
  assert.equal(status.totlen, null);
  assert.equal(status.secs, 1827);
  assert.equal(status.syncStat, '11');
  assert.equal(status.repeat, 'off');
  assert.equal(status.shuffle, false);
  assert.equal(status.quality, '128');
  assert.equal(status.dirac, true);
  assert.deepEqual(status.volume, { percent: 33, fixed: false, db: -50.3, muted: false, unmutedPercent: null, unmutedDb: null });
  assert.deepEqual(status.actions, []);
  assert.deepEqual(status.unrecognised.sort(), ['cursor', 'indexing', 'mid', 'mode', 'preset_id', 'preset_url', 'sid']);
});

test('bluos status: a stream offers no queue controls and no seek', () => {
  const caps = deriveTransportCapabilities(parseStatus(CAPTURED_STATUS_RADIO_STREAM));
  assert.deepEqual(caps, { idle: false, usesQueue: false, skip: false, back: false, seek: false, shuffle: false, repeat: false });
});

test('bluos status: AirPlay from a phone (captured) — next/previous through actions, no seek', () => {
  const status = parseStatus(CAPTURED_STATUS_AIRPLAY);
  assert.equal(status.playback, 'playing');
  assert.equal(status.service, 'AirPlay');
  assert.equal(status.serviceType, 'Endpoint');
  assert.equal(status.streamUrl, 'AirPlay:airplay_pcm01:pcm/44100/16/2/1');
  assert.equal(status.title1, "Some Artist - Some Title 'Edit'");
  assert.equal(status.title2, '');
  assert.equal(status.artist, 'Some Artist');
  assert.equal(status.totlen, 412);
  assert.equal(status.canSeek, false);
  assert.deepEqual(
    status.actions.map((action) => [action.name, action.url]),
    [
      ['back', '/Action?service=AirPlay&action=Previous'],
      ['skip', '/Action?service=AirPlay&action=Next'],
    ],
  );
  assert.deepEqual(deriveTransportCapabilities(status), {
    idle: false,
    usesQueue: false,
    skip: true,
    back: true,
    seek: false,
    shuffle: false,
    repeat: false,
  });
  assert.ok(status.unrecognised.includes('currentImage'));
  assert.equal(
    resolvePlayerUrl(status.image, ORIGIN),
    'http://192.0.2.10:11000/var/data/airplay/images/p01_0000000000000000.jpg',
    'artwork is a path on the player, served on the API port',
  );
});

test('bluos status: stopped with nothing loaded (captured) is idle — no queue controls', () => {
  const status = parseStatus(CAPTURED_STATUS_IDLE);
  assert.equal(status.playback, 'stopped');
  assert.equal(status.streamUrl, null, 'no streamUrl, yet the queue is not what plays');
  assert.equal(isIdle(status), true);
  assert.deepEqual(deriveTransportCapabilities(status), {
    idle: true,
    usesQueue: false,
    skip: false,
    back: false,
    seek: false,
    shuffle: false,
    repeat: false,
  });
  assert.equal(isIdle(parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'stop'))), false, 'a stopped queue track is not idle');
});

test('bluos status: muted on hardware (captured) — level 0, -100 dB, the level to restore kept', () => {
  const status = parseStatus(CAPTURED_STATUS_AIRPLAY_MUTED);
  assert.deepEqual(status.volume, { percent: 0, fixed: false, db: -100, muted: true, unmutedPercent: 49, unmutedDb: -40.7 });
  assert.equal(status.title2, 'Some Artist');
  assert.equal(status.twolineTitle2, 'Some Artist');
});

test('bluos status: an AirPlay track change passes through a blank pause (captured)', () => {
  const status = parseStatus(CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE);
  assert.equal(status.playback, 'paused');
  assert.equal(status.title1, '', 'a lone space is no title');
  assert.equal(status.totlen, 20, 'reported as is; not the length of any track');
  assert.equal(isIdle(status), false);
  const next = diffStatus(parseStatus(CAPTURED_STATUS_AIRPLAY), status);
  assert.ok(next.includes('playback') && next.includes('track'));
});

test('bluos status: a paused track from the play queue (API example)', () => {
  const status = parseStatus(DOC_STATUS_QUEUE_PAUSED);
  assert.equal(status.playback, 'paused');
  assert.equal(status.streamUrl, null);
  assert.equal(status.title1, 'Perfect');
  assert.equal(status.title2, 'Ed Sheeran');
  assert.equal(status.title3, '÷ (Deluxe)');
  assert.equal(status.totlen, 263);
  assert.equal(status.secs, 35);
  assert.equal(status.song, 19);
  assert.equal(status.pid, 1054);
  assert.equal(status.quality, '320000');
  assert.equal(status.image, '/Artwork?service=Deezer&songid=Deezer%3A142986206');
  assert.equal(status.volume.percent, 4);
  assert.equal(status.volume.db, null);
  assert.equal(status.dirac, null);
  assert.deepEqual(deriveTransportCapabilities(status), {
    idle: false,
    usesQueue: true,
    skip: true,
    back: true,
    seek: true,
    shuffle: true,
    repeat: true,
  });
});

test('bluos status: streaming radio actions decide next and previous (API example)', () => {
  const status = parseStatus(DOC_STATUS_RADIO_ACTIONS);
  assert.deepEqual(
    status.actions.map((action) => [action.name, action.url]),
    [
      ['back', null],
      ['skip', '/Action?service=Slacker&skip=4799148'],
      ['love', '/Action?service=Slacker&love=4799148'],
      ['ban', '/Action?service=Slacker&ban=4799148'],
    ],
  );
  const caps = deriveTransportCapabilities(status);
  assert.equal(caps.skip, true);
  assert.equal(caps.back, false, 'an action without a URL is not available');
  assert.equal(caps.shuffle, false);
});

test('bluos status: canSeek without a track length does not allow seeking', () => {
  const status = parseStatus('<status etag="x"><state>play</state><canSeek>1</canSeek></status>');
  assert.equal(deriveTransportCapabilities(status).seek, false);
});

test('bluos status: a fixed volume is not a level', () => {
  const status = parseStatus(SYNTHETIC_STATUS_FIXED_VOLUME);
  assert.equal(status.volume.fixed, true);
  assert.equal(status.volume.percent, null);
  assert.equal(status.volume.db, 0);
});

test('bluos status: a muted player reports the level unmuting restores', () => {
  const status = parseStatus(SYNTHETIC_STATUS_MUTED);
  assert.deepEqual(status.volume, { percent: 0, fixed: false, db: -100, muted: true, unmutedPercent: 27, unmutedDb: -38.5 });
});

test('bluos status: missing and invalid values read as null, never as a default', () => {
  const status = parseStatus(
    '<status><state>weird</state><volume>150</volume><secs>-3</secs><totlen>0</totlen><song>1.5</song><db>loud</db></status>',
  );
  assert.equal(status.etag, null);
  assert.equal(status.playback, 'unknown');
  assert.equal(status.volume.percent, null);
  assert.equal(status.volume.fixed, false);
  assert.equal(status.volume.db, null);
  assert.equal(status.volume.muted, false);
  assert.equal(status.secs, null);
  assert.equal(status.totlen, null);
  assert.equal(status.song, null);
  assert.equal(status.syncStat, null);
  assert.equal(status.shuffle, null);
  assert.equal(status.repeat, null);
  assert.equal(status.image, null);
});

test('bluos status: playback states fold as the API describes', () => {
  const playback = (state: string) => parseStatus(`<status><state>${state}</state></status>`).playback;
  assert.equal(playback('play'), 'playing');
  assert.equal(playback('stream'), 'playing');
  assert.equal(playback('pause'), 'paused');
  assert.equal(playback('stop'), 'stopped');
  assert.equal(playback('connecting'), 'connecting');
  assert.equal(playback(''), 'unknown');
});

test('bluos status: refuses a reply that is not a status', () => {
  assert.throws(() => parseStatus('<volume>3</volume>'), BluOsParseError);
  assert.throws(() => parseStatus('<status><state>play</state>'), BluOsParseError);
  assert.throws(() => parseStatus('<html><body>Moved</body></html>'), BluOsParseError);
});

// --- Other replies ------------------------------------------------------------------------------

test('bluos sync status: a standalone player (captured)', () => {
  const sync = parseSyncStatus(CAPTURED_SYNCSTATUS_STANDALONE);
  assert.equal(sync.etag, '11');
  assert.equal(sync.syncStat, '11');
  assert.equal(sync.name, 'Living Room');
  assert.equal(sync.brand, 'NAD');
  assert.equal(sync.model, 'M10v3');
  assert.equal(sync.modelName, 'M10 V3');
  assert.equal(sync.deviceClass, 'streamer-amplifier');
  assert.equal(sync.firmware, '4.18.26');
  assert.equal(sync.schemaVersion, 36);
  assert.equal(sync.id, '192.0.2.10:11000');
  assert.equal(sync.initialized, true);
  assert.equal(sync.volume.percent, 33);
  assert.equal(sync.volume.db, -50.3);
  assert.equal(sync.primary, null);
  assert.deepEqual(sync.secondaries, []);
});

test('bluos sync status: group primary and secondary', () => {
  const primary = parseSyncStatus(DOC_SYNCSTATUS_GROUP_PRIMARY);
  assert.equal(primary.group, 'PULSE-0278 + 2');
  assert.deepEqual(primary.secondaries, [
    { host: '192.0.2.153', port: 11000 },
    { host: '192.0.2.234', port: 11000 },
  ]);
  const secondary = parseSyncStatus(SYNTHETIC_SYNCSTATUS_SECONDARY);
  assert.deepEqual(secondary.primary, { host: '192.0.2.100', port: 11000, reconnecting: true });
});

test('bluos volume: the answer to a volume command is used only when it states level and mute', () => {
  // As the M10 answered (etag shortened).
  const level = volumeFromCommandReply(parseBluOsXml('<volume db="-40.1" offsetDb="16" mute="0" etag="e" source="">50</volume>'));
  assert.deepEqual(level && { percent: level.percent, muted: level.muted, db: level.db }, { percent: 50, muted: false, db: -40.1 });
  const muted = volumeFromCommandReply(
    parseBluOsXml('<volume db="-100" mute="1" muteVolume="49" muteDb="-40.7" offsetDb="16" etag="e" source="">0</volume>'),
  );
  assert.deepEqual(muted && { percent: muted.percent, muted: muted.muted, back: muted.unmutedPercent }, {
    percent: 0,
    muted: true,
    back: 49,
  });
  assert.equal(volumeFromCommandReply(parseBluOsXml('<volume db="-90" mute="0">-1</volume>'))?.fixed, true);

  assert.equal(volumeFromCommandReply(null), null, 'not XML');
  assert.equal(volumeFromCommandReply(parseBluOsXml('<volume>50</volume>')), null, 'mute not stated');
  assert.equal(volumeFromCommandReply(parseBluOsXml('<state>pause</state>')), null, 'not a volume answer');
  assert.equal(volumeFromCommandReply(parseBluOsXml('<volume mute="0">loud</volume>')), null, 'no usable level');
});

test('bluos volume: a captured answer and the documented mute answer', () => {
  const volume = volumeFromCommandReply(parseBluOsXml(CAPTURED_VOLUME));
  assert.ok(volume);
  assert.equal(volume.percent, 33);
  assert.equal(volume.db, -50.3);
  assert.equal(volume.muted, false);
  const muted = volumeFromCommandReply(parseBluOsXml(DOC_VOLUME_MUTED));
  assert.ok(muted);
  assert.equal(muted.muted, true);
  assert.equal(muted.percent, 0);
  assert.equal(muted.db, -100);
  assert.equal(muted.unmutedPercent, 11);
  assert.equal(muted.unmutedDb, -43.1);
});

test('bluos presets (captured)', () => {
  const presets = parsePresets(CAPTURED_PRESETS);
  assert.equal(presets.prid, 0);
  assert.deepEqual(
    presets.presets.map((preset) => [preset.id, preset.name, preset.url]),
    [
      [1, 'FIP', 'Airable:radio:https://0000000000.airable.io/radio/station/2222222222222222'],
      [2, 'The Main Mix', 'RadioParadise:/0:20'],
      [5, 'RTS Couleur 3', 'TuneIn:s15474'],
    ],
  );
});

// --- Derived readings ---------------------------------------------------------------------------

test('bluos position: advances while playing, holds while paused, stops at the track length', () => {
  const playing = parseStatus(SYNTHETIC_STATUS_MUTED); // play, secs 10, totlen 200
  assert.equal(estimatePositionSeconds(playing, 1_000, 6_000), 15);
  assert.equal(estimatePositionSeconds(playing, 1_000, 1_000_000), 200);
  assert.equal(estimatePositionSeconds(playing, 5_000, 1_000), 10, 'a clock going backwards does not rewind');
  const paused = parseStatus(DOC_STATUS_QUEUE_PAUSED);
  assert.equal(estimatePositionSeconds(paused, 0, 60_000), 35);
  const live = parseStatus(CAPTURED_STATUS_RADIO_STREAM);
  assert.equal(estimatePositionSeconds(live, 0, 10_000), 1837, 'a live stream has no length to stop at');
});

// Seen on the M10: a live programme sent over AirPlay by a radio app reported `secs` 0
// for minutes, with no `totlen`. The zone counted 36, 38, 40 s from the last volume step anyway.
test('bluos position: a player that counts nothing is not counted for', () => {
  const liveAirPlay = parseStatus(
    CAPTURED_STATUS_AIRPLAY.replace('<secs>267</secs>', '<secs>0</secs>').replace('<totlen>412</totlen>', ''),
  );
  assert.equal(liveAirPlay.playback, 'playing');
  assert.equal(liveAirPlay.totlen, null);
  assert.equal(estimatePositionSeconds(liveAirPlay, 0, 40_000), 0);
  // The zone counts that one itself, from its start (`bluOsZonePatch`).
  assert.equal(countsNoPosition(liveAirPlay), true);
  assert.equal(countsNoPosition(parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'secs', '0'))), true);
  // A track that has just begun still advances: it has a length.
  const trackStart = parseStatus(CAPTURED_STATUS_AIRPLAY.replace('<secs>267</secs>', '<secs>0</secs>'));
  assert.equal(estimatePositionSeconds(trackStart, 0, 5_000), 5);
  assert.equal(countsNoPosition(trackStart), false);
  // And a stream that counts its own seconds is advanced from them.
  const counting = parseStatus(CAPTURED_STATUS_AIRPLAY.replace('<secs>267</secs>', '<secs>52</secs>').replace('<totlen>412</totlen>', ''));
  assert.equal(estimatePositionSeconds(counting, 0, 8_000), 60);
  assert.equal(countsNoPosition(counting), false);
  assert.equal(countsNoPosition(parseStatus(withElement(withElement(CAPTURED_STATUS_RADIO_STREAM, 'secs', '0'), 'state', 'pause'))), false);
});

test('bluos diff: names what changed and ignores position and etag', () => {
  const base = parseStatus(CAPTURED_STATUS_RADIO_STREAM);
  assert.deepEqual(diffStatus(null, base), []);
  assert.deepEqual(diffStatus(base, parseStatus(withEtag(withElement(CAPTURED_STATUS_RADIO_STREAM, 'secs', '1900'), 'other'))), []);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', '35'))), ['volume']);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'db', '-48'))), ['volume']);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'mute', '1'))), ['mute']);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'state', 'pause'))), ['playback']);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'title1', 'Next show'))), ['track']);
  assert.deepEqual(diffStatus(base, parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'syncStat', '12'))), ['sync']);
  const toQueue = diffStatus(base, parseStatus(DOC_STATUS_QUEUE_PAUSED));
  for (const change of ['playback', 'volume', 'track', 'source', 'capabilities', 'queue', 'sync'] as const) {
    assert.ok(toQueue.includes(change), change);
  }
});

test('bluos urls: relative artwork resolves on the player and skips its redirect', () => {
  assert.equal(
    resolvePlayerUrl('/Artwork?service=Deezer&songid=Deezer%3A142986206', ORIGIN),
    'http://192.0.2.10:11000/Artwork?service=Deezer&songid=Deezer%3A142986206&followRedirects=1',
  );
  assert.equal(resolvePlayerUrl('/Artwork?x=1&followRedirects=1', ORIGIN), 'http://192.0.2.10:11000/Artwork?x=1&followRedirects=1');
  assert.equal(resolvePlayerUrl('/Sources/images/DeezerIcon.png', ORIGIN), 'http://192.0.2.10:11000/Sources/images/DeezerIcon.png');
  assert.equal(resolvePlayerUrl('http://static.airable.io/49/79/555781.png', ORIGIN), 'http://static.airable.io/49/79/555781.png');
  assert.equal(resolvePlayerUrl('https://cdn.example/Artwork?a=1', ORIGIN), 'https://cdn.example/Artwork?a=1');
  assert.equal(resolvePlayerUrl('//cdn.example/a.png', ORIGIN), 'http://cdn.example/a.png');
  assert.equal(resolvePlayerUrl('javascript:alert(1)', ORIGIN), null);
  assert.equal(resolvePlayerUrl('file:///etc/passwd', ORIGIN), null);
  assert.equal(resolvePlayerUrl('', ORIGIN), null);
  assert.equal(resolvePlayerUrl(null, ORIGIN), null);
});
