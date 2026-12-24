import assert from 'node:assert/strict';
import { test } from './testHarness';
import { readHostSettings } from '../src/shared/hostSettings';

// What the host fixes from outside is told to the admin screen, so a setting that will not
// change says why.

test('only the variables that are set are told, and a secret is not shown', () => {
  assert.deepEqual(
    readHostSettings({
      SONN_LOXONE_MINISERVER: ' 192.168.1.200 ',
      SONN_LOG_LEVEL: '',
      SONN_TIDAL_CLIENT_SECRET: 'not-for-the-screen',
      HOME: '/root',
    }),
    [
      { env: 'SONN_LOXONE_MINISERVER', value: '192.168.1.200' },
      { env: 'SONN_TIDAL_CLIENT_SECRET', value: '' },
    ],
  );
});

test('a host that fixes nothing has nothing to tell', () => {
  assert.deepEqual(readHostSettings({}), []);
});
