import assert from 'node:assert/strict';
import { test } from './testHarness';
import { pickTuneInStream } from '../src/adapters/content/providers/tunein/tuneinStreams';

const stream = (url: string, media_type: string, bitrate: number, reliability: number) => ({
  element: 'audio', url, media_type, bitrate, reliability,
});

test('a tunein station plays its best stream, not the first one listed', () => {
  // NPO Radio 2, as TuneIn lists it.
  assert.equal(
    pickTuneInStream([stream('aac', 'aac', 63, 62), stream('mp3', 'mp3', 192, 56), stream('low', 'mp3', 96, 49)]),
    'mp3',
  );
});

test('aac wins from an mp3 of a slightly higher bitrate', () => {
  assert.equal(pickTuneInStream([stream('mp3', 'mp3', 128, 98), stream('aac', 'aac', 95, 98)]), 'aac');
});

test('a high bitrate does not make up for a stream that rarely works', () => {
  // NPO 3FM: the same mp3 twice, one of which TuneIn found up 40% of the time.
  assert.equal(
    pickTuneInStream([stream('bad', 'mp3', 320, 40), stream('aac', 'aac', 64, 99), stream('good', 'mp3', 192, 99)]),
    'good',
  );
});

test('equal streams keep the order tunein gave them, and none is null', () => {
  assert.equal(pickTuneInStream([stream('https', 'hls', 96, 100), stream('http', 'hls', 96, 100)]), 'https');
  assert.equal(pickTuneInStream([{ url: 'only' }]), 'only');
  assert.equal(pickTuneInStream([{ element: 'audio' }, null]), null);
});
