import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from './testHarness';
import { WebdavAuthenticator } from '../src/adapters/webdav/webdavAuthenticator';
import { MiniserverAuthError } from '../src/adapters/http/adminApi/auth/types';
import type { MiniserverAuthClient } from '../src/adapters/http/adminApi/auth/miniserverAuthClient';
import type { ConfigPort } from '../src/ports/ConfigPort';

// The share is writable, so an account that no longer exists must not open it.

function makeAuth(options: { source?: 'loxone'; answer?: MiniserverAuthError; paired?: boolean }) {
  const cfg = {
    system: {
      audioserver: { paired: options.paired ?? true },
      miniserver: { ip: '192.168.1.200', port: 80, protocol: 'http' },
      users: [{ username: 'anna', password: 'huis123', source: options.source }],
    },
  };
  let asked = 0;
  const client = {
    verifyCredentials: async () => {
      asked += 1;
      if (options.answer) throw options.answer;
      return { tokenRights: 0 };
    },
  } as unknown as MiniserverAuthClient;
  const auth = new WebdavAuthenticator({ getConfig: () => cfg } as unknown as ConfigPort, client);
  const login = (password = 'huis123') =>
    auth.authenticate({
      headers: { authorization: `Basic ${Buffer.from(`anna:${password}`).toString('base64')}` },
    } as IncomingMessage);
  return { login, asked: () => asked };
}

const REFUSED = new MiniserverAuthError('invalid-credentials', 'no');
const AWAY = new MiniserverAuthError('miniserver-unreachable', 'down');

test('webdav auth: a recorded Miniserver account is checked there once, not per request', async () => {
  const { login, asked } = makeAuth({ source: 'loxone' });
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await login(), 'anna');
  }
  assert.equal(asked(), 1);
  assert.equal(await login('fout'), null);
});

test('webdav auth: an account the Miniserver no longer accepts is refused', async () => {
  const { login } = makeAuth({ source: 'loxone', answer: REFUSED });
  assert.equal(await login(), null);
  assert.equal(await login(), null, 'also from the cache');
});

test('webdav auth: a recorded account keeps working while the Miniserver is away', async () => {
  const { login } = makeAuth({ source: 'loxone', answer: AWAY });
  assert.equal(await login(), 'anna');
});

test('webdav auth: an account made by hand never asks the Miniserver', async () => {
  const { login, asked } = makeAuth({ answer: REFUSED });
  assert.equal(await login(), 'anna');
  assert.equal(asked(), 0);
});

test('webdav auth: without a paired Miniserver the record is enough', async () => {
  const { login, asked } = makeAuth({ source: 'loxone', answer: REFUSED, paired: false });
  assert.equal(await login(), 'anna');
  assert.equal(asked(), 0);
});
