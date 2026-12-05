import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SoloistKeptBuild } from '@/domain/config/types';
import { createLogger } from '@/shared/logging/logger';
import { probeBinary, soloistBinaryPath } from '@/adapters/inputs/spotify/soloist/soloistProcess';

const log = createLogger('Input', 'SoloistBuilds');

/**
 * How many versions are kept beside the one in use and the last one that played.
 *
 * Spotify can publish several versions in a day, so a plain count kept three copies of a build that
 * would not play and let go of the one that did: 1.4.0.33 was gone after 2.0.0.2, 2.0.0.4 and
 * 2.0.0.5 (#483). The last version that played is therefore kept apart from these.
 */
export const OTHER_VERSIONS_KEPT = 2;

/**
 * The Soloist versions on this machine, beside the one in use.
 *
 * The version in use stays where it always was, at `soloistBinaryPath()`, so nothing that starts a
 * process needs to know about any of this. The others wait here, one directory per version, and
 * only ever on the machine that downloaded them: Spotify does not allow handing the program on.
 */
export function buildsDir(): string {
  return path.join(path.dirname(soloistBinaryPath()), 'builds');
}

function keptBinaryPath(version: string): string {
  return path.join(buildsDir(), version.replace(/[^0-9A-Za-z._-]/g, '_'), 'soloist');
}

/** Numeric, part by part: 2.0.0.10 is newer than 2.0.0.9. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isExpired(build: SoloistKeptBuild, now: number): boolean {
  return typeof build.expiresAt === 'number' && build.expiresAt <= now;
}

/**
 * Which versions stay: the one in use, the last one that played, and the newest few others.
 * Anything expired goes, except the version in use, which is replaced rather than deleted.
 */
export function selectKept(
  builds: SoloistKeptBuild[],
  activeVersion: string | undefined,
  now: number,
): { keep: SoloistKeptBuild[]; drop: SoloistKeptBuild[] } {
  const active = builds.find((build) => build.version === activeVersion);
  const others = builds.filter((build) => build.version !== activeVersion);
  const usable = others.filter((build) => !isExpired(build, now));
  const lastPlayed = usable
    .filter((build) => typeof build.playedAt === 'number')
    .sort((a, b) => (b.playedAt ?? 0) - (a.playedAt ?? 0))[0];
  const newest = usable
    .filter((build) => build !== lastPlayed)
    .sort((a, b) => compareVersions(b.version, a.version))
    .slice(0, OTHER_VERSIONS_KEPT);
  const keep = [active, lastPlayed, ...newest].filter((build): build is SoloistKeptBuild => Boolean(build));
  return { keep, drop: builds.filter((build) => !keep.includes(build)) };
}

/** The newest version that is kept, has not expired and is not the one in use. */
export function newestUsable(
  builds: SoloistKeptBuild[],
  activeVersion: string | undefined,
  now: number,
): SoloistKeptBuild | null {
  return (
    builds
      .filter((build) => build.version !== activeVersion && !isExpired(build, now))
      .sort((a, b) => compareVersions(b.version, a.version))[0] ?? null
  );
}

function upsert(builds: SoloistKeptBuild[], entry: SoloistKeptBuild): SoloistKeptBuild[] {
  const existing = builds.find((build) => build.version === entry.version);
  const merged: SoloistKeptBuild = existing
    ? { ...existing, ...entry, playedAt: entry.playedAt ?? existing.playedAt }
    : entry;
  return [...builds.filter((build) => build.version !== entry.version), merged];
}

async function exists(file: string): Promise<boolean> {
  return fsp
    .stat(file)
    .then((stat) => stat.isFile())
    .catch(() => false);
}

/** Put the version in use aside, so going back to it later is possible. */
async function stashActive(version: string): Promise<void> {
  const target = keptBinaryPath(version);
  if (await exists(target)) return;
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const staging = `${target}.new`;
  await fsp.copyFile(soloistBinaryPath(), staging);
  await fsp.chmod(staging, 0o700);
  await fsp.rename(staging, target);
}

async function prune(builds: SoloistKeptBuild[], activeVersion: string | undefined, now: number) {
  const { keep, drop } = selectKept(builds, activeVersion, now);
  for (const build of drop) {
    await fsp.rm(path.dirname(keptBinaryPath(build.version)), { recursive: true, force: true }).catch(() => undefined);
    log.info('soloist version removed', { version: build.version, expired: isExpired(build, now) });
  }
  return keep;
}

export type BuildPlacement = {
  /**
   * `installed`: there was none. `renewed`: the version in use, built again. `activated`: a new
   * version is in use, the previous one kept. `kept`: a new version is kept, not put to use.
   */
  outcome: 'installed' | 'renewed' | 'activated' | 'kept';
  version: string;
  previous?: string;
  /** The version in use afterwards. */
  activeVersion: string;
  builds: SoloistKeptBuild[];
};

