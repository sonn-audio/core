import type { IncomingMessage, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { createWriteStream, promises as fs, existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { installDir } from '@/shared/paths';
import { pipeline } from 'node:stream/promises';
import {
  isDevBuild,
  readBuildChannel,
  readBuildVersion,
  readGitBranch,
  readPackageVersion,
} from '@/shared/serverVersion';
import { defaultServerName } from '@/domain/config/serverName';
import { compareVersions } from '@/shared/semver';
import {
  describeBundle,
  updatedBundleDir,
  noteBundleFetched,
  readBundleManifest,
  readCoreBundleRequirements,
  rejectIfCoreTooOld,
  type WebBundleName,
} from '@/shared/bundleManifest';
import { readBaseVersion, readFailedCoreVersion } from '@/shared/coreVersions';
import { RESTART_EXIT_CODE, startedByLauncher } from '@/shared/coreLauncher';
import {
  listCoreVersions,
  readCoreOffer,
  performCoreUpdate,
  type CoreUpdateDeps,
  type CoreUpdateResult,
} from '@/adapters/http/adminApi/misc/coreUpdate';
import type { ComponentLogger } from '@/shared/logging/logger';
import { effectiveLogLevel, logManager } from '@/shared/logging/logger';
import { logBuffer } from '@/shared/logging/logBuffer';
import { problemLog } from '@/shared/logging/problemLog';
import type { LogLevel } from '@/types/logLevel';
import type { ConfigPort } from '@/ports/ConfigPort';
import { hasAdminUser, hasUsers, isAdminLoginRequired } from '@/application/auth/localUsers';
import { standingConditions, type StandingCondition } from '@/shared/conditions/standingConditions';
import { readHostSettings } from '@/shared/hostSettings';
import { lastMiniserverConfig } from '@/shared/conditions/miniserverConfigRecord';
import { extractSessionId } from '@/adapters/http/adminApi/auth/adminSessionStore';
import type { GroupManagerReadPort } from '@/application/groups/groupManager';
import type { SnapcastCore } from '@/adapters/outputs/snapcast/snapcastCore';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import type { LoxoneWsNotifier } from '@/adapters/loxone/ws/notifier';
import type { SonnCorePeerRegistry } from '@/adapters/discovery/sonnCorePeerRegistry';
import { buildAudioServersList } from '@/adapters/discovery/audioServersList';
import { defaultConfig } from '@/adapters/http/adminApi/config/configHandlers';
import { fetchUpstreamJson } from '@/adapters/http/adminApi/misc/upstreamJson';
import {
  bundleAssetUrl,
  resolveBundleRelease,
  type ReleaseChannel,
  type ResolvedBundleRelease,
} from '@/shared/bundleRelease';
import { createUpdateChecker } from '@/adapters/http/adminApi/misc/updateCheck';

const ADDON_PACKAGE_PREFIX = '@sonn-audio/node-';

function ttlFromEnv(name: string, fallbackMs: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : fallbackMs;
}

/**
 * One checker for the whole process, so every admin browser, tab and device behind one
 * IP shares a single set of upstream queries instead of each spending from the same
 * GitHub budget on every page load.
 *
 * GitHub release lookups are rate-limited (60 req/h per IP unauthenticated, 5000 with
 * a `GITHUB_TOKEN`) so core/UI/player tags refresh on a slow cadence. npm has no such
 * limit, so component packages refresh fast — that is where "new version → button
 * within ~a minute, no page refresh" comes from. Both TTLs are overridable (seconds).
 */
const updateChecker = createUpdateChecker({
  fetchJson: fetchUpstreamJson,
  declaredPackages: () => readDeclaredAddonPackages(),
  coreOffer: () => readCoreOffer(fetchUpstreamJson),
  githubTtlMs: ttlFromEnv('UPDATE_CHECK_GITHUB_TTL_S', 15 * 60 * 1000),
  npmTtlMs: ttlFromEnv('UPDATE_CHECK_NPM_TTL_S', 60 * 1000),
});

type AdminUiUpdateRequest = { release?: string };

type AdminUiUpdateResult = {
  ok: boolean;
  release: string;
  distUrl: string;
  targetDir: string;
  updatedAt?: string;
  error?: string;
  /**
   * Why it did not happen, when the answer is not "something broke".
   *
   * `core-too-old` is the bundle refusing this server rather than a failure to install,
   * and the route turns it into a 409 so the UI can say which core is needed instead of
   * showing the red box it shows for a download that died halfway.
   */
  reason?: 'core-too-old';
  /** The same text as `error`, under the key the Admin UI's error handler reads. */
  message?: string;
  /** The `minCore` the rejected bundle asked for, and what this server runs. */
  requiredCore?: string;
  runningCore?: string;
  /** The version that was installed, read back from the swapped-in manifest. */
  installed?: string | null;
};

/** Result of a server-core update. Extends the web-bundle shape with the
 *  dependency-sync + restart signals that only apply to the backend. */
type ComponentPackageUpdateRequest = {
  name?: string;
  version?: string;
};

type ComponentPackageUpdateResult = {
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

export type RuntimeConfigSlice = {
  loxone: { firmwareVersion: string; apiVersion: string };
  http: { publicDir: string };
};

export type MiscHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  groupManager: GroupManagerReadPort;
  snapcastCore: SnapcastCore;
  runtimeConfig: RuntimeConfigSlice;
  onReinitialize?: () => Promise<boolean>;
  onSoftRestart?: () => Promise<boolean>;
  onLoxoneToggle?: (enabled: boolean) => Promise<void>;
  loxoneNotifier?: LoxoneWsNotifier;
  sonnCorePeers: SonnCorePeerRegistry;
  /**
   * Versions the speakers are running, oldest first.
   *
   * Here rather than on its own screen because "something is behind" has one home in this UI: the
   * chip in the shell reads this payload, and a speaker left on an old build is exactly the kind of
   * thing nobody goes looking for.
   */
  sonnClientVersions?: () => string[];
  /**
   * The streaming accounts whose service refuses their sign-in. Asked when the list is, since an
   * account's state is the provider's to know and is not raised anywhere.
   */
  accountsRefused?: () => Array<{ id: string; provider: string; name: string }>;
  /** Whether this request carries a valid admin session; see handleInfo. */
  isAuthenticated: (req: IncomingMessage) => boolean;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * A refused bundle is not a broken server.
 *
 * 409 rather than 500, because nothing went wrong: the install was declined because this
 * core is older than the bundle requires, the previous bundle is untouched, and the fix is
 * an action the user takes (update the core first) rather than a retry.
 */
function webBundleFailureStatus(result: AdminUiUpdateResult): number {
  return result.reason === 'core-too-old' ? 409 : 500;
}

export function buildMiscRoutes(deps: MiscHandlerDeps): Route[] {
  // In-flight gates — captured by handler closures so /adminui/update and
  // /components/update reject overlapping requests with 409.
  let adminUiUpdateInFlight: Promise<AdminUiUpdateResult> | null = null;
  let playerUpdateInFlight: Promise<AdminUiUpdateResult> | null = null;
  let serverUpdateInFlight: Promise<CoreUpdateResult> | null = null;
  let componentPackageUpdateInFlight: Promise<ComponentPackageUpdateResult> | null = null;
  const containerized = detectContainerized();

  return [
    {
      method: 'POST',
      pattern: /^\/snapcast\/clients\/([^/]+)\/stream$/,
      handler: async (req, res, match) => {
        const clientId = decodeURIComponent(match[1] ?? '').trim();
        const body = (await deps.readJsonBody(req, res)) as { streamId?: string } | null;
        if (res.writableEnded) {
          return;
        }
        const streamId = body?.streamId?.trim();
        if (!clientId || !streamId) {
          deps.sendJson(res, 400, { error: 'invalid-snapcast-mapping' });
          return;
        }
        const result = deps.snapcastCore.setClientStream(clientId, streamId);
        deps.sendJson(res, 200, { clientId, streamId, ...result });
      },
    },
    {
      method: 'POST',
      pattern: /^\/setup\/reinitialize$/,
      handler: async (_req, res) => handleReinitialize(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/setup\/restart$/,
      handler: async (_req, res) => handleSoftRestart(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/setup\/loxone$/,
      handler: async (req, res) => handleLoxoneToggle(req, res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/adminui\/update$/,
      handler: async (req, res) => {
        if (adminUiUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'adminui-update-in-progress' });
          return;
        }
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        const task = performAdminUiUpdate(release || undefined, deps);
        adminUiUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, webBundleFailureStatus(result), result);
            return;
          }
          deps.sendJson(res, 200, result);
        } finally {
          if (adminUiUpdateInFlight === task) {
            adminUiUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/player\/update$/,
      handler: async (req, res) => {
        if (playerUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'player-update-in-progress' });
          return;
        }
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        const task = performWebBundleUpdate(PLAYER_BUNDLE, release || undefined, deps);
        playerUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, webBundleFailureStatus(result), result);
            return;
          }
          deps.sendJson(res, 200, result);
        } finally {
          if (playerUpdateInFlight === task) {
            playerUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/server\/update$/,
      handler: async (req, res) => {
        if (serverUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'server-update-in-progress' });
          return;
        }
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        const willRestart = restartWillFollow(containerized);
        const task = performCoreUpdate(release || undefined, willRestart, coreUpdateDeps(deps));
        serverUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, 500, result);
            return;
          }
          deps.sendJson(res, 200, result);
          if (result.willRestart) {
            deps.log.info('server update: restarting to apply new code', {});
            scheduleRestart();
          }
        } finally {
          if (serverUpdateInFlight === task) {
            serverUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/server\/versions$/,
      handler: async (_req, res) => {
        try {
          deps.sendJson(res, 200, await listCoreVersions(fetchUpstreamJson));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          deps.log.warn('server versions unavailable', { message });
          deps.sendJson(res, 502, { error: 'server-versions-unavailable', message });
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/components\/update$/,
      handler: async (req, res) => {
        if (componentPackageUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'component-update-in-progress' });
          return;
        }
        const body = (await deps.readJsonBody(req, res)) as ComponentPackageUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        const requestedVersionRaw = typeof body?.version === 'string' ? body.version.trim() : '';
        if (!name) {
          deps.sendJson(res, 400, { error: 'component-name-required' });
          return;
        }
        const declaredPackages = readDeclaredAddonPackages();
        if (!Object.prototype.hasOwnProperty.call(declaredPackages, name)) {
          deps.sendJson(res, 400, { error: 'component-not-declared' });
          return;
        }
        if (!name.startsWith(ADDON_PACKAGE_PREFIX)) {
          deps.sendJson(res, 400, { error: 'invalid-component-package' });
          return;
        }
        const requestedVersion = requestedVersionRaw || null;
        if (requestedVersion && !/^[0-9A-Za-z.+_-]+$/.test(requestedVersion)) {
          deps.sendJson(res, 400, { error: 'invalid-component-version' });
          return;
        }
        const task = performComponentPackageUpdate(
          name,
          requestedVersion,
          restartWillFollow(containerized),
          deps,
        );
        componentPackageUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, 500, result);
            return;
          }
          deps.sendJson(res, 200, result);
          if (result.willRestart) {
            deps.log.info('component update: restarting to load the new version', { name });
            scheduleRestart();
          }
        } finally {
          if (componentPackageUpdateInFlight === task) {
            componentPackageUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/info$/,
      handler: (req, res) => handleInfo(req, res, deps, containerized),
    },
    {
      method: 'GET',
      pattern: /^\/updates\/check$/,
      handler: async (req, res) => {
        const force = (() => {
          try {
            return new URL(req.url ?? '', 'http://localhost').searchParams.get('force') === '1';
          } catch {
            return false;
          }
        })();
        try {
          // Caching, coalescing, backoff and stale-on-failure live in the checker.
          deps.sendJson(res, 200, await updateChecker.check(force));
        } catch (err) {
          deps.log.warn('update check failed', { err });
          deps.sendJson(res, 502, { error: 'update-check-failed' });
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/audioservers$/,
      handler: (_req, res) => handleAudioServers(res, deps),
    },
    { method: 'GET', pattern: /^\/logs$/, handler: (_req, res) => handleLogsSnapshot(res, deps) },
    {
      // What is wrong now and stays wrong until someone does something about it.
      method: 'GET',
      pattern: /^\/conditions$/,
      handler: (_req, res) => handleConditions(res, deps),
    },
    {
      // What went wrong lately: every warning and error, kept whatever the log level is.
      method: 'GET',
      pattern: /^\/problems$/,
      handler: (req, res) => handleProblems(req, res, deps),
    },
    {
      method: 'GET',
      pattern: /^\/logs\/stream$/,
      handler: (req, res) => handleLogsStream(req, res),
    },
    { method: 'GET', pattern: /^\/groups$/, handler: (_req, res) => handleGroups(res, deps) },
    {
      method: 'POST',
      pattern: /^\/logs\/level$/,
      handler: async (req, res) => handleLogLevelUpdate(req, res, deps),
    },
  ];
}

/**
 * Server status. Reachable without a session, because the Admin UI has to know whether
 * to show a login form or a create-admin welcome before it can authenticate — asking
 * an authenticated route would only ever return 401, which cannot distinguish "log in"
 * from "fresh install".
 *
 * That bootstrap needs four flags. Everything else — the serial, the Miniserver's IP
 * and serial, the installed package inventory — is only interesting once you are in,
 * and was readable by anyone on the network for as long as the whole payload was
 * public. So an unauthenticated caller gets the four flags and nothing more.
 */
function handleInfo(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
  containerized: boolean,
): void {
  try {
    const cfg = deps.configPort.getConfig();

    // What the Admin UI reads before login, and all it reads.
    const bootstrap = {
      paired: !!cfg.system.audioserver.paired,
      setupComplete: cfg.system.audioserver.setupComplete === true,
      // Drives the admin UI: a create-admin welcome when false, login when true.
      hasAdminUser: hasAdminUser(deps.configPort),
      // Whether the admin UI shows its login, also true on a server connected to a Miniserver
      // that has no admin account here yet: its Loxone users log in (#443).
      loginRequired: isAdminLoginRequired(deps.configPort),
    };

    if (!deps.isAuthenticated(req)) {
      // A caller that still brings a session which has run out is a UI that thinks it is signed
      // in. The bootstrap answer looked fine to it, so it sat there with no version, no uptime
      // and nothing installed, until reloaded. Its 401 sends it to the login.
      if (bootstrap.loginRequired && extractSessionId(req)) {
        deps.sendJson(res, 401, { error: 'auth-required' });
        return;
      }
      deps.sendJson(res, 200, bootstrap);
      return;
    }

    const pkgVersion = readPackageVersion();
    const buildVersion = readBuildVersion(pkgVersion);
    const packages = readAddonPackageVersions();
    // Judged against the package version, not the build version: a nightly's `+dev-2026…`
    // stamp distinguishes two builds of the same core and must not change whether a
    // bundle fits it.
    const publicDir = deps.runtimeConfig.http.publicDir;
    // On dev every bundle fits, because dev installs every bundle. Reporting otherwise would
    // put a permanent "built for a newer server" note on a branch that is meant to run ahead.
    const dev = isDevBuild();
    const fitsAnything = (bundle: ReturnType<typeof describeBundle>) =>
      dev ? { ...bundle, satisfied: true } : bundle;
    const player = fitsAnything(describeBundle(publicDir, 'player', pkgVersion, dev));
    const adminUi = fitsAnything(describeBundle(publicDir, 'admin', pkgVersion, dev));
    // The oldest, because that is what "the speakers run X" has to mean when they disagree.
    const runningClients = (deps.sonnClientVersions?.() ?? []).filter(Boolean).sort(compareVersions);
    const sonnClient = { installed: runningClients[0] ?? null };

    const payload = {
      ...bootstrap,
      version: buildVersion,
      // Which artifact this is (dev/testing/beta/stable), so the UI can warn on a
      // build never meant for a real system instead of guessing from the version
      // string. Distinct from the update channel above, which is about which
      // releases this install is offered.
      buildChannel: readBuildChannel(),
      // Only set when running from a working copy, and it is where the channel
      // above came from in that case. Null in a container, which carries no
      // repository.
      gitBranch: containerized ? null : readGitBranch(),
      uptime: Math.floor(process.uptime()),
      name: cfg.system.audioserver.name ?? defaultServerName(cfg.system.audioserver.macId),
      serial: cfg.system.audioserver.macId ?? '',
      firmwareVersion: deps.runtimeConfig.loxone.firmwareVersion,
      apiVersion: deps.runtimeConfig.loxone.apiVersion,
      miniserverIp: cfg.system.miniserver.ip ?? '',
      miniserverSerial: cfg.system.miniserver.serial ?? '',
      zones: cfg.zones?.length ?? 0,
      activeAdapters: cfg.system.audioserver.extensions?.length ?? 0,
      loxoneEnabled: cfg.system.audioserver.loxoneEnabled === true,
      packages,
      player,
      // Added alongside `player`, never replacing it: an Admin UI older than this server
      // reads `player.installed` and must keep working, which is the whole point of the
      // compatibility work this field belongs to.
      adminUi,
      /**
       * The other direction: bundle versions this core wants to be talking to.
       *
       * It cannot be enforced — a console too old to serve is already the one rendering
       * the page — so it is reported for the UI to say out loud and point at its own
       * update button.
       */
      requires: readCoreBundleRequirements(installDir('package.json')),
      sonnClient,
      containerized,
      // Whether a server-core update will auto-restart, so the UI can either
      // promise a reboot or tell the user to restart the service manually.
      restartSupervised: restartWillFollow(containerized),
      // What the in-app update works from: the version the installation was built as, and a
      // version that was chosen but did not start, so the UI can say why it is not running.
      coreBase: readBaseVersion(),
      coreUpdateFailed: readFailedCoreVersion(),
      // What the host fixes from outside, so a setting that will not change says why.
      hostSettings: readHostSettings(),
      // What it runs on, for the server's own page and for a bug report: the questions support
      // otherwise has to ask. Sizes in bytes; the load is the one-minute average, which Windows
      // does not keep and reports as zero.
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        release: os.release(),
        node: process.version,
        cpus: os.cpus().length,
        load: os.loadavg()[0] ?? 0,
        memoryUsed: process.memoryUsage().rss,
        memoryTotal: os.totalmem(),
      },
    };

    deps.sendJson(res, 200, payload);
  } catch (err) {
    deps.log.error('failed to produce admin info', { err });
    deps.sendJson(res, 500, { error: 'info-unavailable' });
  }
}

/**
 * Lists every audioserver the Miniserver knows about (see buildAudioServersList). Used by the admin
 * UI to offer a "switch audioserver" control — the browser then re-points at the chosen server's
 * /admin/.
 */
function handleAudioServers(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const { self, servers } = buildAudioServersList(deps.configPort, deps.sonnCorePeers);
    deps.sendJson(res, 200, { self, servers });
  } catch (err) {
    deps.log.warn('audioservers list failed', { err });
    deps.sendJson(res, 500, { error: 'audioservers-unavailable' });
  }
}

