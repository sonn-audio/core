import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { test } from './testHarness';
import {
  DATA_DIR_ENV,
  CLIENT_FILES_PACKAGE,
  alertsDataDir,
  clientFilesDir,
  dataDir,
  installDir,
  overrideInstallDirForTests,
  resolveAlertFile,
} from '../src/shared/paths';
import { readPackageVersion } from '../src/shared/serverVersion';
import { resolveDataDir } from '../src/shared/utils/file';
import { resolvePlaybackSource } from '../src/application/playback/sourceResolver';
import { listAlertFiles, revertAlertFile, updateAlertFile } from '../src/application/alerts/alertFileManager';
import { moveLegacyAlertFiles } from '../src/application/alerts/legacyAlertFiles';
import { StaticFileHandler } from '../src/adapters/http/static/staticFileHandler';
import { frontDoor } from '../src/adapters/http/frontDoor';
import { describeBundle, noteBundleFetched, removeRetiredPlayer, servedBundleDir, updatedBundleDir } from '../src/shared/bundleManifest';
import type { ComponentLogger } from '../src/shared/logging/logger';

// The server used to find everything from the working directory: the files it ships with and
// the state it writes alike. Installed as a package those are two places, and a third is where
// the process happens to be started. These tests start it "somewhere else" and check that the
// shipped files are still found and that everything written lands under the data directory.

const quiet = { info() {}, warn() {}, debug() {}, error() {} } as unknown as ComponentLogger;

