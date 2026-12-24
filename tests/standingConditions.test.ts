import assert from 'node:assert/strict';
import { test } from './testHarness';
import { StandingConditions } from '../src/shared/conditions/standingConditions';
import { collectConditions } from '../src/adapters/http/adminApi/misc/miscHandlers';
import {
  lastMiniserverConfig,
  recordMiniserverConfig,
  resetMiniserverConfigRecord,
} from '../src/shared/conditions/miniserverConfigRecord';

// What is wrong now, as opposed to what went wrong at some moment: raised by whoever finds it,
// cleared by whoever sees it work again.

test('a condition stands from the first time it is raised until it is cleared', () => {
  const conditions = new StandingConditions();
  conditions.raise('share', '7', 'NAS', 'host is down', 1000);
  conditions.raise('share', '7', '', 'permission denied', 5000);

  assert.deepEqual(conditions.list(), [
    { kind: 'share', id: '7', subject: 'NAS', detail: 'permission denied', since: 1000 },
  ]);

  conditions.clear('share', '7');
  assert.deepEqual(conditions.list(), []);
});

test('conditions are listed oldest first, and a kind can be cut back to what still exists', () => {
  const conditions = new StandingConditions();
  conditions.raise('share', '2', 'Attic', 'gone', 3000);
  conditions.raise('library-scan', 'library', '', 'disk full', 1000);
  conditions.raise('share', '1', 'NAS', 'gone', 2000);

  assert.deepEqual(conditions.list().map((entry) => `${entry.kind}:${entry.id}`), [
    'library-scan:library',
    'share:1',
    'share:2',
  ]);

  conditions.keepOnly('share', ['1']);
  assert.deepEqual(conditions.list().map((entry) => `${entry.kind}:${entry.id}`), ['library-scan:library', 'share:1']);
});

function configPort(config: Record<string, unknown>) {
  return { getConfig: () => config } as never;
}

test('an account its service refuses is listed with what was raised', () => {
  const listed = collectConditions(
    {
      configPort: configPort({ content: {}, system: { adminui: { users: [] } } }),
      accountsRefused: () => [{ id: 'acc-1', provider: 'applemusic', name: 'Home' }],
    },
    9000,
  );
  assert.deepEqual(
    listed.filter((entry) => entry.kind === 'account'),
    [{ kind: 'account', id: 'acc-1', subject: 'Home', detail: 'applemusic', since: 9000 }],
  );
});

test('a drive that is on with no account to open it is listed', () => {
  const kinds = (webdav: boolean) =>
    collectConditions({ configPort: configPort({ content: { webdav: { enabled: webdav } }, system: {} }) }, 1).map(
      (entry) => entry.kind,
    );
  assert.ok(kinds(true).includes('webdav'));
  assert.ok(!kinds(false).includes('webdav'));
});

test('the last config from the Miniserver is remembered with what became of it', () => {
  resetMiniserverConfigRecord();
  assert.equal(lastMiniserverConfig(), null);
  recordMiniserverConfig('rejected', 'Unexpected end of JSON input', 4000);
  assert.deepEqual(lastMiniserverConfig(), { at: 4000, outcome: 'rejected', detail: 'Unexpected end of JSON input' });
  recordMiniserverConfig('applied', '', 5000);
  assert.deepEqual(lastMiniserverConfig(), { at: 5000, outcome: 'applied', detail: '' });
  resetMiniserverConfigRecord();
});
