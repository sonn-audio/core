import assert from 'node:assert/strict';
import { test } from './testHarness';
import { HOST_MINISERVER_ENV, hostMiniserverUrl } from '../src/shared/hostMiniserver';
import { isAdminLoginRequired } from '../src/application/auth/localUsers';
import { miniserverBaseUrlForLogin } from '../src/adapters/http/adminApi/auth/miniserverAuthClient';
import { ConfigRepository } from '../src/application/config/configRepository';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { StoragePort } from '../src/ports/StoragePort';
import type { AudioServerConfig } from '../src/domain/config/types';

// A host that runs the server for a Loxone owner names the Miniserver. That makes a new
// installation a Loxone one from its first start, with that Miniserver's users signing in,
// and changes nothing an owner has already chosen.

async function withMiniserver<T>(value: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env[HOST_MINISERVER_ENV];
  if (value === undefined) delete process.env[HOST_MINISERVER_ENV];
  else process.env[HOST_MINISERVER_ENV] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[HOST_MINISERVER_ENV];
    else process.env[HOST_MINISERVER_ENV] = previous;
  }
}

function portFor(audioserver: Record<string, unknown>, miniserver?: Record<string, unknown>) {
  const cfg = { system: { audioserver, miniserver, users: [] } } as unknown as AudioServerConfig;
  return { cfg, port: { getConfig: () => cfg } as unknown as ConfigPort };
}

/** Loads a configuration from what is "on disk": null for an installation that has none yet. */
async function load(stored: unknown): Promise<AudioServerConfig> {
  const storage = {
    readJson: async (_path: string, fallback: unknown) =>
      stored === null ? fallback : JSON.parse(JSON.stringify(stored)),
    writeJson: async () => {},
  } as unknown as StoragePort;
  return new ConfigRepository(storage).load();
}

test('host miniserver: a host, a host with a port and a full address are all read', async () => {
  const read = (value: string | undefined) => withMiniserver(value, () => hostMiniserverUrl());
  assert.equal(await read(undefined), null);
  assert.equal(await read('  '), null);
  assert.equal(await read('192.168.1.77'), 'http://192.168.1.77');
  assert.equal(await read(' 192.168.1.77:8080 '), 'http://192.168.1.77:8080');
  assert.equal(await read('http://192.168.1.77:80/'), 'http://192.168.1.77');
  assert.equal(await read('https://miniserver.example'), 'https://miniserver.example');
  assert.equal(await read('https://miniserver.example:8443'), 'https://miniserver.example:8443');
});

test('host miniserver: what is not a plain address is ignored', async () => {
  const read = (value: string) => withMiniserver(value, () => hostMiniserverUrl());
  assert.equal(await read('ftp://192.168.1.77'), null);
  assert.equal(await read('http://user:secret@192.168.1.77'), null);
  assert.equal(await read('http://192.168.1.77/jdev'), null);
  assert.equal(await read('http://'), null);
});

test('host miniserver: a new installation starts as a Loxone one, past the first run', async () => {
  const named = await withMiniserver('192.168.1.77', () => load(null));
  assert.equal(named.system.audioserver.loxoneEnabled, true);
  assert.equal(named.system.audioserver.setupComplete, true);
  assert.equal(named.system.audioserver.paired, false);

  const unnamed = await withMiniserver(undefined, () => load(null));
  assert.equal(unnamed.system.audioserver.loxoneEnabled, false);
  assert.equal(unnamed.system.audioserver.setupComplete, false);
});

test('host miniserver: what an owner chose is kept', async () => {
  const fresh = await withMiniserver(undefined, () => load(null));
  const off = JSON.parse(JSON.stringify(fresh)) as AudioServerConfig;
  off.system.audioserver.loxoneEnabled = false;
  off.system.audioserver.setupComplete = true;
  const again = await withMiniserver('192.168.1.77', () => load(off));
  assert.equal(again.system.audioserver.loxoneEnabled, false);

  // An installation from before the two flags existed, set up as a server on its own.
  const old = JSON.parse(JSON.stringify(fresh)) as AudioServerConfig;
  delete old.system.audioserver.loxoneEnabled;
  delete old.system.audioserver.setupComplete;
  old.system.audioserver.mode = 'standalone';
  const migrated = await withMiniserver('192.168.1.77', () => load(old));
  assert.equal(migrated.system.audioserver.loxoneEnabled, false);
  assert.equal(migrated.system.audioserver.setupComplete, true);
});

test('host miniserver: a login is asked for before any Miniserver has paired', async () => {
  const unpaired = portFor({ paired: false, loxoneEnabled: true }).port;
  assert.equal(await withMiniserver(undefined, () => isAdminLoginRequired(unpaired)), false);
  assert.equal(await withMiniserver('192.168.1.77', () => isAdminLoginRequired(unpaired)), true);
  // Loxone switched off: nobody could sign in that way, so naming a Miniserver asks for nothing.
  const off = portFor({ paired: false, loxoneEnabled: false }).port;
  assert.equal(await withMiniserver('192.168.1.77', () => isAdminLoginRequired(off)), false);
});

test('host miniserver: a login goes to the named Miniserver until one has paired, then to that one', async () => {
  const before = portFor({}, { ip: '', port: 80, protocol: 'http' }).cfg;
  const after = portFor({}, { ip: '192.168.1.50', port: 80, protocol: 'http' }).cfg;
  assert.equal(await withMiniserver(undefined, () => miniserverBaseUrlForLogin(before)), '');
  assert.equal(
    await withMiniserver('192.168.1.77:8080', () => miniserverBaseUrlForLogin(before)),
    'http://192.168.1.77:8080',
  );
  assert.equal(
    await withMiniserver('192.168.1.77:8080', () => miniserverBaseUrlForLogin(after)),
    'http://192.168.1.50',
  );
});