/** A made-up installation, a separate data directory, and a working directory that is neither. */
async function elsewhere(fn: (dirs: { install: string; data: string; cwd: string }) => Promise<void> | void): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sonn-dirs-')));
  const dirs = { install: path.join(root, 'install'), data: path.join(root, 'state'), cwd: path.join(root, 'cwd') };
  fs.mkdirSync(path.join(dirs.install, 'public', 'alerts'), { recursive: true });
  fs.mkdirSync(dirs.cwd, { recursive: true });
  fs.writeFileSync(path.join(dirs.install, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  fs.writeFileSync(path.join(dirs.install, 'public', 'alerts', 'bell.mp3'), 'shipped bell');
  const previousCwd = process.cwd();
  const previousEnv = process.env[DATA_DIR_ENV];
  try {
    process.chdir(dirs.cwd);
    process.env[DATA_DIR_ENV] = dirs.data;
    overrideInstallDirForTests(dirs.install);
    await fn(dirs);
  } finally {
    overrideInstallDirForTests(null);
    if (previousEnv === undefined) {
      delete process.env[DATA_DIR_ENV];
    } else {
      process.env[DATA_DIR_ENV] = previousEnv;
    }
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function serve(handler: StaticFileHandler, pathname: string): Promise<{ status: number; body: string }> {
  let status = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(data?: Buffer | string) {
      body = data ? data.toString() : '';
    },
  } as unknown as ServerResponse;
  await handler.handle(pathname, res);
  return { status, body };
}

test('the install directory is where the code is, whatever the working directory', () => {
  const previous = process.cwd();
  try {
    process.chdir(os.tmpdir());
    assert.ok(fs.existsSync(installDir('package.json')), 'package.json is found from the module');
    assert.ok(fs.existsSync(installDir('public', 'alerts', 'bell.mp3')), 'and so are the shipped sounds');
    assert.notEqual(readPackageVersion(), 'dev', 'so the version is not lost');
  } finally {
    process.chdir(previous);
  }
});

test('without the variable the data directory stays data/ under the working directory', () => {
  const previousEnv = process.env[DATA_DIR_ENV];
  delete process.env[DATA_DIR_ENV];
  try {
    assert.equal(dataDir('config.json'), path.resolve(process.cwd(), 'data', 'config.json'));
    assert.equal(resolveDataDir('music'), path.resolve(process.cwd(), 'data', 'music'));
  } finally {
    if (previousEnv !== undefined) {
      process.env[DATA_DIR_ENV] = previousEnv;
    }
  }
});

test('with the variable every data path moves with it', async () => {
  await elsewhere(({ data }) => {
    assert.equal(dataDir('config.json'), path.join(data, 'config.json'));
    assert.equal(resolveDataDir('queues', 'a.json'), path.join(data, 'queues', 'a.json'));
    assert.equal(alertsDataDir('cache'), path.join(data, 'alerts', 'cache'));
    assert.equal(readPackageVersion(), '9.8.7', 'while the version comes from the installation');
  });
});

test('a shipped alert sound plays from the installation, a written one from the data directory', async () => {
  await elsewhere(({ install, data }) => {
    assert.deepEqual(resolvePlaybackSource('alerts://bell.mp3'), {
      kind: 'file',
      path: path.join(install, 'public', 'alerts', 'bell.mp3'),
    });
    assert.deepEqual(resolvePlaybackSource('alerts://cache/tts-1.mp3'), {
      kind: 'file',
      path: path.join(data, 'alerts', 'cache', 'tts-1.mp3'),
    });
    assert.equal(resolveAlertFile(['..', 'config.json']), null, 'and nothing outside the alerts is reachable');
  });
});

test('replacing an alert sound leaves the installation untouched, and reverting brings the shipped one back', async () => {
  await elsewhere(async ({ install, data }) => {
    const shipped = path.join(install, 'public', 'alerts', 'bell.mp3');
    const handler = new StaticFileHandler(path.join(install, 'public'), [{ prefix: 'alerts', dir: alertsDataDir(), mode: 'files' }]);
    const bell = async () => (await listAlertFiles()).find((entry) => entry.id === 'bell');

    assert.equal((await bell())?.hasBackup, false);
    assert.equal((await serve(handler, '/alerts/bell.mp3')).body, 'shipped bell');

    await updateAlertFile('bell', Buffer.from('my bell').toString('base64'));
    assert.equal(fs.readFileSync(shipped, 'utf8'), 'shipped bell', 'the shipped file is not written');
    assert.deepEqual(filesUnder(install), ['package.json', path.join('public', 'alerts', 'bell.mp3')]);
    assert.equal(resolveAlertFile(['bell.mp3']), path.join(data, 'alerts', 'bell.mp3'));
    assert.equal((await serve(handler, '/alerts/bell.mp3')).body, 'my bell', 'the admin UI hears the replacement too');
    assert.equal((await bell())?.hasBackup, true);

    await revertAlertFile('bell');
    assert.equal(resolveAlertFile(['bell.mp3']), shipped);
    assert.equal((await serve(handler, '/alerts/bell.mp3')).body, 'shipped bell');
    await assert.rejects(revertAlertFile('bell'), /no-alert-backup/);
  });
});

test('the static overlay does not reach outside its directory', async () => {
  await elsewhere(async ({ install, data }) => {
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'config.json'), 'secret');
    const handler = new StaticFileHandler(path.join(install, 'public'), [{ prefix: 'alerts', dir: alertsDataDir(), mode: 'files' }]);
    const response = await serve(handler, '/alerts/../config.json');
    assert.notEqual(response.body, 'secret');
  });
});

