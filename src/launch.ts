#!/usr/bin/env node
/**
 * The entry point of an installation: decides which version of the server runs and hands over.
 *
 * An in-app update installs a version beside this one instead of replacing it (see
 * `shared/coreVersions`). This file belongs to the version the process is started from and
 * stays what it was when that version was built, so it does as little as it can: read one
 * small file, pick a `server.js`, load it. A version is always entered through its
 * `dist/server.js`; that path is the one thing every version has to keep.
 */
import { selectCoreToRun } from '@/shared/coreVersions';

const selected = selectCoreToRun();
if (selected.note) {
  // To stderr and not through the logger: the logger is the server's, and whichever server
  // is about to load brings its own.
  process.stderr.write(`sonn: ${selected.note}\n`);
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
require(selected.server ?? './server');
