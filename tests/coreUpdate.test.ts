import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { overrideInstallDirForTests } from '../src/shared/paths';
import { channelOfVersion, readBuildChannel, readBuildVersion, readPackageVersion } from '../src/shared/serverVersion';
import {
  MAX_START_ATTEMPTS,
  confirmRunningCore,
  readBaseVersion,
  readCorePointer,
  readFailedCoreVersion,
  selectCoreToRun,
  versionDir,
  versionPackageDir,
  writeCorePointer,
} from '../src/shared/coreVersions';
import {
  listCoreVersions,
  performCoreUpdate,
  pickChannelVersion,
  resolveCoreVersion,
  type CommandResult,
  type CoreUpdateDeps,
} from '../src/adapters/http/adminApi/misc/coreUpdate';
import type { ComponentLogger } from '../src/shared/logging/logger';

// The core is updated by installing another version of its package beside the one that runs,
// and a launcher picks between them at start. What these tests hold on to is that the version
// the installation was built as is never touched, so there is always something to fall back on.

const quiet = { info() {}, warn() {}, debug() {}, error() {} } as unknown as ComponentLogger;
const ok: CommandResult = { code: 0, stdout: '', stderr: '' };

type Installation = { host: string; base: string; commands: string[][]; deps: CoreUpdateDeps };

