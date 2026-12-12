#!/usr/bin/env node
/**
 * The entry point of an installation: decides which version of the server runs, starts it and
 * starts it again when it asks for that.
 *
 * An in-app update installs a version beside this one instead of replacing it (see
 * `shared/coreVersions`). This file belongs to the version the process is started from and
 * stays what it was when that version was built, so it does as little as it can: read one
 * small file, pick a `server.js`, run it as a child (see `shared/coreLauncher`). A version is
 * always entered through its `dist/server.js`; that path is the one thing every version has to
 * keep.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { LAUNCHER_ENV, superviseCore } from '@/shared/coreLauncher';
import { readCorePointer, selectCoreToRun } from '@/shared/coreVersions';

superviseCore({
  select: selectCoreToRun,
  readPointer: readCorePointer,
  baseServer: path.join(__dirname, 'server.js'),
  // The child is started as this process was, with the script swapped. The channel is how it
  // knows the launcher is there to start it again, and that it is gone when it is.
  start: (server) =>
    spawn(process.execPath, [...process.execArgv, server, ...process.argv.slice(2)], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, [LAUNCHER_ENV]: '1' },
    }),
  onSignal: (signal, listener) => {
    process.on(signal, listener);
  },
  // To stderr and not through the logger: the logger is the server's, and whichever server
  // is about to run brings its own.
  warn: (line) => {
    process.stderr.write(`${line}\n`);
  },
  exit: (code) => process.exit(code),
});
