/**
 * What a web bundle says about itself.
 *
 * The Admin UI and Sonn UI are separate repositories on their own release cadence, and
 * an install mixes and matches: the server core updates on one button, each bundle on
 * another, in whatever order somebody presses them. Nothing stopped a bundle that needs an
 * endpoint this core does not have from being installed onto it, and the result is not an
 * error anybody sees — it is a console that renders and then quietly 404s.
 *
 * So each bundle ships a `version.json` beside its `index.html`:
 *
 *     { "version": "6.1.0", "minCore": "4.0.0-beta.22" }
 *
 * `minCore` is the oldest core that can serve this bundle. It is written by hand in the
 * bundle's own `package.json` (`sonn.minCore`) and emitted into the build, so it travels
 * with the artefact — the release tarball, a local build, and the copy the server fetches
 * all carry it without any of them knowing about it.
 *
 * Both fields are optional on purpose. Every bundle released before this existed has
 * neither, and those must keep installing: see `satisfiesMin`, which is open on unknowns.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dataDir } from '@/shared/paths';
import { compareVersions, satisfiesMin } from '@/shared/semver';

/** The sub-directory of `publicDir` a bundle is served from, and the path it is served at. */
export type WebBundleName = 'admin' | 'ui';

export type BundleManifest = {
  version: string | null;
  /** Oldest server core that can serve this bundle, or null when it does not say. */
  minCore: string | null;
};

/** A bundle as the status endpoint reports it: what is installed, and whether it fits. */
export type BundleStatus = BundleManifest & {
  installed: string | null;
  /** False only when the bundle states a minimum this core is genuinely below. */
  satisfied: boolean;
};

const EMPTY: BundleManifest = { version: null, minCore: null };

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Reads a manifest that has already been parsed — an HTTP client handing back JSON, say. */
export function manifestFrom(value: unknown): BundleManifest {
  if (!value || typeof value !== 'object') {
    return EMPTY;
  }
  const parsed = value as { version?: unknown; minCore?: unknown };
  return { version: text(parsed.version), minCore: text(parsed.minCore) };
}

/** Parses manifest JSON. Anything unexpected reads as "said nothing", never as a throw:
 *  this runs on the path of a status request and inside an update's preflight, and a
 *  malformed file must degrade to the pre-manifest behaviour rather than break either. */
export function parseBundleManifest(raw: string): BundleManifest {
  try {
    return manifestFrom(JSON.parse(raw));
  } catch {
    return EMPTY;
  }
}

/** Reads `version.json` from a bundle directory. A bundle that was never fetched, or one
 *  built before the manifest existed, reads as empty rather than missing. */
export function readBundleManifest(bundleDir: string): BundleManifest {
  try {
    return parseBundleManifest(readFileSync(join(bundleDir, 'version.json'), 'utf8'));
  } catch {
    return EMPTY;
  }
}

export function bundleDir(publicDir: string, name: WebBundleName): string {
  return join(publicDir, name);
}

/** Where an in-app update puts a bundle: under the data directory, never into `public/`. */
export function updatedBundleDir(name: WebBundleName): string {
  return dataDir('web', name);
}

function fetchedForFile(name: WebBundleName): string {
  return join(dirname(updatedBundleDir(name)), `${name}.fetched-for-core`);
}

let bundleGeneration = 0;

/** Counts in-app bundle updates, so an answer worked out from disk can be kept until one happens. */
export function currentBundleGeneration(): number {
  return bundleGeneration;
}