async function handleReinitialize(res: ServerResponse, deps: MiscHandlerDeps): Promise<void> {
  if (!deps.onReinitialize) {
    deps.sendJson(res, 501, { error: 'reinitialize-not-supported' });
    return;
  }
  try {
    const ok = await deps.onReinitialize();
    if (!ok) {
      deps.sendJson(res, 500, { error: 'reinitialize-failed' });
      return;
    }
    deps.loxoneNotifier?.notifyRestart();
    deps.sendJson(res, 200, { ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error('reinitialize failed', { message });
    deps.sendJson(res, 500, { error: 'reinitialize-error', message });
  }
}

// Full stop+start of the running services, re-reading config so the deployment-mode
// gate is re-evaluated. This is how a mode choice takes effect: picking 'loxone'
// brings the protocol stack up (so a Miniserver can pair), 'standalone' tears it down.
// The restart tears down this very HTTP server, so we answer first and kick the
// restart off on the next tick — the client polls status to learn when it's back.
async function handleSoftRestart(res: ServerResponse, deps: MiscHandlerDeps): Promise<void> {
  if (!deps.onSoftRestart) {
    deps.sendJson(res, 501, { error: 'restart-not-supported' });
    return;
  }
  const onSoftRestart = deps.onSoftRestart;
  deps.sendJson(res, 202, { ok: true, restarting: true });
  setTimeout(() => {
    void onSoftRestart().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.error('soft restart failed', { message });
    });
  }, 100);
}

