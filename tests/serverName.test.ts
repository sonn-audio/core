import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ConfigRepository } from '../src/application/config/configRepository';
import { defaultServerName, isOwnServerName } from '../src/domain/config/serverName';
import type { AudioServerConfig } from '../src/domain/config/types';

/**
 * A server names itself.
 *
 * It used to be "Unconfigured" until a Miniserver named it, from the days a Miniserver was needed.
 * One that runs without a Miniserver, or has not paired yet, announced itself under that word on
 * the network and in every app that lists servers.
 */
async function loaded(audioserver: Record<string, unknown>): Promise<AudioServerConfig> {
  const storage = {
    readJson: async () => ({ system: { audioserver } }),
    writeJson: async () => {},
    list: async () => [],
    remove: async () => {},
  };
  return new ConfigRepository(storage as never).load();
}

test('a server is named for the product and the end of its serial', () => {
  assert.equal(defaultServerName('50:4f:94:0e:54:97'), 'sonn core 0E5497');
  assert.equal(defaultServerName('504F940E5497'), 'sonn core 0E5497');
  assert.equal(defaultServerName(undefined), 'sonn core');
});

test('a name somebody gave is not the server\'s own', () => {
  assert.equal(isOwnServerName(undefined), true);
  assert.equal(isOwnServerName('  '), true);
  assert.equal(isOwnServerName('Unconfigured'), true);
  assert.equal(isOwnServerName('sonn core 0E5497'), true);
  assert.equal(isOwnServerName('Audioserver'), false);
  assert.equal(isOwnServerName('Sonn core keuken'), false);
});

test('an installation from before is no longer called Unconfigured', async () => {
  const cfg = await loaded({ macId: '504F940E5497', name: 'Unconfigured' });
  assert.equal(cfg.system.audioserver.name, 'sonn core 0E5497');
});

test('a server without a name gets its own', async () => {
  const cfg = await loaded({ macId: '504F940E5497' });
  assert.equal(cfg.system.audioserver.name, 'sonn core 0E5497');
});

test('the name a Miniserver gave is kept', async () => {
  const cfg = await loaded({ macId: '504F940E5497', name: 'Audioserver', paired: true });
  assert.equal(cfg.system.audioserver.name, 'Audioserver');
});

test('its own name follows a serial that changed', async () => {
  const cfg = await loaded({ macId: '504F94AABBCC', name: 'sonn core 0E5497' });
  assert.equal(cfg.system.audioserver.name, 'sonn core AABBCC');
});
