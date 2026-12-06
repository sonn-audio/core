/**
 * Which version of the server runs, when more than one is on disk.
 *
 * The installation the process was started from is the *base*: what the image was built with,
 * or what was installed by hand. An in-app update leaves it alone. It installs the requested
 * version as a package into a directory of its own beside the base and records which one is to
 * run; at the next start the base's launcher hands over to it.
 *
 *     <host>/versions/current.json                              which version runs
 *     <host>/versions/<version>/node_modules/@sonn-audio/core   that version, as npm installed it
 *
 * Three things follow from keeping the base untouched:
 *
 * - A version that does not start is not the end. It gets two starts to report itself ready;
 *   after that the launcher runs the base again and keeps a note of what failed.
 * - Going back to an older version is the same step as going to a newer one.
 * - Replacing the base (a new image, a new checkout) starts from that base. A choice made on
 *   top of the old one is dropped, because it was a choice about the old one.
 *
 * Everything here is file system and nothing else: the launcher runs it before the server
 * exists, and it must not be able to fail in ways the server's own start-up can.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hostDir, installDir } from '@/shared/paths';

export const CORE_PACKAGE = '@sonn-audio/core';

/** Starts a newly installed version gets to become ready before the base takes over again. */
export const MAX_START_ATTEMPTS = 2;

export type CorePointer = {
  /** The version to run. */
  version: string;
  /** The base's version when this was chosen; a different base makes the choice void. */
  base: string;
  /**
   * `pending` until the version has reported ready once, `confirmed` from then on, and
   * `failed` when it used up its starts without getting there.
   */
  state: 'pending' | 'confirmed' | 'failed';
  attempts: number;
};

export type CoreSelection = {
  /** Absolute path of the `server.js` to run, or null for the base's own. */
  server: string | null;
  version: string;
  /** Set when a chosen version was passed over, for the one line the launcher prints. */
  note?: string;
};

export function versionsDir(): string {
  return hostDir('versions');
}

export function versionDir(version: string): string {
  return path.join(versionsDir(), version);
}

/** Where npm puts the package inside a version's directory. */
export function versionPackageDir(version: string): string {
  return path.join(versionDir(version), 'node_modules', ...CORE_PACKAGE.split('/'));
}

function pointerFile(): string {
  return path.join(versionsDir(), 'current.json');
}

/** Written into a version's directory once its install and its checks are complete. */
export function installedMarker(version: string): string {
  return path.join(versionDir(version), '.installed');
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** A version as npm publishes it. Also what keeps a version from being a path. */
export function isCoreVersion(value: string): boolean {
  return VERSION_PATTERN.test(value);
}

export function readCorePointer(): CorePointer | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pointerFile(), 'utf8')) as Partial<CorePointer>;
    if (
      typeof raw.version !== 'string' ||
      !isCoreVersion(raw.version) ||
      typeof raw.base !== 'string' ||
      (raw.state !== 'pending' && raw.state !== 'confirmed' && raw.state !== 'failed')
    ) {
      return null;
    }
    const attempts = typeof raw.attempts === 'number' && raw.attempts >= 0 ? raw.attempts : 0;
    return { version: raw.version, base: raw.base, state: raw.state, attempts };
  } catch {
    return null;
  }
}

export function writeCorePointer(pointer: CorePointer): void {
  fs.mkdirSync(versionsDir(), { recursive: true });
  const file = pointerFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(pointer, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function clearCorePointer(): void {
  fs.rmSync(pointerFile(), { force: true });
}

function readVersionOf(packageDir: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : null;
  } catch {
    return null;
  }
}

/** Whether a version is on disk, whole, and the version its directory says it is. */
export function isCoreVersionInstalled(version: string): boolean {
  const packageDir = versionPackageDir(version);
  return (
    fs.existsSync(installedMarker(version)) &&
    fs.existsSync(path.join(packageDir, 'dist', 'server.js')) &&
    readVersionOf(packageDir) === version
  );
}

/** True when the running code is a version installed by an update, not the base. */
export function runsFromVersionsDir(): boolean {
  return installDir().startsWith(`${versionsDir()}${path.sep}`);
}

/**
 * The base's version, from either side of the hand-over: the base reads its own
 * `package.json`, a version installed on top of it reads what the pointer recorded.
 */
export function readBaseVersion(): string | null {
  if (runsFromVersionsDir()) {
    return readCorePointer()?.base ?? null;
  }
  return readVersionOf(installDir());
}

/**
 * The launcher's decision. Runs in the base, before anything of the server is loaded.
 *
 * Every doubt is settled in favour of the base: it is the one version known to be whole,
 * because it is the one this code is running from.
 */
export function selectCoreToRun(): CoreSelection {
  const base = readVersionOf(installDir()) ?? 'unknown';
  const pointer = readCorePointer();
  if (!pointer) {
    return { server: null, version: base };
  }
  if (pointer.base !== base || pointer.version === base) {
    // A new base, or a choice for the version the base already is: nothing left to hand over to.
    tryTo(clearCorePointer);
    return { server: null, version: base };
  }
  if (pointer.state === 'failed') {
    return { server: null, version: base };
  }
  if (!isCoreVersionInstalled(pointer.version)) {
    tryTo(clearCorePointer);
    return { server: null, version: base, note: `version ${pointer.version} is not installed, running ${base}` };
  }
  if (pointer.state === 'pending') {
    if (pointer.attempts >= MAX_START_ATTEMPTS) {
      tryTo(() => writeCorePointer({ ...pointer, state: 'failed' }));
      return {
        server: null,
        version: base,
        note: `version ${pointer.version} did not become ready in ${MAX_START_ATTEMPTS} starts, running ${base} again`,
      };
    }
    // Counted before the hand-over. If the count cannot be kept, a version that never becomes
    // ready would be started for ever, so it is not started at all.
    if (!tryTo(() => writeCorePointer({ ...pointer, attempts: pointer.attempts + 1 }))) {
      return { server: null, version: base, note: `cannot record the start of ${pointer.version}, running ${base}` };
    }
  }
  return { server: path.join(versionPackageDir(pointer.version), 'dist', 'server.js'), version: pointer.version };
}

/**
 * Called by a server once it is ready. For a version an update installed, this is what makes
 * it stay: from here on a restart is an ordinary restart. The directories of other versions
 * are removed, since the base is what a failed start falls back on.
 */
export function confirmRunningCore(): void {
  if (!runsFromVersionsDir()) {
    return;
  }
  const pointer = readCorePointer();
  const running = readVersionOf(installDir());
  if (!pointer || !running || pointer.version !== running) {
    return;
  }
  if (pointer.state !== 'confirmed') {
    writeCorePointer({ ...pointer, state: 'confirmed', attempts: 0 });
  }
  for (const entry of listVersionDirs()) {
    if (entry !== running) {
      fs.rmSync(versionDir(entry), { recursive: true, force: true });
    }
  }
}

/** A version an update chose that did not start, for the admin UI to say so. */
export function readFailedCoreVersion(): string | null {
  const pointer = readCorePointer();
  return pointer?.state === 'failed' ? pointer.version : null;
}

function listVersionDirs(): string[] {
  try {
    return fs
      .readdirSync(versionsDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function tryTo(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}