// Connect/disconnect the Loxone integration by starting/stopping just its protocol
// subsystem (command engine + Miniserver/native-app servers + discovery). The rest
// of the server keeps running, so unlike a mode switch there is no restart here.
async function handleLoxoneToggle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
): Promise<void> {
  if (!deps.onLoxoneToggle) {
    deps.sendJson(res, 501, { error: 'loxone-toggle-not-supported' });
    return;
  }
  const body = (await deps.readJsonBody(req, res)) as { enabled?: boolean } | null;
  if (res.writableEnded) return;
  if (!body || typeof body.enabled !== 'boolean') {
    deps.sendJson(res, 400, { error: 'invalid-loxone-payload' });
    return;
  }
  try {
    await deps.onLoxoneToggle(body.enabled);
    deps.sendJson(res, 200, { ok: true, loxoneEnabled: body.enabled });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error('loxone toggle failed', { message });
    deps.sendJson(res, 500, { error: 'loxone-toggle-error', message });
  }
}

function handleLogsSnapshot(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const snapshot = logBuffer.snapshot();
    const cfg = deps.configPort.getConfig();
    const consoleLevel = cfg.system?.logging?.consoleLevel ?? 'none';
    deps.sendJson(res, 200, { ...snapshot, consoleLevel });
  } catch (err) {
    deps.log.warn('logs snapshot failed', { err });
    deps.sendJson(res, 500, { error: 'logs-fetch-failed' });
  }
}