/**
 * Take a downloaded or uploaded program onto this machine.
 *
 * What it is decides where it goes, and only `--version` can tell: the same version as the one in
 * use replaces it, since that is Spotify renewing a build before it expires; another version is
 * put to use when `activate` says so, and otherwise waits beside it.
 */
export async function placeBuild(
  program: Buffer,
  options: { activate: boolean; builds: SoloistKeptBuild[]; now?: number },
): Promise<BuildPlacement> {
  const now = options.now ?? Date.now();
  const incoming = path.join(buildsDir(), '.incoming', 'soloist');
  await fsp.mkdir(path.dirname(incoming), { recursive: true });
  await fsp.writeFile(incoming, program, { mode: 0o700 });
  const probe = await probeBinary(incoming);
  if (!probe.version) {
    await fsp.rm(incoming, { force: true });
    throw new Error('the program did not say which version it is');
  }
  const version = probe.version;
  const entry: SoloistKeptBuild = { version, expiresAt: probe.expiresAt, installedAt: now };
  const active = await probeBinary();
  const activeVersion = active.present ? active.version : undefined;
  let builds = options.builds;
  const target = soloistBinaryPath();

  if (!activeVersion || version === activeVersion) {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.rename(incoming, target);
    builds = upsert(builds, entry);
    const outcome = activeVersion ? 'renewed' : 'installed';
    log.info(outcome === 'renewed' ? 'soloist renewed' : 'soloist installed', { version, expiresAt: probe.expiresAt });
    return { outcome, version, activeVersion: version, builds: await prune(builds, version, now) };
  }

  if (options.activate) {
    await stashActive(activeVersion);
    builds = upsert(builds, activeEntry(builds, activeVersion, active.expiresAt, now));
    await fsp.rename(incoming, target);
    await fsp.rm(path.dirname(keptBinaryPath(version)), { recursive: true, force: true });
    builds = upsert(builds, entry);
    log.info('soloist version put to use', { version, previous: activeVersion });
    return { outcome: 'activated', version, previous: activeVersion, activeVersion: version, builds: await prune(builds, version, now) };
  }

  const kept = keptBinaryPath(version);
  await fsp.mkdir(path.dirname(kept), { recursive: true });
  await fsp.rename(incoming, kept);
  builds = upsert(builds, activeEntry(builds, activeVersion, active.expiresAt, now));
  builds = upsert(builds, entry);
  log.info('soloist version kept, not put to use; automatic updates are off', { version, inUse: activeVersion });
  return { outcome: 'kept', version, activeVersion, builds: await prune(builds, activeVersion, now) };
}

/** The entry for the version in use, keeping what is already known about it. */
function activeEntry(
  builds: SoloistKeptBuild[],
  version: string,
  expiresAt: number | undefined,
  now: number,
): SoloistKeptBuild {
  const existing = builds.find((build) => build.version === version);
  return {
    version,
    installedAt: existing?.installedAt ?? now,
    expiresAt: expiresAt ?? existing?.expiresAt,
    ...(existing?.playedAt ? { playedAt: existing.playedAt } : {}),
  };
}

/** Put a kept version back to use, keeping the one it replaces. */
export async function activateKept(
  version: string,
  builds: SoloistKeptBuild[],
  now: number = Date.now(),
): Promise<{ previous?: string; builds: SoloistKeptBuild[] }> {
  const source = keptBinaryPath(version);
  if (!(await exists(source))) {
    throw new Error(`soloist ${version} is not kept on this machine`);
  }
  const active = await probeBinary();
  const activeVersion = active.present ? active.version : undefined;
  if (activeVersion === version) {
    return { builds };
  }
  let next = builds;
  if (activeVersion) {
    await stashActive(activeVersion);
    next = upsert(next, activeEntry(next, activeVersion, active.expiresAt, now));
  }
  await fsp.rename(source, soloistBinaryPath());
  await fsp.rm(path.dirname(source), { recursive: true, force: true });
  log.info('soloist version put back to use', { version, previous: activeVersion });
  return { previous: activeVersion, builds: await prune(next, version, now) };
}

/** Record that a track played on this version: one that has played is one known to work. */
export function notePlayed(
  builds: SoloistKeptBuild[],
  version: string,
  expiresAt: number | undefined,
  now: number,
): SoloistKeptBuild[] | null {
  const existing = builds.find((build) => build.version === version);
  // Once a day is enough to know it works, and spares the config a write on every track.
  if (existing?.playedAt && now - existing.playedAt < 24 * 3600_000) {
    return null;
  }
  return upsert(builds, {
    version,
    installedAt: existing?.installedAt ?? now,
    expiresAt: existing?.expiresAt ?? expiresAt,
    playedAt: now,
  });
}