/** Called by the in-app update once a fetched bundle is in place under `updatedBundleDir`. */
export function noteBundleFetched(name: WebBundleName, runningCore: string): void {
  const file = fetchedForFile(name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${runningCore}\n`);
  bundleGeneration += 1;
}

function fetchedForCore(name: WebBundleName): string | null {
  try {
    return readFileSync(fetchedForFile(name), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * The directory a bundle is served from: the one that shipped with this core, or the one an
 * in-app update fetched.
 *
 * The fetched one is state, and it outlives the core it was fetched for. A newer core ships a
 * newer bundle and must not go on serving the old fetched one, so across a core change the
 * fetched bundle is used only while it is at least as new as the shipped one. On the core it
 * was fetched for it is used whatever its version: somebody chose it, and may have chosen an
 * older one on purpose. A core put back to an older version must not serve a bundle that needs
 * the newer one, which is the same `minCore` rule the update applies before installing —
 * waived, as there, when `newestWins`.
 */
export function servedBundleDir(
  publicDir: string,
  name: WebBundleName,
  runningCore: string,
  newestWins = false,
): string {
  const shipped = bundleDir(publicDir, name);
  const updated = updatedBundleDir(name);
  if (!existsSync(join(updated, 'index.html'))) {
    return shipped;
  }
  const updatedManifest = readBundleManifest(updated);
  if (!newestWins && !satisfiesMin(runningCore, updatedManifest.minCore)) {
    return shipped;
  }
  if (fetchedForCore(name) === runningCore) {
    return updated;
  }
  const shippedVersion = readBundleManifest(shipped).version;
  if (updatedManifest.version && shippedVersion && compareVersions(updatedManifest.version, shippedVersion) < 0) {
    return shipped;
  }
  return updated;
}

/** Why a bundle may not be installed here. */
export type BundleRejection = { requiredCore: string; runningCore: string };

/**
 * The decision an update's preflight makes, with no file system or network in it.
 *
 * Separate from the update that calls it so the rule can be tested directly: the part worth
 * being sure about is *which* pairings are refused, not that a tarball can be moved.
 * Returns null for "install it", which is the answer for every bundle that states no
 * minimum and every core too unusual to order.
 */
export function rejectIfCoreTooOld(
  runningCore: string,
  manifest: BundleManifest,
): BundleRejection | null {
  if (satisfiesMin(runningCore, manifest.minCore) || !manifest.minCore) {
    return null;
  }
  return { requiredCore: manifest.minCore, runningCore };
}

/** The installed bundle, judged against the core that is running it. */
export function describeBundle(
  publicDir: string,
  name: WebBundleName,
  runningCore: string,
  newestWins = false,
): BundleStatus {
  const manifest = readBundleManifest(servedBundleDir(publicDir, name, runningCore, newestWins));
  return {
    ...manifest,
    installed: manifest.version,
    satisfied: satisfiesMin(runningCore, manifest.minCore),
  };
}

/**
 * The minimum bundle versions this core asks for, from its own `package.json`.
 *
 * The mirror image of `minCore`, and it cannot be a gate: by the time a core notices the
 * console is too old, that console is already the one rendering the page. It exists so the
 * UI can say so out loud and point at its own update button. Which means the first bundle
 * able to show that message is the one that ships support for reading this — for an install
 * upgrading from before, the warning starts working one UI update later.
 */
export type CoreBundleRequirements = { adminUi: string | null; sonnUi: string | null };

export function readCoreBundleRequirements(packageJsonPath: string): CoreBundleRequirements {
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      sonn?: { minAdminUi?: unknown; minSonnUi?: unknown };
    };
    return {
      adminUi: text(parsed.sonn?.minAdminUi),
      sonnUi: text(parsed.sonn?.minSonnUi),
    };
  } catch {
    return { adminUi: null, sonnUi: null };
  }
}

/**
 * Removes what the player left under the data directory: the copy an in-app update fetched, the note
 * of the core it was fetched for, and the staging and backup directories an interrupted update leaves.
 *
 * The player was the other web bundle, served at `/player/`. Sonn UI took its place and nothing serves
 * it any more, so on an installation that once updated it these are only files nobody reads. Called
 * once the running core is confirmed, not before: a core that does not start puts the previous one
 * back, and that one still serves the player it fetched.
 */
export async function removeRetiredPlayer(): Promise<string[]> {
  const web = dirname(updatedBundleDir('ui'));
  let names: string[];
  try {
    names = await readdir(web);
  } catch {
    return [];
  }
  const retired = names.filter(
    (name) =>
      name === 'player' ||
      name === 'player.fetched-for-core' ||
      name.startsWith('player-staging-') ||
      name.startsWith('player-backup-'),
  );
  for (const name of retired) {
    await rm(join(web, name), { recursive: true, force: true });
  }
  return retired;
}