/** How far back a problem is still told when the caller names no moment of its own. */
const PROBLEMS_WINDOW_MS = 24 * 60 * 60 * 1000;

function handleProblems(req: IncomingMessage, res: ServerResponse, deps: MiscHandlerDeps): void {
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const zone = Number(query.get('zone'));
  const sinceMs = Number(query.get('sinceMs'));
  const since = Date.now() - (Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : PROBLEMS_WINDOW_MS);
  const problems = problemLog.list({
    since,
    ...(query.has('zone') && Number.isInteger(zone) ? { zoneId: zone } : {}),
  });
  deps.sendJson(res, 200, { now: Date.now(), problems });
}

/**
 * What stands in the way right now: what was raised by whoever found it, and what only shows
 * when asked, which is put in the same form here so a reader has one list.
 */
export function collectConditions(deps: Pick<MiscHandlerDeps, 'configPort' | 'accountsRefused'>, now = Date.now()): StandingCondition[] {
  const asked: StandingCondition[] = [];
  for (const account of deps.accountsRefused?.() ?? []) {
    asked.push({ kind: 'account', id: account.id, subject: account.name, detail: account.provider, since: now });
  }
  // The drive is opened with a local account, so with none it refuses everybody.
  if (deps.configPort.getConfig().content?.webdav?.enabled === true && !hasUsers(deps.configPort)) {
    asked.push({ kind: 'webdav', id: 'webdav', subject: '', detail: 'no account to open it with', since: now });
  }
  return [...standingConditions.list(), ...asked];
}