/** A base installation of `baseVersion`, started from a host directory of its own. */
async function installation(
  baseVersion: string,
  fn: (it: Installation) => Promise<void> | void,
  options: { tags?: Record<string, string>; npmFails?: boolean; checkFails?: boolean } = {},
): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sonn-update-')));
  const host = path.join(root, 'host');
  const base = path.join(root, 'base');
  fs.mkdirSync(host);
  fs.mkdirSync(base);
  fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ version: baseVersion }));
  const commands: string[][] = [];
  const deps: CoreUpdateDeps = {
    log: quiet,
    fetchJson: async (url) => {
      assert.ok(url.endsWith('/dist-tags'), `unexpected lookup ${url}`);
      return options.tags ?? {};
    },
    run: async (command, args, cwd) => {
      commands.push([command, ...args]);
      if (command === 'npm') {
        if (options.npmFails) {
          return { code: 1, stdout: '', stderr: 'E404 no such version' };
        }
        // What npm leaves behind: the package, under the directory it was run in.
        const version = (args[args.length - 1] ?? '').split('@').pop() ?? '';
        const packageDir = path.join(cwd, 'node_modules', '@sonn-audio', 'core');
        fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ version }));
        fs.writeFileSync(path.join(packageDir, 'dist', 'server.js'), '');
        return ok;
      }
      return options.checkFails ? { code: 1, stdout: '', stderr: 'Cannot find module better-sqlite3' } : ok;
    },
  };
  const previousCwd = process.cwd();
  const saved = { channel: process.env.BUILD_CHANNEL, stamp: process.env.BUILD_TIMESTAMP, forced: process.env.SERVER_RELEASE_CHANNEL };
  delete process.env.BUILD_CHANNEL;
  delete process.env.BUILD_TIMESTAMP;
  delete process.env.SERVER_RELEASE_CHANNEL;
  try {
    process.chdir(host);
    overrideInstallDirForTests(base);
    await fn({ host, base, commands, deps });
  } finally {
    overrideInstallDirForTests(null);
    process.chdir(previousCwd);
    for (const [key, value] of [['BUILD_CHANNEL', saved.channel], ['BUILD_TIMESTAMP', saved.stamp], ['SERVER_RELEASE_CHANNEL', saved.forced]] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The same installation, seen from the version an update installed. */
async function runningAs<T>(version: string, base: string, fn: () => T | Promise<T>): Promise<T> {
  overrideInstallDirForTests(versionPackageDir(version));
  try {
    return await fn();
  } finally {
    overrideInstallDirForTests(base);
  }
}

test('a version says which channel it belongs to', () => {
  assert.equal(channelOfVersion('4.0.0'), 'stable');
  assert.equal(channelOfVersion('4.0.0-beta.26'), 'beta');
  assert.equal(channelOfVersion('4.0.0-dev.20261206112109'), 'dev');
  assert.equal(channelOfVersion('4.0.1-dev.20270101000000'), 'dev');
  assert.equal(channelOfVersion('4.0.0-beta.25.dev.20261206111310'), 'dev', 'the first dev build, named the old way');
  assert.equal(channelOfVersion('4.0.0-devel.1'), 'beta', 'only the identifier dev, not a word that starts with it');
});

test('a dev build is not stamped twice: its version is its build time already', async () => {
  await installation('4.0.0-dev.20261206112706', () => {
    process.env.BUILD_TIMESTAMP = 'dev-20261206112706';
    assert.equal(readBuildVersion(), '4.0.0-dev.20261206112706');
  });
  await installation('4.0.0-beta.25', () => {
    process.env.BUILD_TIMESTAMP = 'dev-20261206112706';
    assert.equal(readBuildVersion(), '4.0.0-beta.25+dev-20261206112706', 'an image built before dev builds had a version of their own');
  });
});

test('a channel offers the newest version that belongs on it', () => {
  const tags = { latest: '4.0.0', beta: '4.0.0-beta.26', dev: '4.0.1-dev.20270101000000' };
  assert.equal(pickChannelVersion(tags, 'stable'), '4.0.0');
  assert.equal(pickChannelVersion(tags, 'beta'), '4.0.0', 'after a release, beta installations get the release');
  assert.equal(pickChannelVersion({ ...tags, beta: '4.1.0-beta.1' }, 'beta'), '4.1.0-beta.1');
  assert.equal(pickChannelVersion(tags, 'dev'), '4.0.1-dev.20270101000000');

  // npm puts whatever is published without a tag on `latest`, and that has been a dev build.
  const stray = { latest: '4.0.0-beta.25.dev.20261206111310', beta: '4.0.0-beta.26' };
  assert.equal(pickChannelVersion(stray, 'stable'), null, 'a stable installation does not take a prerelease');
  assert.equal(pickChannelVersion(stray, 'beta'), '4.0.0-beta.26');
  assert.equal(pickChannelVersion({ beta: '4.0.0-dev.1' }, 'beta'), null);
});

test('what is asked for becomes a version: said outright, or the newest on a channel', async () => {
  await installation('4.0.0-beta.25', async ({ deps }) => {
    assert.equal(await resolveCoreVersion('v4.0.0-beta.24', deps.fetchJson), '4.0.0-beta.24', 'a release tag');
    assert.equal(await resolveCoreVersion('4.0.0-beta.24', deps.fetchJson), '4.0.0-beta.24');
    assert.equal(await resolveCoreVersion(undefined, deps.fetchJson), '4.0.0-beta.26', 'a beta follows beta');
    assert.equal(await resolveCoreVersion('latest', deps.fetchJson), '4.0.0-beta.26');
    assert.equal(await resolveCoreVersion('dev', deps.fetchJson), '4.0.0-dev.20261207000000');
    await assert.rejects(resolveCoreVersion('stable', deps.fetchJson), /no stable version/);
    await assert.rejects(resolveCoreVersion('../../etc', deps.fetchJson), /neither a version nor a channel/);
  }, { tags: { beta: '4.0.0-beta.26', dev: '4.0.0-dev.20261207000000' } });
});

test('an update installs the version beside the base and the next start hands over to it', async () => {
  await installation('4.0.0-beta.25', async ({ host, base, commands, deps }) => {
    assert.deepEqual(selectCoreToRun(), { server: null, version: '4.0.0-beta.25' });

    const result = await performCoreUpdate(undefined, true, deps);
    assert.equal(result.ok, true);
    assert.equal(result.release, '4.0.0-beta.26');
    assert.equal(result.restartRequired, true);
    assert.equal(result.willRestart, true);
    assert.deepEqual(commands[0], [
      'npm', 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error',
      '@sonn-audio/core@4.0.0-beta.26',
    ]);
    assert.deepEqual(fs.readdirSync(base), ['package.json'], 'the base is not written to');
    assert.deepEqual(readCorePointer(), { version: '4.0.0-beta.26', base: '4.0.0-beta.25', state: 'pending', attempts: 0 });

    const selected = selectCoreToRun();
    assert.equal(selected.version, '4.0.0-beta.26');
    assert.equal(selected.server, path.join(host, 'versions', '4.0.0-beta.26', 'node_modules', '@sonn-audio', 'core', 'dist', 'server.js'));

    // The new version becomes ready, and from then on a restart is an ordinary restart.
    await runningAs('4.0.0-beta.26', base, () => {
      assert.equal(readPackageVersion(), '4.0.0-beta.26');
      assert.equal(readBaseVersion(), '4.0.0-beta.25');
      assert.equal(readBuildChannel(), 'beta', 'it is the channel its number says');
      confirmRunningCore();
    });
    assert.equal(readCorePointer()?.state, 'confirmed');
    for (let start = 0; start < 5; start += 1) {
      assert.equal(selectCoreToRun().version, '4.0.0-beta.26');
    }
  }, { tags: { beta: '4.0.0-beta.26' } });
});

test('a version that does not become ready gets two starts, then the base runs again', async () => {
  await installation('4.0.0-beta.25', async ({ deps }) => {
    await performCoreUpdate('4.0.0-beta.26', true, deps);

    for (let start = 1; start <= MAX_START_ATTEMPTS; start += 1) {
      assert.equal(selectCoreToRun().version, '4.0.0-beta.26', `start ${start} goes to the new version`);
    }
    const fallback = selectCoreToRun();
    assert.equal(fallback.server, null);
    assert.equal(fallback.version, '4.0.0-beta.25');
    assert.match(fallback.note ?? '', /4\.0\.0-beta\.26 did not become ready/);
    assert.equal(readFailedCoreVersion(), '4.0.0-beta.26', 'and the admin UI can say which version it was');
    assert.equal(selectCoreToRun().version, '4.0.0-beta.25', 'it stays on the base');

    // Asking for the same version again is a new attempt, not a no-op.
    const again = await performCoreUpdate('4.0.0-beta.26', true, deps);
    assert.equal(again.restartRequired, true);
    assert.equal(readCorePointer()?.state, 'pending');
    assert.equal(readFailedCoreVersion(), null);
  });
});

test('going back to an older version is the same step, and back to the base needs no install', async () => {
  await installation('4.0.0-beta.25', async ({ base, commands, deps }) => {
    await performCoreUpdate('4.0.0-beta.26', true, deps);
    await runningAs('4.0.0-beta.26', base, confirmRunningCore);

    // From the installed 26 to an older 24: installed like any other, 26 removed once 24 runs.
    await runningAs('4.0.0-beta.26', base, () => performCoreUpdate('4.0.0-beta.24', true, deps));
    assert.equal(readCorePointer()?.version, '4.0.0-beta.24');
    assert.equal(readCorePointer()?.base, '4.0.0-beta.25', 'the base is still the base');
    assert.equal(selectCoreToRun().version, '4.0.0-beta.24');
    await runningAs('4.0.0-beta.24', base, confirmRunningCore);
    assert.equal(fs.existsSync(versionDir('4.0.0-beta.26')), false);

    // And to the base itself: nothing to install, the choice is simply dropped.
    const installs = commands.filter((command) => command[0] === 'npm').length;
    const result = await runningAs('4.0.0-beta.24', base, () => performCoreUpdate('4.0.0-beta.25', true, deps));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.restartRequired, true);
    assert.equal(commands.filter((command) => command[0] === 'npm').length, installs);
    assert.deepEqual(selectCoreToRun(), { server: null, version: '4.0.0-beta.25' });
  });
});

test('asking for the version that already runs changes nothing', async () => {
  await installation('4.0.0-beta.25', async ({ commands, deps }) => {
    const result = await performCoreUpdate('4.0.0-beta.25', true, deps);
    assert.equal(result.ok, true);
    assert.equal(result.restartRequired, false);
    assert.equal(result.willRestart, false, 'so nothing restarts');
    assert.deepEqual(commands, []);
  });
});

test('a new base starts as itself: a choice made on the old one is dropped', async () => {
  await installation('4.0.0-beta.25', async ({ base, deps }) => {
    await performCoreUpdate('4.0.0-beta.24', true, deps);
    await runningAs('4.0.0-beta.24', base, confirmRunningCore);
    assert.equal(selectCoreToRun().version, '4.0.0-beta.24');

    // The image is replaced by a newer one over the same host directory.
    fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ version: '4.0.0-beta.26' }));
    assert.deepEqual(selectCoreToRun(), { server: null, version: '4.0.0-beta.26' });
    assert.equal(readCorePointer(), null);
  });
});

