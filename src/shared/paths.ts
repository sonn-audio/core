/**
 * Where the server finds its files.
 *
 * There are three places, and until now all three were `process.cwd()`. That holds for a
 * checkout and for the image, where the working directory is also where the code sits and
 * where `data/` is mounted. It stops holding the moment the code is installed as a package:
 * then the code sits in a directory that is shared and may be read-only, the state belongs
 * to one installation, and the working directory is whatever started the process.
 *
 * - The install directory holds what ships with the code: `dist/`, `public/`, `package.json`.
 *   It is found from this module's own location, so it does not depend on how the process
 *   was started.
 * - The data directory holds everything the server writes. `SONN_DATA_DIR` sets it; without
 *   it, it is `data/` under the working directory, which is where every existing installation
 *   already has it.
 * - The host directory holds what the surrounding deployment adds beside the code, such as the
 *   credentials an image is built with. That is the working directory.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR_ENV = 'SONN_DATA_DIR';

// `src/shared/paths.ts` in a checkout, `dist/shared/paths.js` once built: two levels up either way.
const MODULE_INSTALL_DIR = path.resolve(__dirname, '..', '..');

let installDirOverride: string | null = null;

export function installDir(...segments: string[]): string {
  return path.resolve(installDirOverride ?? MODULE_INSTALL_DIR, ...segments);
}

export function dataDir(...segments: string[]): string {
  const configured = process.env[DATA_DIR_ENV]?.trim();
  const root = configured ? path.resolve(configured) : path.resolve(process.cwd(), 'data');
  return path.resolve(root, ...segments);
}

export function hostDir(...segments: string[]): string {
  return path.resolve(process.cwd(), ...segments);
}

/** For tests that need a made-up installation; pass null to return to the real one. */
export function overrideInstallDirForTests(dir: string | null): void {
  installDirOverride = dir === null ? null : path.resolve(dir);
}

/**
 * Alert sounds come from two layers. The shipped ones are part of the installation; a clip the
 * server renders, a sound someone uploads and a replacement for a shipped sound are state. A
 * read takes the data layer first, so replacing a shipped sound means writing a file of the
 * same name there, and reverting means removing it.
 */
export function shippedAlertsDir(...segments: string[]): string {
  return installDir('public', 'alerts', ...segments);
}

export function alertsDataDir(...segments: string[]): string {
  return dataDir('alerts', ...segments);
}

/**
 * The file an alert path stands for, or null when the path leaves the alerts directory.
 *
 * A path that exists in neither layer resolves into the data layer: that is where a file of
 * that name would be written, and the caller reports the missing file the way it always did.
 */
export function resolveAlertFile(segments: readonly string[]): string | null {
  const clean = segments.filter(Boolean);
  if (!clean.length || clean.some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  const inData = within(alertsDataDir(), clean);
  const shipped = within(shippedAlertsDir(), clean);
  if (!inData || !shipped) {
    return null;
  }
  if (isFile(inData)) {
    return inData;
  }
  return isFile(shipped) ? shipped : inData;
}

function within(root: string, segments: readonly string[]): string | null {
  const candidate = path.resolve(root, ...segments);
  return candidate.startsWith(`${root}${path.sep}`) ? candidate : null;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