function handleConditions(res: ServerResponse, deps: MiscHandlerDeps): void {
  deps.sendJson(res, 200, {
    now: Date.now(),
    conditions: collectConditions(deps),
    miniserverConfig: lastMiniserverConfig(),
  });
}

function handleLogsStream(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();
  res.write('\n');

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keep-alive\n\n');
    }
  }, 25000);

  const unsubscribe = logBuffer.subscribe((entry) => {
    if (res.writableEnded) {
      return;
    }
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  });
  // While this reader is here every line is kept, down to the noisiest; the saved level stays.
  const unwatch = logManager.watch();

  const cleanup = () => {
    unwatch();
    unsubscribe();
    clearInterval(heartbeat);
    if (!res.writableEnded) {
      res.end();
    }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
}

async function handleLogLevelUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as { level?: string } | null;
  if (res.writableEnded) {
    return;
  }
  const level = parseLogLevel(body?.level);
  if (!level) {
    deps.sendJson(res, 400, { error: 'invalid-log-level' });
    return;
  }
  try {
    await deps.configPort.updateConfig((cfg) => {
      if (!cfg.system) {
        cfg.system = defaultConfig().system;
      }
      if (!cfg.system.logging) {
        cfg.system.logging = { consoleLevel: level, fileLevel: 'none' };
      } else {
        cfg.system.logging.consoleLevel = level;
      }
    });
    logManager.configure({ level: effectiveLogLevel(level) });
    deps.sendJson(res, 204, {});
  } catch (err) {
    deps.log.warn('log level update failed', { err });
    deps.sendJson(res, 500, { error: 'log-level-update-failed' });
  }
}

