/**
 * The in-app update of the server core, through npm.
 *
 * The core is published as a package, so "update" is "install another version of it" and
 * "go back" is the same thing with an older number. The version is installed into a directory
 * of its own beside the running installation and takes over at the next start; what happens
 * there, and what happens when it does not start, is in `shared/coreVersions`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ComponentLogger } from '@/shared/logging/logger';
import { compareVersions } from '@/shared/semver';
import { channelOfVersion, isDevBuild, readPackageVersion, type BuildChannel } from '@/shared/serverVersion';
import {
  CORE_PACKAGE,
  clearCorePointer,
  installedMarker,
  isCoreVersion,
  isCoreVersionInstalled,
  readBaseVersion,
  readCorePointer,
  versionDir,
  versionPackageDir,
  writeCorePointer,
} from '@/shared/coreVersions';

const REGISTRY = 'https://registry.npmjs.org';
const PACKAGE_PATH = CORE_PACKAGE.replace('/', '%2F');
const MAX_LISTED_DEV_VERSIONS = 20;

/** The channel an installation follows when it is not told a version. */
export type CoreChannel = 'stable' | 'beta' | 'dev';

type DistTags = Partial<Record<'latest' | 'beta' | 'dev', string>>;

export type CommandResult = { code: number; stdout: string; stderr: string };

export type CoreUpdateDeps = {
  fetchJson: (url: string) => Promise<unknown>;
  run: (command: string, args: string[], cwd: string) => Promise<CommandResult>;
  log: ComponentLogger;
};

export type CoreUpdateResult = {
  ok: boolean;
  /** The version asked for, as it was resolved. */
  release: string;
  /** What npm was asked to install. Named for the field older Admin UIs read. */
  distUrl: string;
  targetDir: string;
  depsChanged?: boolean;
  restartRequired?: boolean;
  willRestart?: boolean;
  updatedAt?: string;
  error?: string;
};

export type CoreVersionEntry = { version: string; channel: BuildChannel; publishedAt: string | null };

export type CoreVersionList = {
  running: string;
  base: string | null;
  channel: CoreChannel;
  tags: DistTags;
  versions: CoreVersionEntry[];
};

/**
 * Which channel this installation follows.
 *
 * A build that says it is dev follows dev. Anything else is judged by its version, which
 * names its own channel (`4.0.0`, `4.0.0-beta.26`, `4.0.0-dev.<time>`): unlike the build
 * channel, this must not fall back to dev for an installation that says nothing.
 */
export function coreUpdateChannel(): CoreChannel {
  const forced = (process.env.SERVER_RELEASE_CHANNEL ?? '').trim().toLowerCase();
  if (forced === 'dev') return 'dev';
  if (forced === 'beta' || forced === 'prerelease') return 'beta';
  if (forced === 'stable' || forced === 'latest') return 'stable';
  if (isDevBuild()) return 'dev';
  const byVersion = channelOfVersion(readPackageVersion());
  return byVersion === 'stable' ? 'stable' : byVersion === 'dev' ? 'dev' : 'beta';
}

/**
 * The newest version a channel offers, from the registry's dist-tags.
 *
 * A tag only counts when the version it points at belongs on it. `latest` is where npm puts
 * anything published without a tag, so a prerelease can end up there, and a stable
 * installation must not take it. Beta follows the newer of `beta` and `latest`: after a
 * stable release the newest thing a beta installation can run is that release.
 */
export function pickChannelVersion(tags: DistTags, channel: CoreChannel): string | null {
  const stable = tags.latest && channelOfVersion(tags.latest) === 'stable' ? tags.latest : null;
  if (channel === 'stable') {
    return stable;
  }
  if (channel === 'dev') {
    return tags.dev ?? null;
  }
  const beta = tags.beta && channelOfVersion(tags.beta) !== 'dev' ? tags.beta : null;
  if (beta && stable) {
    return compareVersions(beta, stable) >= 0 ? beta : stable;
  }
  return beta ?? stable;
}

function readDistTags(value: unknown): DistTags {
  const tags: DistTags = {};
  if (value && typeof value === 'object') {
    for (const name of ['latest', 'beta', 'dev'] as const) {
      const version = (value as Record<string, unknown>)[name];
      if (typeof version === 'string' && isCoreVersion(version)) {
        tags[name] = version;
      }
    }
  }
  return tags;
}

async function fetchDistTags(fetchJson: CoreUpdateDeps['fetchJson']): Promise<DistTags> {
  return readDistTags(await fetchJson(`${REGISTRY}/-/package/${PACKAGE_PATH}/dist-tags`));
}

/** What an update asked for without a version would install, for the update check to report. */
export async function readCoreOffer(
  fetchJson: CoreUpdateDeps['fetchJson'],
): Promise<{ version: string | null; channel: CoreChannel }> {
  const channel = coreUpdateChannel();
  return { version: pickChannelVersion(await fetchDistTags(fetchJson), channel), channel };
}

/**
 * Turns what was asked for into a version: a version or a release tag (`v4.0.0`) is taken as
 * said, a channel name means the newest on that channel, and nothing or `latest` means the
 * newest on the channel this installation follows.
 */
export async function resolveCoreVersion(
  request: string | undefined,
  fetchJson: CoreUpdateDeps['fetchJson'],
): Promise<string> {
  const asked = (request ?? '').trim();
  const asVersion = asked.replace(/^v/i, '');
  if (isCoreVersion(asVersion)) {
    return asVersion;
  }
  const lowered = asked.toLowerCase();
  const channel: CoreChannel | null =
    lowered === '' || lowered === 'latest'
      ? coreUpdateChannel()
      : lowered === 'stable' || lowered === 'beta' || lowered === 'dev'
        ? lowered
        : null;
  if (!channel) {
    throw new Error(`"${asked}" is neither a version nor a channel`);
  }
  const version = pickChannelVersion(await fetchDistTags(fetchJson), channel);
  if (!version) {
    throw new Error(`no ${channel} version of ${CORE_PACKAGE} is published`);
  }
  return version;
}