test('an install that fails leaves nothing behind and nothing changed', async () => {
  await installation('4.0.0-beta.25', async ({ deps }) => {
    const result = await performCoreUpdate('4.0.0-beta.99', true, deps);
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /E404/);
    assert.equal(result.willRestart, false);
    assert.equal(fs.existsSync(versionDir('4.0.0-beta.99')), false);
    assert.equal(readCorePointer(), null);
  }, { npmFails: true });

  await installation('4.0.0-beta.25', async ({ deps }) => {
    const result = await performCoreUpdate('4.0.0-beta.26', true, deps);
    assert.equal(result.ok, false, 'a version whose native module does not load is not switched to');
    assert.match(result.error ?? '', /does not load/);
    assert.equal(fs.existsSync(versionDir('4.0.0-beta.26')), false);
    assert.equal(readCorePointer(), null);
  }, { checkFails: true });
});

test('a pointer to a version that is not on disk is not followed', async () => {
  await installation('4.0.0-beta.25', () => {
    writeCorePointer({ version: '4.0.0-beta.26', base: '4.0.0-beta.25', state: 'confirmed', attempts: 0 });
    const selected = selectCoreToRun();
    assert.equal(selected.server, null);
    assert.match(selected.note ?? '', /not installed/);
    assert.equal(readCorePointer(), null);
  });
});