function parseLogLevel(value: unknown): LogLevel | null {
  const normalized = typeof value === 'string' ? value.toLowerCase() : '';
  switch (normalized) {
    case 'spam':
    case 'debug':
    case 'info':
    case 'warn':
    case 'error':
    case 'none':
      return normalized as LogLevel;
    default:
      return null;
  }
}

function handleGroups(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const cfg = deps.configPort.getConfig();
    const zoneNameMap = new Map<number, string>();
    (cfg.zones ?? []).forEach((zone) => {
      zoneNameMap.set(zone.id, zone.name);
    });
    const groups = deps.groupManager.getAllGroups().map((group) => ({
      leader: group.leader,
      leaderName: zoneNameMap.get(group.leader) ?? `Zone ${group.leader}`,
      members: group.members,
      memberNames: group.members.map((id) => zoneNameMap.get(id) ?? `Zone ${id}`),
      backend: group.backend,
      externalId: group.externalId ?? null,
      source: group.source,
      updatedAt: group.updatedAt,
    }));
    deps.sendJson(res, 200, { groups });
  } catch (err) {
    deps.log.warn('group fetch failed', { err });
    deps.sendJson(res, 500, { error: 'groups-fetch-failed' });
  }
}

// ---- Info helpers ----


function readAddonPackageVersions(): Record<string, { installed: string | null; declared: string | null }> {
  const declared = readDeclaredAddonPackages();
  const result: Record<string, { installed: string | null; declared: string | null }> = {};
  for (const [name, declaredRange] of Object.entries(declared)) {
    result[name] = {
      declared: declaredRange ?? null,
      installed: readInstalledPackageVersion(name),
    };
  }
  return result;
}