test('alert files an older version wrote under public/ are taken over once', async () => {
  await elsewhere(async ({ install, data }) => {
    const legacy = path.join(install, 'public', 'alerts');
    fs.mkdirSync(path.join(legacy, 'cache'));
    fs.mkdirSync(path.join(legacy, 'Event_Sounds'));
    fs.mkdirSync(path.join(legacy, 'original'));
    fs.writeFileSync(path.join(legacy, 'cache', 'tts-1.mp3'), 'clip');
    fs.writeFileSync(path.join(legacy, 'Event_Sounds', 'gong.mp3'), 'gong');
    // The older version overwrote the shipped file and kept the shipped one in original/.
    fs.writeFileSync(path.join(legacy, 'original', 'bell.mp3'), 'shipped bell');
    fs.writeFileSync(path.join(legacy, 'bell.mp3'), 'my bell');

    await moveLegacyAlertFiles(quiet);

    assert.deepEqual(filesUnder(path.join(data, 'alerts')), [
      '.moved-from-public',
      path.join('Event_Sounds', 'gong.mp3'),
      'bell.mp3',
      path.join('cache', 'tts-1.mp3'),
    ]);
    assert.equal(fs.readFileSync(path.join(data, 'alerts', 'bell.mp3'), 'utf8'), 'my bell');
    assert.deepEqual(filesUnder(legacy), ['bell.mp3'], 'and public/ holds the shipped sounds again');
    assert.equal(fs.readFileSync(path.join(legacy, 'bell.mp3'), 'utf8'), 'shipped bell');

    // Reverted afterwards, with a public/ that still looks replaced (it could not be cleaned up):
    await revertAlertFile('bell');
    fs.mkdirSync(path.join(legacy, 'original'));
    fs.writeFileSync(path.join(legacy, 'original', 'bell.mp3'), 'shipped bell');
    fs.writeFileSync(path.join(legacy, 'bell.mp3'), 'my bell');
    await moveLegacyAlertFiles(quiet);
    assert.equal(fs.existsSync(path.join(data, 'alerts', 'bell.mp3')), false, 'the replacement does not come back');
  });
});

function writeBundle(dir: string, version: string, minCore?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `console ${version}`);
  fs.writeFileSync(path.join(dir, `app-${version}.js`), 'js');
  fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version, minCore }));
}

test('a fetched web bundle lives in the data directory and is served in place of the shipped one', async () => {
  await elsewhere(async ({ install, data }) => {
    const publicDir = path.join(install, 'public');
    writeBundle(path.join(publicDir, 'admin'), '6.1.0');
    const handler = new StaticFileHandler(publicDir, [
      { prefix: 'admin', dir: () => servedBundleDir(publicDir, 'admin', '4.0.0'), mode: 'whole' },
    ]);
    assert.equal((await serve(handler, '/admin/')).body, 'console 6.1.0');

    assert.equal(updatedBundleDir('admin'), path.join(data, 'web', 'admin'));
    writeBundle(updatedBundleDir('admin'), '6.2.0');
    noteBundleFetched('admin', '4.0.0');

    assert.equal((await serve(handler, '/admin/')).body, 'console 6.2.0');
    assert.equal((await serve(handler, '/admin')).body, 'console 6.2.0');
    assert.equal((await serve(handler, '/admin/app-6.2.0.js')).status, 200);
    assert.equal(
      (await serve(handler, '/admin/app-6.1.0.js')).status,
      404,
      'a file of the shipped build is not mixed into the fetched one',
    );
    assert.equal(describeBundle(publicDir, 'admin', '4.0.0').installed, '6.2.0');
    assert.equal(fs.readFileSync(path.join(publicDir, 'admin', 'index.html'), 'utf8'), 'console 6.1.0');
  });
});

test('a fetched web bundle does not outlive a core that ships a newer one', async () => {
  await elsewhere(({ install }) => {
    const publicDir = path.join(install, 'public');
    const shipped = path.join(publicDir, 'admin');
    writeBundle(shipped, '6.1.0');
    writeBundle(updatedBundleDir('admin'), '6.2.0', '4.0.0');
    noteBundleFetched('admin', '4.0.0');
    assert.equal(servedBundleDir(publicDir, 'admin', '4.0.0'), updatedBundleDir('admin'));

    // The core is updated and ships 6.3.0: the fetched 6.2.0 is the older one now.
    writeBundle(shipped, '6.3.0');
    assert.equal(servedBundleDir(publicDir, 'admin', '4.1.0'), shipped);

    // An older bundle chosen on purpose is served on the core it was chosen on, and only there.
    writeBundle(updatedBundleDir('admin'), '6.0.0');
    noteBundleFetched('admin', '4.1.0');
    assert.equal(servedBundleDir(publicDir, 'admin', '4.1.0'), updatedBundleDir('admin'));
    assert.equal(servedBundleDir(publicDir, 'admin', '4.2.0'), shipped);
  });
});

