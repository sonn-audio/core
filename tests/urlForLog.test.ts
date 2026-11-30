import assert from 'node:assert/strict';
import { test } from './testHarness';
import { urlForLog } from '../src/shared/logging/urlForLog';

test('a url goes into the log without its query string (#478)', () => {
  assert.equal(urlForLog('https://img.radioparadise.com/covers/l/11253.jpg?cb=2'), 'https://img.radioparadise.com/covers/l/11253.jpg');
  assert.equal(urlForLog('https://i.scdn.co/image/abc#x'), 'https://i.scdn.co/image/abc');
  assert.equal(urlForLog('/covers/zone/2.jpg?token=secret'), '/covers/zone/2.jpg');
  assert.equal(urlForLog('data:image/png;base64,AAAA'), 'data:…');
  assert.equal(urlForLog(''), '');
  assert.equal(urlForLog(undefined), '');
});