function readDeclaredAddonPackages(): Record<string, string> {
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

function readInstalledPackageVersion(name: string): string | null {
  try {
    const parts = name.split('/').filter(Boolean);
    const json = readFileSync(findInstalledPackageManifest(parts), 'utf8');
    const parsed = JSON.parse(json) as { version?: string };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * A dependency sits in this installation's own `node_modules` in a checkout and in the image,
 * and one or more levels up once the server is itself installed as a package, where npm hoists
 * it beside the server. So the search goes the way Node's own resolution does.
 */
function findInstalledPackageManifest(parts: string[]): string {
  let dir = installDir();
  for (;;) {
    const candidate = join(dir, 'node_modules', ...parts, 'package.json');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return candidate;
    }
    dir = parent;
  }
}

function detectContainerized(): boolean {
  const forced = (process.env.LOX_DEPLOYMENT ?? '').trim().toLowerCase();
  if (forced === 'docker' || forced === 'container') return true;
  if (forced === 'git' || forced === 'host' || forced === 'standalone') return false;

  if (existsSync('/.dockerenv')) return true;

  try {
    const cgroup = readFileSync('/proc/1/cgroup', 'utf8');
    return /(docker|containerd|kubepods|podman|lxc)/i.test(cgroup);
  } catch {
    return false;
  }
}

// ---- Update helpers ----

/** Static descriptor for a downloadable web bundle that the AudioServer serves
 *  from its public dir and can update in-place (atomic swap + rollback). */
type WebBundleSpec = {
  /** Human label used in log lines, e.g. "admin ui" / "player". */
  label: string;
  repo: string;
  assetName: string;
  /** Sub-directory under publicDir that holds the served bundle. */
  publicSubdir: WebBundleName;
  /** Prefix for the temp staging/backup dirs + archive file. */
  workPrefix: string;
  /** Optional env overrides for the release tag and full dist URL. */
  releaseEnv?: string;
  distUrlEnv?: string;
};

const ADMINUI_BUNDLE: WebBundleSpec = {
  label: 'admin ui',
  repo: 'sonn-audio/adminui',
  assetName: 'admin-dist.tgz',
  publicSubdir: 'admin',
  workPrefix: 'admin',
  releaseEnv: 'ADMINUI_RELEASE',
  distUrlEnv: 'ADMINUI_DIST_URL',
};

const PLAYER_BUNDLE: WebBundleSpec = {
  label: 'player',
  repo: 'sonn-audio/player',
  assetName: 'player-dist.tgz',
  publicSubdir: 'player',
  workPrefix: 'player',
  releaseEnv: 'PLAYER_RELEASE',
  distUrlEnv: 'PLAYER_DIST_URL',
};

/**
 * Which release of a web bundle this install should get.
 *
 * A pin wins outright — an explicit tag or a `*_DIST_URL` is honoured verbatim, because
 * somebody naming a version is not asking for our opinion. The preflight still runs, so a
 * pin that cannot work is refused rather than installed.
 *
 * Everything else is `resolveBundleRelease`, shared with the build so an image cannot bake
 * in a console the running server would have refused.
 */
async function resolveWebBundleRelease(
  spec: WebBundleSpec,
  releaseOverride: string | undefined,
  log: ComponentLogger,
): Promise<ResolvedBundleRelease & { channel: ReleaseChannel | 'pinned' }> {
  const urlOverride = (spec.distUrlEnv ? process.env[spec.distUrlEnv]?.trim() : '') || '';
  const explicit = (
    releaseOverride ??
    (spec.releaseEnv ? process.env[spec.releaseEnv] : undefined) ??
    ''
  ).trim();

  if (explicit && explicit !== 'latest') {
    return {
      release: explicit,
      distUrl: urlOverride || bundleAssetUrl(spec.repo, spec.assetName, explicit),
      channel: 'pinned',
      picked: 'newest',
    };
  }
  if (urlOverride) {
    return { release: explicit || 'latest', distUrl: urlOverride, channel: 'pinned', picked: 'newest' };
  }

  const channel = detectReleaseChannel();
  const resolved = await resolveBundleRelease({
    repo: spec.repo,
    assetName: spec.assetName,
    coreVersion: readPackageVersion(),
    channel,
    newestWins: isDevBuild(),
    fetchJson: fetchUpstreamJson,
    log: (message, detail) => log.debug(`${spec.label} ${message}`, detail ?? {}),
  });
  return { ...resolved, channel };
}

async function performAdminUiUpdate(
  releaseOverride: string | undefined,
  deps: MiscHandlerDeps,
): Promise<AdminUiUpdateResult> {
  return performWebBundleUpdate(ADMINUI_BUNDLE, releaseOverride, deps);
}

async function performWebBundleUpdate(
  spec: WebBundleSpec,
  releaseOverride: string | undefined,
  deps: MiscHandlerDeps,
): Promise<AdminUiUpdateResult> {
  // Under the data directory, not into `public/`: the installation is not written to, and the
  // server serves whichever of the two copies is the newer (see `servedBundleDir`).
  const targetDir = updatedBundleDir(spec.publicSubdir);
  const workDir = dirname(targetDir);
  const stagingDir = join(workDir, `${spec.workPrefix}-staging-${Date.now()}`);
  const backupDir = join(workDir, `${spec.workPrefix}-backup-${Date.now()}`);
  const archivePath = join(os.tmpdir(), `${spec.workPrefix}-dist-${Date.now()}.tgz`);
  const runningCore = readPackageVersion();

  // Resolved inside the try so a failed listing yields a clean error result rather than a
  // rejected promise, mirroring how performServerUpdate handles its channel lookup.
  let release = (releaseOverride ?? '').trim() || 'latest';
  let distUrl = '';
  let backupCreated = false;

  try {
    const resolved = await resolveWebBundleRelease(spec, releaseOverride, deps.log);
    release = resolved.release;
    distUrl = resolved.distUrl;
    deps.log.info(`${spec.label} update started`, {
      release,
      distUrl,
      channel: resolved.channel,
      picked: resolved.picked,
      targetDir,
    });

    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.mkdir(stagingDir, { recursive: true });

    await downloadBundle(distUrl, archivePath);
    await extractBundle(archivePath, stagingDir);
    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }

    /*
     * The gate. Read what the bundle asks for and refuse it here, while the only thing on
     * disk is a staging directory nobody serves.
     *
     * This is the one chokepoint every runtime install passes through — both bundles share
     * this function, and a pin, an env override and a resolver pick all arrive here — so it
     * is the only place the check has to exist to be total. Refusing before the swap is
     * also what makes it free: nothing is rolled back because nothing moved.
     */
    const staged = readBundleManifest(stagingDir);
    // Waived on dev, where the version number is the only thing behind: the branch already
    // carries the endpoints of the next release while still calling itself the last one, so
    // the minimum would refuse a bundle this server can serve perfectly well.
    const rejection = isDevBuild() ? null : rejectIfCoreTooOld(runningCore, staged);
    if (rejection) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      deps.log.warn(`${spec.label} update refused, needs a newer core`, { release, ...rejection });
      const sentence = `${spec.label} ${staged.version ?? release} needs server core ${rejection.requiredCore} or newer — this server runs ${rejection.runningCore}. Update the server first.`;
      return {
        ok: false,
        reason: 'core-too-old',
        error: sentence,
        // `message` as well, because that is the field the Admin UI's fetch wrapper shows to
        // a person; without it the card renders the raw JSON body of this very response.
        message: sentence,
        ...rejection,
        release,
        distUrl,
        targetDir,
      };
    }

    if (await pathExists(targetDir)) {
      await fs.rm(backupDir, { recursive: true, force: true });
      await moveDir(targetDir, backupDir);
      backupCreated = true;
    }
    await moveDir(stagingDir, targetDir);
    if (backupCreated) {
      try {
        await fs.rm(backupDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        const cleanupMessage = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        deps.log.warn(`${spec.label} cleanup failed`, { cleanupMessage });
      }
    }

    noteBundleFetched(spec.publicSubdir, runningCore);

    // Read back from what is now being served, rather than echoing the tag: the two differ
    // whenever the resolver fell back to `latest`, and the UI shows this as the version.
    const installed = readBundleManifest(targetDir).version;
    deps.log.info(`${spec.label} update finished`, { release, distUrl, installed });
    return {
      ok: true,
      updatedAt: new Date().toISOString(),
      installed,
      release,
      distUrl,
      targetDir,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.warn(`${spec.label} update failed`, { release, distUrl, message });

    try {
      if (await pathExists(stagingDir)) {
        await fs.rm(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup.
    }

    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }

    if (backupCreated) {
      try {
        await fs.rm(targetDir, { recursive: true, force: true });
        await moveDir(backupDir, targetDir);
      } catch (rollbackErr) {
        const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        deps.log.warn(`${spec.label} rollback failed`, { rollbackMessage });
      }
    }

    return { ok: false, error: message, release, distUrl, targetDir };
  }
}


/** True when a host that starts the server without the launcher says it restarts the process
 *  on exit (systemd `Restart=`, pm2, Mimic). Set explicitly so a server nobody would start again
 *  is never ended. */
function isRestartSupervised(): boolean {
  const v = (process.env.LOX_RESTART_SUPERVISED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Whether ending the process brings it back: the launcher does that for `npm start` and the
 *  image, a container's restart policy and a declared host do it otherwise. */
function restartWillFollow(containerized: boolean): boolean {
  return startedByLauncher() || containerized || isRestartSupervised();
}

/** Exit shortly after the response has flushed so the process is started again on the version
 *  just installed. The launcher is asked with its own code; any other supervisor sees the plain
 *  exit it always saw, which Mimic, for one, reads as "start again at once". */
function scheduleRestart(): void {
  const code = startedByLauncher() ? RESTART_EXIT_CODE : 0;
  setTimeout(() => process.exit(code), 500).unref();
}

/** Determines the release channel from the running version: a SemVer prerelease
 *  suffix (e.g. `4.0.0-beta.15`) means the beta channel. Override with
 *  SERVER_RELEASE_CHANNEL. Mirrors the Docker `:latest` vs `:beta` tag split. */
function detectReleaseChannel(): ReleaseChannel {
  const forced = (process.env.SERVER_RELEASE_CHANNEL ?? '').trim().toLowerCase();
  if (forced === 'beta' || forced === 'prerelease') return 'beta';
  if (forced === 'stable' || forced === 'latest') return 'stable';
  return readPackageVersion().includes('-') ? 'beta' : 'stable';
}

function coreUpdateDeps(deps: MiscHandlerDeps): CoreUpdateDeps {
  return { fetchJson: fetchUpstreamJson, run: spawnForCompletion, log: deps.log };
}

async function performComponentPackageUpdate(
  name: string,
  requestedVersion: string | null,
  restartFollows: boolean,
  deps: MiscHandlerDeps,
): Promise<ComponentPackageUpdateResult> {
  const packageSpec = requestedVersion ? `${name}@${requestedVersion}` : `${name}@latest`;
  const previous = readInstalledPackageVersion(name);
  deps.log.info('component update started', { packageSpec, previous });

  try {
    const { code, stderr } = await spawnForCompletion(
      'npm',
      ['install', packageSpec, '--no-audit', '--no-fund'],
      installDir(),
    );
    if (code !== 0) {
      const message = stderr.trim() || `npm exited with code ${code}`;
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
    }

    const installed = readInstalledPackageVersion(name);
    const declared = readDeclaredAddonPackages()[name] ?? null;
    const restartRequired = installed !== previous;
    const willRestart = restartRequired && restartFollows;
    deps.log.info('component update finished', { packageSpec, previous, installed, declared, willRestart });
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
    const message = err instanceof Error ? err.message : String(err);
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
  }
}

async function downloadBundle(url: string, dest: string, redirects = 0): Promise<void> {
  if (redirects > 5) {
    throw new Error(`Too many redirects while downloading ${url}`);
  }

  await new Promise<void>((resolveOuter, rejectOuter) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': 'sonn-core-bundle-fetch' } },
      (response) => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          resolveOuter(downloadBundle(response.headers.location, dest, redirects + 1));
          return;
        }

        if (status !== 200) {
          response.resume();
          rejectOuter(new Error(`Failed to download bundle (${status}) from ${url}`));
          return;
        }

        pipeline(response, createWriteStream(dest)).then(resolveOuter).catch(rejectOuter);
      },
    );

    request.on('error', rejectOuter);
  });
}

async function moveDir(sourceDir: string, targetDir: string): Promise<void> {
  try {
    await fs.rename(sourceDir, targetDir);
    return;
  } catch (err) {
    if (!isCrossDeviceRenameError(err)) {
      throw err;
    }
  }

  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.cp(sourceDir, targetDir, { recursive: true });
  await fs.rm(sourceDir, { recursive: true, force: true });
}

async function extractBundle(archive: string, dest: string): Promise<void> {
  await new Promise<void>((resolveOuter, rejectOuter) => {
    const proc = spawn('tar', ['-xzf', archive, '-C', dest], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    proc.on('close', (code) => {
      if (code === 0) {
        resolveOuter();
      } else {
        const suffix = stderr.trim() ? `: ${stderr.trim()}` : '';
        rejectOuter(new Error(`tar exited with code ${code}${suffix}`));
      }
    });
    proc.on('error', rejectOuter);
  });
}

async function spawnForCompletion(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveOuter, rejectOuter) => {
    const proc = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
    }
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    proc.on('close', (code) => {
      resolveOuter({ code: code ?? 1, stdout, stderr });
    });
    proc.on('error', rejectOuter);
  });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isCrossDeviceRenameError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'EXDEV'
  );
}