/**
 * Puts a version on disk, whole and checked, without touching what runs.
 *
 * Install scripts stay off. The runtime image has no compiler, and two of the dependencies
 * build a native addon when no prebuilt one fits the platform, which is the case on arm64: with
 * scripts on, that one failed build fails the whole install. Both fall back to JavaScript when
 * the addon is absent, and the one dependency whose script is needed, the bundled ffmpeg, is run
 * by hand afterwards.
 */
export async function installCoreVersion(version: string, deps: CoreUpdateDeps): Promise<void> {
  if (isCoreVersionInstalled(version)) {
    return;
  }
  const dir = versionDir(version);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'sonn-core-version', version: '0.0.0', private: true }, null, 2)}\n`,
  );
  try {
    const install = await deps.run(
      'npm',
      ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', `${CORE_PACKAGE}@${version}`],
      dir,
    );
    if (install.code !== 0) {
      throw new Error(install.stderr.trim() || `npm install exited with code ${install.code}`);
    }

    const ffmpegDir = path.join(dir, 'node_modules', 'ffmpeg-static');
    if (fs.existsSync(path.join(ffmpegDir, 'install.js'))) {
      const ffmpeg = await deps.run(process.execPath, ['install.js'], ffmpegDir);
      if (ffmpeg.code !== 0) {
        // Not fatal: the engine prefers a system ffmpeg when there is one, and says so itself
        // when there is neither.
        deps.log.warn('server update: the bundled ffmpeg could not be fetched', {
          version,
          message: ffmpeg.stderr.trim() || `exit code ${ffmpeg.code}`,
        });
      }
    }

    // The checks a start would fail on, made while failing costs nothing: the package is the
    // version asked for, and the one native module the server cannot do without loads.
    const packageDir = versionPackageDir(version);
    if (!fs.existsSync(path.join(packageDir, 'dist', 'server.js'))) {
      throw new Error(`${CORE_PACKAGE}@${version} carries no dist/server.js`);
    }
    const check = await deps.run(
      process.execPath,
      ['-e', "const Database = require('better-sqlite3'); new Database(':memory:').close();"],
      packageDir,
    );
    if (check.code !== 0) {
      throw new Error(`the installed version does not load: ${check.stderr.trim() || `exit code ${check.code}`}`);
    }
    fs.writeFileSync(installedMarker(version), '');
    if (!isCoreVersionInstalled(version)) {
      throw new Error(`${CORE_PACKAGE}@${version} did not install as that version`);
    }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function performCoreUpdate(
  request: string | undefined,
  willRestart: boolean,
  deps: CoreUpdateDeps,
): Promise<CoreUpdateResult> {
  let release = (request ?? '').trim() || 'latest';
  let spec = '';
  let targetDir = '';
  try {
    const version = await resolveCoreVersion(request, deps.fetchJson);
    release = version;
    spec = `${CORE_PACKAGE}@${version}`;
    targetDir = versionDir(version);
    const running = readPackageVersion();
    const base = readBaseVersion() ?? running;
    deps.log.info('server update started', { version, running, base });

    if (version === running && readCorePointer()?.state !== 'failed') {
      return { ok: true, release, distUrl: spec, targetDir, restartRequired: false, willRestart: false };
    }
    if (version === base) {
      // The base is on disk already and is what runs when nothing else is chosen.
      clearCorePointer();
    } else {
      await installCoreVersion(version, deps);
      writeCorePointer({ version, base, state: 'pending', attempts: 0 });
    }
    deps.log.info('server update finished', { version, willRestart });
    return {
      ok: true,
      updatedAt: new Date().toISOString(),
      depsChanged: true,
      restartRequired: true,
      willRestart,
      release,
      distUrl: spec,
      targetDir,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log.warn('server update failed', { release, message });
    return { ok: false, error: message, restartRequired: false, willRestart: false, release, distUrl: spec, targetDir };
  }
}

/**
 * The versions that can be chosen, newest first. Dev builds are listed only for an installation
 * that follows dev, and then only the most recent: one is published for every change. A version
 * marked deprecated on the registry is left out, which is how one is withdrawn from the list.
 */
export async function listCoreVersions(fetchJson: CoreUpdateDeps['fetchJson']): Promise<CoreVersionList> {
  const document = (await fetchJson(`${REGISTRY}/${PACKAGE_PATH}`)) as {
    'dist-tags'?: unknown;
    versions?: Record<string, unknown>;
    time?: Record<string, unknown>;
  } | null;
  const channel = coreUpdateChannel();
  const time = document?.time ?? {};
  const published = document?.versions ?? {};
  const entries: CoreVersionEntry[] = Object.keys(published)
    .filter(isCoreVersion)
    .filter((version) => !(published[version] as { deprecated?: unknown } | null)?.deprecated)
    .map((version) => ({
      version,
      channel: channelOfVersion(version),
      publishedAt: typeof time[version] === 'string' ? (time[version] as string) : null,
    }))
    .sort((a, b) => compareVersions(b.version, a.version));
  let devListed = 0;
  const versions = entries.filter((entry) => {
    if (entry.channel !== 'dev') {
      return true;
    }
    devListed += 1;
    return channel === 'dev' && devListed <= MAX_LISTED_DEV_VERSIONS;
  });
  return {
    running: readPackageVersion(),
    base: readBaseVersion(),
    channel,
    tags: readDistTags(document?.['dist-tags']),
    versions,
  };
}
