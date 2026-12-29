import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { overrideInstallDirForTests } from '../src/shared/paths';
import {
  componentInstallCommand,
  performComponentPackageUpdate,
  readInstalledPackageVersion,
  type ComponentUpdateDeps,
} from '../src/adapters/http/adminApi/misc/componentUpdate';
import type { ComponentLogger } from '../src/shared/logging/logger';

// A component is replaced by `npm install`, and npm takes the directory it is started in for
// the project. The server's own directory is that project in a checkout only: installed as a
// package it is somebody's dependency, and its components sit wherever npm put them. Started
// in the wrong one of those, npm installs the server's whole dependency tree a second time and
// builds every native add-on, which no image can do (#536). These tests pin where it runs.

const quiet = { info() {}, warn() {}, debug() {}, error() {} } as unknown as ComponentLogger;
const COMPONENT = '@sonn-audio/node-airplay';

type Layout = { root: string; server: string; components: string };

function writePackage(home: string, name: string, version: string): void {
  const dir = path.join(home, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
}

/** An installation with the component at 0.1.6, laid out the way `place` says. */
async function installation(
  place: (root: string) => { server: string; components: string },
  fn: (layout: Layout) => Promise<void> | void,
): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sonn-component-')));
  try {
    const { server, components } = place(root);
    fs.mkdirSync(server, { recursive: true });
    fs.writeFileSync(
      path.join(server, 'package.json'),
      JSON.stringify({ name: '@sonn-audio/core', version: '4.0.0', dependencies: { [COMPONENT]: '^0.1.6' } }),
    );
    writePackage(components, COMPONENT, '0.1.6');
    overrideInstallDirForTests(server);
    await fn({ root, server, components });
  } finally {
    overrideInstallDirForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A checkout: the server is the project and its dependencies are its own. */
const checkout = (root: string) => ({ server: root, components: root });

/** The image: the server is a dependency of `/app` and npm hoisted its dependencies beside it. */
const hoisted = (root: string) => ({
  server: path.join(root, 'app', 'node_modules', '@sonn-audio', 'core'),
  components: path.join(root, 'app'),
});

/** A version an update installed: the package's own lockfile kept its dependencies inside it. */
const nested = (root: string) => {
  const server = path.join(root, 'versions', '4.0.0', 'node_modules', '@sonn-audio', 'core');
  return { server, components: server };
};

/** npm that does what it was asked: the version ends up where it was run. */
function npmThatInstalls(calls: { args: string[]; cwd: string }[]): ComponentUpdateDeps {
  return {
    log: quiet,
    run: async (command, args, cwd) => {
      assert.equal(command, 'npm');
      calls.push({ args, cwd });
      for (const spec of args.slice(1).filter((arg) => !arg.startsWith('--'))) {
        writePackage(cwd, spec.slice(0, spec.lastIndexOf('@')), spec.slice(spec.lastIndexOf('@') + 1));
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

test('a checkout replaces a component in itself, as it always did', async () => {
  await installation(checkout, ({ root }) => {
    assert.deepEqual(componentInstallCommand(COMPONENT, `${COMPONENT}@0.1.7`), {
      cwd: root,
      args: ['install', `${COMPONENT}@0.1.7`, '--no-audit', '--no-fund'],
    });
  });
});

test('the image replaces a component beside the server, not inside it', async () => {
  await installation(hoisted, async ({ root, server }) => {
    const calls: { args: string[]; cwd: string }[] = [];
    const result = await performComponentPackageUpdate(COMPONENT, '0.1.7', true, npmThatInstalls(calls));

    assert.deepEqual(calls.map((call) => call.cwd), [path.join(root, 'app')]);
    assert.notEqual(path.join(root, 'app'), server);
    assert.equal(result.ok, true);
    assert.equal(result.installed, '0.1.7');
    assert.equal(result.willRestart, true);
    assert.equal(fs.existsSync(path.join(server, 'node_modules')), false, 'nothing is installed into the server');
  });
});

test('a server installed as a package gets no development tools and builds nothing', async () => {
  for (const place of [hoisted, nested]) {
    await installation(place, () => {
      const { args } = componentInstallCommand(COMPONENT, `${COMPONENT}@0.1.7`);
      assert.ok(args.includes('--omit=dev'), 'development dependencies stay out');
      assert.ok(args.includes('--ignore-scripts'), 'no add-on is built where there is no compiler');
    });
  }
});

test('the version is recorded, so the next component update does not put this one back', async () => {
  for (const place of [checkout, hoisted, nested]) {
    await installation(place, () => {
      const { args } = componentInstallCommand(COMPONENT, `${COMPONENT}@0.1.7`);
      assert.equal(args.includes('--no-save'), false);
    });
  }
});

test('a version an update installed replaces a component inside itself, where it is', async () => {
  await installation(nested, async ({ server }) => {
    const calls: { args: string[]; cwd: string }[] = [];
    const result = await performComponentPackageUpdate(COMPONENT, '0.1.7', false, npmThatInstalls(calls));

    assert.deepEqual(calls.map((call) => call.cwd), [server]);
    assert.equal(result.installed, '0.1.7');
    assert.equal(result.restartRequired, true);
    assert.equal(result.willRestart, false);
  });
});

test('a component that is nowhere yet is installed beside the server', async () => {
  await installation(hoisted, ({ root, components }) => {
    fs.rmSync(path.join(components, 'node_modules', '@sonn-audio', 'node-airplay'), { recursive: true });
    assert.equal(readInstalledPackageVersion(COMPONENT), null);
    assert.equal(componentInstallCommand(COMPONENT, `${COMPONENT}@0.1.7`).cwd, path.join(root, 'app'));
  });
});

test('a failed component update says why and leaves the version as it was', async () => {
  await installation(hoisted, async () => {
    const result = await performComponentPackageUpdate(COMPONENT, '9.9.9', true, {
      log: quiet,
      run: async () => ({ code: 1, stdout: '', stderr: 'npm error code ETARGET\n' }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'npm error code ETARGET');
    assert.equal(result.installed, '0.1.6');
    assert.equal(result.restartRequired, false);
    assert.equal(result.willRestart, false);
  });
});

test('several components are one npm run and one restart', async () => {
  const other = '@sonn-audio/node-snapcast';
  await installation(hoisted, async ({ components }) => {
    writePackage(components, other, '0.2.2');
    const calls: { args: string[]; cwd: string }[] = [];
    // The first is there already: the restart is for the one that changed.
    const result = await performComponentPackageUpdate(COMPONENT, '0.1.6', true, npmThatInstalls(calls), [
      { name: other, version: '0.2.3' },
    ]);

    assert.equal(calls.length, 1);
    assert.deepEqual(
      calls[0]?.args.filter((arg) => arg.startsWith('@')).sort(),
      [`${COMPONENT}@0.1.6`, `${other}@0.2.3`],
    );
    assert.equal(readInstalledPackageVersion(other), '0.2.3');
    assert.equal(result.willRestart, true);
  });
});
