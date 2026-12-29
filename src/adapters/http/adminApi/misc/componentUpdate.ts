/**
 * The in-app update of one component package, through npm.
 *
 * A component is a dependency of the server that is published on its own, so a fix in one
 * reaches an installation without a release of the server. Updating it is `npm install` of
 * another version, and where that runs decides everything: npm takes the directory it is
 * started in for the project, and installs whatever that project is missing.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { ComponentLogger } from '@/shared/logging/logger';
import { installDir } from '@/shared/paths';
import type { CommandResult } from '@/adapters/http/adminApi/misc/coreUpdate';

export const ADDON_PACKAGE_PREFIX = '@sonn-audio/node-';

export type ComponentUpdateDeps = {
  run: (command: string, args: string[], cwd: string) => Promise<CommandResult>;
  log: ComponentLogger;
};

export type ComponentPackageUpdateResult = {
  ok: boolean;
  name: string;
  requestedVersion: string | null;
  installed: string | null;
  declared: string | null;
  updatedAt?: string;
  error?: string;
  /** A package already loaded stays loaded: a changed version takes effect in a new process. */
  restartRequired: boolean;
  /** The server ends itself after the response so it is started again with the new version. */
  willRestart: boolean;
};

export function readDeclaredAddonPackages(): Record<string, string> {
  try {
    const json = readFileSync(installDir('package.json'), 'utf8');
    const parsed = JSON.parse(json) as { dependencies?: Record<string, string> };
    const deps = parsed.dependencies ?? {};
    const result: Record<string, string> = {};
    for (const [name, range] of Object.entries(deps)) {
      if (!name.startsWith(ADDON_PACKAGE_PREFIX)) continue;
      if (typeof range !== 'string') continue;
      result[name] = range;
    }
    return result;
  } catch {
    return {};
  }
}

export function readInstalledPackageVersion(name: string): string | null {
  const home = findPackageHome(name);
  if (!home) {
    return null;
  }
  try {
    const json = readFileSync(manifestIn(home, name), 'utf8');
    const parsed = JSON.parse(json) as { version?: string };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function manifestIn(home: string, name: string): string {
  return join(home, 'node_modules', ...name.split('/').filter(Boolean), 'package.json');
}

/**
 * The directory whose `node_modules` holds a dependency of this installation.
 *
 * That is the installation itself in a checkout, and one or more levels up once the server is
 * itself installed as a package and npm hoisted the dependency beside it. So the search goes
 * the way Node's own resolution does.
 */
function findPackageHome(name: string): string | null {
  let dir = installDir();
  for (;;) {
    if (existsSync(manifestIn(dir, name))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** The directory the server was installed into as a package, or null when it is a checkout. */
function packageHost(): string | null {
  const dir = installDir();
  const at = dir.lastIndexOf(`${sep}node_modules${sep}`);
  return at < 0 ? null : dir.slice(0, at);
}

/**
 * Where npm replaces a component, and with which options.
 *
 * A checkout is its own project: npm runs in it as it always did, and records the new version
 * in its manifest.
 *
 * A server installed as a package is not a project, it is a dependency of one. Its components
 * sit where npm put them when it installed the server: beside it when they were hoisted, which
 * is the image, or inside it when the package's own lockfile kept them there, which is a
 * version an update installed. npm has to run in the directory that holds them. Started in the
 * server's own directory while the components are beside it, it finds a project without a
 * single dependency installed and installs all of them a second time, the development tools
 * included, building every native add-on on the way, in an image that has no compiler (#536).
 *
 * So no development dependencies there, and no install scripts: nothing but the one package
 * is to change, and what is already built stays as it is. The version is recorded, as in a
 * checkout. Left unrecorded, the next component update would work from the old record and put
 * this one back.
 */
export function componentInstallCommand(name: string, packageSpec: string): { cwd: string; args: string[] } {
  const args = ['install', packageSpec, '--no-audit', '--no-fund'];
  const host = packageHost();
  if (host === null) {
    return { cwd: installDir(), args };
  }
  return { cwd: findPackageHome(name) ?? host, args: [...args, '--omit=dev', '--ignore-scripts'] };
}

/** A component and the version asked for; null is the newest. */
export type ComponentVersion = { name: string; version: string | null };

/**
 * Replaces a component, and with it any others named in `also`, so that several take one restart.
 * What it answers is about the first; the restart is for all of them.
 */
export async function performComponentPackageUpdate(
  name: string,
  requestedVersion: string | null,
  restartFollows: boolean,
  deps: ComponentUpdateDeps,
  also: ComponentVersion[] = [],
): Promise<ComponentPackageUpdateResult> {
  const wanted = [{ name, version: requestedVersion }, ...also];
  const specs = wanted.map((part) => `${part.name}@${part.version ?? 'latest'}`);
  const packageSpec = specs.join(' ');
  const installedNow = (): (string | null)[] => wanted.map((part) => readInstalledPackageVersion(part.name));
  const previous = installedNow();
  const failed = (message: string): ComponentPackageUpdateResult => {
    deps.log.warn('component update failed', { packageSpec, message });
    return {
      ok: false,
      name,
      requestedVersion,
      installed: readInstalledPackageVersion(name),
      declared: readDeclaredAddonPackages()[name] ?? null,
      error: message,
      restartRequired: false,
      willRestart: false,
    };
  };

  try {
    // One npm run for all that live in the same place, so they are installed together or not at all.
    const commands = new Map<string, string[]>();
    wanted.forEach((part, index) => {
      const { cwd, args } = componentInstallCommand(part.name, specs[index] ?? '');
      const before = commands.get(cwd);
      commands.set(cwd, before ? [...before.slice(0, 1), args[1] ?? '', ...before.slice(1)] : args);
    });
    for (const [cwd, args] of commands) {
      deps.log.info('component update started', { packageSpec, previous, cwd });
      const { code, stderr } = await deps.run('npm', args, cwd);
      if (code !== 0) {
        return failed(stderr.trim() || `npm exited with code ${code}`);
      }
    }

    const after = installedNow();
    const installed = after[0] ?? null;
    const declared = readDeclaredAddonPackages()[name] ?? null;
    const restartRequired = after.some((version, index) => version !== previous[index]);
    const willRestart = restartRequired && restartFollows;
    deps.log.info('component update finished', { packageSpec, previous, installed: after, declared, willRestart });
    return {
      ok: true,
      name,
      requestedVersion,
      installed,
      declared,
      updatedAt: new Date().toISOString(),
      restartRequired,
      willRestart,
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}
