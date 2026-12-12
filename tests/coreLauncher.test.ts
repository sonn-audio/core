import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { LAUNCHER_ENV, RESTART_EXIT_CODE, superviseCore, type LaunchedServer, type LauncherDeps } from '../src/shared/coreLauncher';
import type { CorePointer, CoreSelection } from '../src/shared/coreVersions';

// The launcher runs the server as a child and starts it again when it asks. What these tests hold
// on to is that it does so only when asked, or for a version on trial, and that every other end
// reaches whatever runs the launcher as it would have without it.

class FakeServer extends EventEmitter implements LaunchedServer {
  readonly signals: NodeJS.Signals[] = [];
  constructor(readonly path: string) {
    super();
  }
  kill(signal: NodeJS.Signals): void {
    this.signals.push(signal);
  }
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
  }
}

type Launcher = {
  started: FakeServer[];
  exits: number[];
  warnings: string[];
  signal: (name: NodeJS.Signals) => void;
};

function launcher(selections: CoreSelection[], pointer: () => CorePointer | null = () => null): Launcher {
  const started: FakeServer[] = [];
  const exits: number[] = [];
  const warnings: string[] = [];
  const listeners = new Map<NodeJS.Signals, () => void>();
  const deps: LauncherDeps = {
    select: () => {
      const next = selections.shift();
      assert.ok(next, 'selected more often than expected');
      return next;
    },
    readPointer: pointer,
    baseServer: '/base/dist/server.js',
    start: (server) => {
      const child = new FakeServer(server);
      started.push(child);
      return child;
    },
    onSignal: (signal, listener) => listeners.set(signal, listener),
    warn: (line) => warnings.push(line),
    exit: (code) => exits.push(code),
  };
  superviseCore(deps);
  return { started, exits, warnings, signal: (name) => listeners.get(name)?.() };
}

const base: CoreSelection = { server: null, version: '4.0.0-beta.26' };
const trial: CoreSelection = { server: '/host/versions/4.0.0-beta.27/server.js', version: '4.0.0-beta.27' };
const pending: CorePointer = { version: '4.0.0-beta.27', base: '4.0.0-beta.26', state: 'pending', attempts: 1 };

test('the launcher starts the server again when it ends asking for that, on the version selected then', () => {
  const run = launcher([base, trial]);
  assert.equal(run.started[0]?.path, '/base/dist/server.js');
  run.started[0]!.end(RESTART_EXIT_CODE);
  assert.equal(run.started[1]?.path, trial.server, 'the update it installed is what runs next');
  assert.deepEqual(run.exits, []);
});

test('any other end of the server is the end of the launcher, with its exit status', () => {
  const clean = launcher([base]);
  clean.started[0]!.end(0);
  assert.deepEqual(clean.exits, [0], 'an exit 0 is passed on: a host such as Mimic reads it as "start again"');

  const crashed = launcher([base]);
  crashed.started[0]!.end(null, 'SIGSEGV');
  assert.deepEqual(crashed.exits, [128 + os.constants.signals.SIGSEGV]);
  assert.equal(crashed.started.length, 1, 'the base is not started again by the launcher');
});

test('a version on trial that ends before it is ready is selected again, which ends on the base', () => {
  let pointer: CorePointer | null = pending;
  const run = launcher([trial, trial, { ...base, note: 'version 4.0.0-beta.27 did not become ready in 2 starts, running 4.0.0-beta.26 again' }], () => pointer);
  run.started[0]!.end(1);
  run.started[1]!.end(1);
  pointer = { ...pending, state: 'failed' };
  assert.equal(run.started[2]?.path, '/base/dist/server.js');
  assert.ok(run.warnings.some((line) => line.includes('did not become ready')));
  run.started[2]!.end(1);
  assert.deepEqual(run.exits, [1], 'and a base that fails is not tried again');
});

test('a version that became ready and then ended is not on trial', () => {
  const run = launcher([trial], () => ({ ...pending, state: 'confirmed' }));
  run.started[0]!.end(1);
  assert.deepEqual(run.exits, [1]);
});

test('a stop is passed on to the server and the launcher ends when it has', () => {
  const run = launcher([base]);
  run.signal('SIGTERM');
  assert.deepEqual(run.started[0]!.signals, ['SIGTERM']);
  assert.deepEqual(run.exits, [], 'not before the server is down');
  run.started[0]!.end(RESTART_EXIT_CODE);
  assert.deepEqual(run.exits, [RESTART_EXIT_CODE], 'a restart asked for during a stop is not made');
  assert.equal(run.started.length, 1);
});

test('a server that cannot be started ends the launcher', () => {
  const run = launcher([base]);
  run.started[0]!.emit('error', new Error('spawn ENOENT'));
  run.started[0]!.end(null, null);
  assert.deepEqual(run.exits, [1], 'once');
  assert.match(run.warnings[0] ?? '', /could not start \/base\/dist\/server\.js: spawn ENOENT/);
});

test('a server started by the launcher knows it, and the processes it starts do not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonn-launcher-'));
  const server = path.join(dir, 'server.js');
  const helper = path.resolve(__dirname, '../src/shared/coreLauncher.ts');
  // The script lives outside the repository, where `ts-node` is not found by name.
  const tsNode = JSON.stringify(require.resolve('ts-node'));
  fs.writeFileSync(
    server,
    [
      `require(${tsNode}).register({ transpileOnly: true });`,
      `const { startedByLauncher } = require(${JSON.stringify(helper)});`,
      "const { execFileSync } = require('node:child_process');",
      "const own = startedByLauncher();",
      `const grandchild = execFileSync(process.execPath, ['-e', ${JSON.stringify(
        `require(${tsNode}).register({ transpileOnly: true }); process.stdout.write(String(require(${JSON.stringify(helper)}).startedByLauncher()))`,
      )}], { encoding: 'utf8' });`,
      "process.send({ own, grandchild }, () => process.exit(own ? 75 : 1));",
    ].join('\n'),
  );
  try {
    let message: unknown = null;
    const starts: string[] = [];
    const code = await new Promise<number>((resolve, reject) => {
      superviseCore({
        select: () => ({ server: starts.length === 0 ? server : null, version: 'test' }),
        readPointer: () => null,
        baseServer: 'the restart',
        start: (script) => {
          starts.push(script);
          if (script === 'the restart') {
            // Only whether the restart was asked for counts here; it ends at once.
            const restarted = new FakeServer(script);
            setImmediate(() => restarted.end(0));
            return restarted;
          }
          const child = spawn(process.execPath, [script], {
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
            env: { ...process.env, [LAUNCHER_ENV]: '1' },
          });
          child.on('message', (value) => {
            message = value;
          });
          return child;
        },
        onSignal: () => {},
        warn: (line) => reject(new Error(line)),
        exit: resolve,
      });
    });
    assert.deepEqual(message, { own: true, grandchild: 'false' });
    assert.deepEqual(starts, [server, 'the restart'], 'its restart request reached the launcher');
    assert.equal(code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