test('the version list is newest first, and shows dev builds only to an installation on dev', async () => {
  const document = {
    'dist-tags': { latest: '4.0.0', beta: '4.0.0-beta.26', dev: '4.0.1-dev.20270102000000' },
    versions: {
      '4.0.0-beta.26': {},
      '4.0.0': {},
      '4.0.0-dev.20261207000000': {},
      '4.0.1-dev.20270102000000': {},
      'not-a-version': {},
      '0.0.0-stage': { deprecated: 'placeholder, not a build' },
    },
    time: { '4.0.0': '2026-12-15T10:00:00.000Z', created: '2026-12-06T11:00:00.000Z' },
  };
  await installation('4.0.0', async () => {
    const list = await listCoreVersions(async () => document);
    assert.equal(list.channel, 'stable');
    assert.equal(list.running, '4.0.0');
    assert.deepEqual(list.versions, [
      { version: '4.0.0', channel: 'stable', publishedAt: '2026-12-15T10:00:00.000Z' },
      { version: '4.0.0-beta.26', channel: 'beta', publishedAt: null },
    ]);
    assert.deepEqual(list.tags, document['dist-tags']);
  });
  await installation('4.0.1-dev.20270101000000', async () => {
    const list = await listCoreVersions(async () => document);
    assert.equal(list.channel, 'dev');
    assert.deepEqual(list.versions.map((entry) => entry.version), [
      '4.0.1-dev.20270102000000',
      '4.0.0',
      '4.0.0-dev.20261207000000',
      '4.0.0-beta.26',
    ]);
  });
});

test('of the dev builds only the three most recent are listed', async () => {
  const builds = ['20261201', '20261202', '20261203', '20261204', '20261205'].map((day) => `4.0.0-dev.${day}000000`);
  const [oldest, , third, fourth, newest] = builds as [string, string, string, string, string];
  const document = {
    'dist-tags': { dev: newest },
    versions: Object.fromEntries([...builds, '4.0.0-beta.26'].map((version) => [version, {}])),
    time: {},
  };
  await installation(oldest, async () => {
    const list = await listCoreVersions(async () => document);
    assert.deepEqual(
      list.versions.map((entry) => entry.version),
      [newest, fourth, third, '4.0.0-beta.26'],
    );
  });
});