test('what the retired player left under the data directory is removed, and nothing beside it', async () => {
  await elsewhere(async ({ data }) => {
    const web = path.join(data, 'web');
    writeBundle(path.join(web, 'player'), '0.11.6');
    fs.writeFileSync(path.join(web, 'player.fetched-for-core'), '4.0.0-beta.26\n');
    fs.mkdirSync(path.join(web, 'player-staging-1'));
    fs.mkdirSync(path.join(web, 'player-backup-2'));
    writeBundle(updatedBundleDir('admin'), '6.16.0');
    writeBundle(updatedBundleDir('ui'), '0.1.0');
    fs.writeFileSync(path.join(web, 'admin.fetched-for-core'), '4.0.0-beta.26\n');

    const removed = await removeRetiredPlayer();

    assert.deepEqual(removed.sort(), ['player', 'player-backup-2', 'player-staging-1', 'player.fetched-for-core']);
    assert.deepEqual(fs.readdirSync(web).sort(), ['admin', 'admin.fetched-for-core', 'ui']);
    assert.deepEqual(await removeRetiredPlayer(), [], 'a second start finds nothing');
  });
});

test('an installation that never fetched a bundle has nothing to remove', async () => {
  await elsewhere(async () => {
    assert.deepEqual(await removeRetiredPlayer(), []);
  });
});

test('a core put back to an older version does not serve a fetched bundle that needs the newer one', async () => {
  await elsewhere(({ install }) => {
    const publicDir = path.join(install, 'public');
    const shipped = path.join(publicDir, 'ui');
    writeBundle(shipped, '2.0.0');
    writeBundle(updatedBundleDir('ui'), '2.5.0', '4.1.0');
    noteBundleFetched('ui', '4.1.0');
    assert.equal(servedBundleDir(publicDir, 'ui', '4.1.0'), updatedBundleDir('ui'));
    assert.equal(servedBundleDir(publicDir, 'ui', '4.0.0'), shipped);
    assert.equal(servedBundleDir(publicDir, 'ui', '4.0.0', true), updatedBundleDir('ui'), 'except on dev');
  });
});

test('client files come from beside the code when they are there, otherwise from their package', async () => {
  await elsewhere((dirs) => {
    const beside = path.join(dirs.cwd, 'tidal_client');
    assert.equal(clientFilesDir('tidal_client'), beside, 'with neither, the place a deployment would put them');

    const packaged = path.join(dirs.install, 'node_modules', ...CLIENT_FILES_PACKAGE.split('/'));
    fs.mkdirSync(path.join(packaged, 'tidal_client'), { recursive: true });
    fs.writeFileSync(path.join(packaged, 'package.json'), JSON.stringify({ name: CLIENT_FILES_PACKAGE, version: '1.0.0' }));
    assert.equal(clientFilesDir('tidal_client'), path.join(packaged, 'tidal_client'));
    assert.equal(clientFilesDir('widevine_cdm'), path.join(dirs.cwd, 'widevine_cdm'), 'a package without that directory');

    fs.mkdirSync(beside);
    assert.equal(clientFilesDir('tidal_client'), beside, 'what the deployment put there wins');
  });
});

test('the front door opens Sonn UI, and the retired player sends its visitors on', () => {
  assert.deepEqual(frontDoor('/'), { status: 302, location: '/ui/' });
  assert.deepEqual(frontDoor('/index.html'), { status: 302, location: '/ui/' });
  assert.deepEqual(frontDoor('/player'), { status: 302, location: '/ui/' });
  assert.deepEqual(frontDoor('/player/'), { status: 302, location: '/ui/' });
  assert.deepEqual(frontDoor('/player/assets/index-old.js'), { status: 302, location: '/ui/' });
  // A 404, not a redirect: on a 404 the browser unregisters the player's service worker.
  assert.deepEqual(frontDoor('/player/sw.js'), { status: 404 });
  assert.equal(frontDoor('/ui/'), null);
  assert.equal(frontDoor('/admin/'), null);
  assert.equal(frontDoor('/players'), null);
});
