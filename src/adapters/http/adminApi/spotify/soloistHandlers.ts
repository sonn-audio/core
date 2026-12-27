import type { SoloistAdminPort } from '@/ports/SoloistAdminPort';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { SpotifyInputService } from '@/adapters/inputs/spotify/spotifyInputService';
import { compareVersions } from '@/adapters/inputs/spotify/soloist/soloistBuilds';

const log = createLogger('Content', 'Soloist');

/** Generous enough for any published build (the arm64 one is ~33 MB) without inviting a disk fill. */
const MAX_BINARY_BYTES = 200 * 1024 * 1024;

const DAY_MS = 24 * 3600_000;

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
/** `e_machine` values for the architectures Spotify publishes, so a mismatch is caught on upload. */
const ELF_MACHINE = { 0x28: 'armv7l', 0xb7: 'arm64', 0x3e: 'x86_64' } as const;

function hostArch(): string {
  switch (process.arch) {
    case 'arm64':
      return 'arm64';
    case 'arm':
      return 'armv7l';
    case 'x64':
      return 'x86_64';
    default:
      return process.arch;
  }
}

/**
 * Read the architecture out of an ELF header.
 *
 * Uploading the x86_64 build to a Pi is the likeliest mistake anyone will make here, and left
 * unchecked it surfaces much later as `Exec format error` at the moment music was supposed to
 * start — from which nobody can work out what they did wrong.
 */
function readElfArch(buffer: Buffer): { ok: boolean; arch?: string } {
  if (buffer.length < 20 || !buffer.subarray(0, 4).equals(ELF_MAGIC)) {
    return { ok: false };
  }
  const machine = buffer.readUInt16LE(18);
  return { ok: true, arch: (ELF_MACHINE as Record<number, string>)[machine] };
}

export type SoloistHandlerDeps = {
  configPort: ConfigPort;
  /**
   * Soloist's management operations; see SoloistAdminPort.
   *
   * Injected rather than imported: these probe a binary on disk, unpack an archive and open a
   * pairing window that waits on a real Spotify app, so a route that reaches for them directly
   * cannot be exercised at all.
   */
  soloistAdmin: SoloistAdminPort;
  spotifyInputService: SpotifyInputService;
  readBinaryBody: (req: IncomingMessage, res: ServerResponse, maxBytes: number) => Promise<Buffer | null>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * The versions on this machine, newest first, as the screen lists them: which is in use, which
 * is newer than that and waiting to be picked, and how long each has left.
 */
async function buildList(deps: SoloistHandlerDeps) {
  const history = await deps.spotifyInputService.soloistBuildHistory();
  const now = Date.now();
  const active = history.activeVersion;
  const builds = [...history.builds]
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((build) => {
      const expired = typeof build.expiresAt === 'number' && build.expiresAt <= now;
      return {
        version: build.version,
        expiresAt: build.expiresAt ?? null,
        expiresInDays:
          typeof build.expiresAt === 'number' ? Math.floor((build.expiresAt - now) / DAY_MS) : null,
        installedAt: build.installedAt,
        playedAt: build.playedAt ?? null,
        active: build.version === active,
        newer: !expired && active !== null && compareVersions(build.version, active) > 0,
      };
    });
  return {
    autoUpdate: history.autoUpdate,
    builds,
    newerAvailable: history.autoUpdate ? null : (builds.find((build) => build.newer)?.version ?? null),
  };
}

/** What the setup screen needs to tell the user which step is still missing. */
export async function handleSoloistStatus(
  res: ServerResponse,
  deps: SoloistHandlerDeps,
): Promise<void> {
  const cfg = deps.configPort.getConfig();
  const settings = cfg.content?.spotify?.soloist ?? {};
  const binary = await deps.soloistAdmin.binaryStatus();
  // Accounts, not rooms. A room signs itself in — it advertises and whoever picks it in their own
  // Spotify app is the one who takes it — but playback this server drives has nobody to ask at the
  // moment a track starts, so each account is signed in once, here.
  const accounts = (await deps.spotifyInputService.soloistAccounts()).map((account) => ({
    ...account,
    pairing: deps.soloistAdmin.pairingSnapshot(account.id) ?? { state: 'idle' as const },
  }));
  const versions = await buildList(deps);
  deps.sendJson(res, 200, {
    ok: true,
    // The key is the switch: with one there is Spotify, without one there is not.
    hasApiKey: Boolean(settings.apiKey?.trim()),
    lossless: settings.lossless !== false,
    // Spotify's loudness normalisation. On everywhere by default, and the one gain between a
    // lossless stream and a bit-exact one — see `SoloistConfig.normalize`.
    normalize: settings.normalize !== false,
    // Whether starting a room takes the account from a phone or speaker it is playing on; see
    // `SoloistConfig.takeOver`.
    takeOver: settings.takeOver !== false,
    expiry: settings.expiry ?? null,
    // Where the program comes from now: this server fetches it, so the screen can say when it last
    // looked rather than asking anyone to keep track of a 90-day clock.
    build: settings.build ?? null,
    autoUpdates: deps.soloistAdmin.autoUpdateUrl() !== null,
    // Whether a new version is put to use as it arrives, and the versions to go back to.
    autoUpdate: versions.autoUpdate,
    builds: versions.builds,
    newerAvailable: versions.newerAvailable,
    hostArch: hostArch(),
    binary,
    accounts,
  });
}

/** Store the personal API key. Never defaulted and never shipped — Spotify ties it to one person. */
export async function handleSoloistSettings(
  res: ServerResponse,
  deps: SoloistHandlerDeps,
  body: {
    apiKey?: string;
    lossless?: boolean;
    normalize?: boolean;
    takeOver?: boolean;
    autoUpdate?: boolean;
  } | null,
): Promise<void> {
  if (typeof body?.autoUpdate === 'boolean') {
    // Not a plain config write: switched back on, a newer version that was waiting is put to use.
    await deps.spotifyInputService.setSoloistAutoUpdate(body.autoUpdate);
  }
  // What a running process was started with: the quality prefs and the key.
  const startedWith = (soloist: { lossless?: boolean; normalize?: boolean; apiKey?: string }): string =>
    `${soloist.lossless !== false}/${soloist.normalize !== false}/${soloist.apiKey ?? ''}`;
  const before = startedWith(deps.configPort.getConfig()?.content?.spotify?.soloist ?? {});
  await deps.configPort.updateConfig((cfg) => {
    const spotify = cfg.content?.spotify;
    if (!spotify) {
      return;
    }
    const next = { ...(spotify.soloist ?? {}) };
    if (typeof body?.lossless === 'boolean') {
      next.lossless = body.lossless;
    }
    if (typeof body?.normalize === 'boolean') {
      next.normalize = body.normalize;
    }
    if (typeof body?.takeOver === 'boolean') {
      next.takeOver = body.takeOver;
    }
    if (typeof body?.apiKey === 'string') {
      const trimmed = body.apiKey.trim();
      if (trimmed) {
        next.apiKey = trimmed;
      } else {
        delete next.apiKey;
      }
    }
    spotify.soloist = next;
  });
  // Config alone changes nothing: the zones are given their players by syncZones, which otherwise
  // only runs on a restart. Without this, switching player in the screen did nothing until
  // something else happened to reload the zones — and every room quietly left the Spotify app.
  const cfg = deps.configPort.getConfig();
  const after = cfg?.content?.spotify?.soloist ?? {};
  // Quality and key are read when a process starts, so a room already advertising itself is
  // still on the old ones until it is given up. Only when it actually changed: dropping every
  // room's daemon on an unrelated save would take them out of the Spotify app for a moment each
  // time somebody pressed Save.
  if (startedWith(after) !== before) {
    deps.spotifyInputService.dropForSettingsChange();
  }
  deps.spotifyInputService.syncZones(cfg.zones ?? [], cfg.inputs?.spotify ?? null);
  await handleSoloistStatus(res, deps);
}

/**
 * Accept the user's own Soloist build.
 *
 * Uploading rather than downloading is what keeps this legitimate: Spotify forbids redistributing
 * the binary, so it can never ship in the image or be fetched on the user's behalf. They download
 * it themselves and hand it over, the same shape the Widevine artefacts already use.
 */
export async function handleSoloistBinaryUpload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: SoloistHandlerDeps,
): Promise<void> {
  const body = await deps.readBinaryBody(req, res, MAX_BINARY_BYTES);
  if (res.writableEnded) {
    return;
  }
  if (!body || body.length === 0) {
    deps.sendJson(res, 400, { error: 'empty-body' });
    return;
  }

  // Spotify hands out a .tar.gz, so take that too rather than making unpacking the user's
  // problem — on Windows especially, it is a step with nothing to do with playing music.
  let program = body;
  if (deps.soloistAdmin.looksGzipped(body)) {
    const extracted = (() => {
      try {
        return deps.soloistAdmin.extractFromArchive(body);
      } catch {
        return null;
      }
    })();
    if (!extracted) {
      deps.sendJson(res, 400, {
        error: 'no-soloist-in-archive',
        hint: 'That archive holds no file called soloist.',
      });
      return;
    }
    program = extracted;
  }

  const elf = readElfArch(program);
  if (!elf.ok) {
    deps.sendJson(res, 400, {
      error: 'not-an-executable',
      hint: 'Upload the soloist program, or the .tar.gz it came in.',
    });
    return;
  }
  if (elf.arch && elf.arch !== hostArch()) {
    deps.sendJson(res, 400, {
      error: 'wrong-architecture',
      uploaded: elf.arch,
      expected: hostArch(),
    });
    return;
  }

  // Through the version history rather than straight over the program: the version it replaces is
  // kept to go back to, and the same version uploaded again only renews it.
  try {
    const placed = await deps.spotifyInputService.installSoloistBuild(program);
    log.info('soloist binary stored', { version: placed.version, outcome: placed.outcome, arch: elf.arch });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('storing the soloist binary failed', { message });
    deps.sendJson(res, 500, { error: 'store-failed', message });
    return;
  }
  await handleSoloistStatus(res, deps);
}

/** Put a kept version to use. Picking one holds it there, so automatic updates go off. */
export async function handleSoloistBuildActivate(
  res: ServerResponse,
  deps: SoloistHandlerDeps,
  body: { version?: string } | null,
): Promise<void> {
  const version = (body?.version ?? '').trim();
  if (!version) {
    deps.sendJson(res, 400, { error: 'missing-version' });
    return;
  }
  const history = await deps.spotifyInputService.soloistBuildHistory();
  const build = history.builds.find((entry) => entry.version === version);
  if (!build) {
    deps.sendJson(res, 404, { error: 'version-not-kept' });
    return;
  }
  if (typeof build.expiresAt === 'number' && build.expiresAt <= Date.now()) {
    deps.sendJson(res, 400, { error: 'version-expired' });
    return;
  }
  try {
    await deps.spotifyInputService.activateSoloistBuild(version);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('switching soloist version failed', { version, message });
    deps.sendJson(res, 500, { error: 'activate-failed', message });
    return;
  }
  await handleSoloistStatus(res, deps);
}

/** Start signing an account's playback store in, and report on one already under way. */
export async function handleSoloistPairing(
  req: IncomingMessage,
  res: ServerResponse,
  deps: SoloistHandlerDeps,
): Promise<void> {
  const cfg = deps.configPort.getConfig();
  const settings = cfg.content?.spotify?.soloist ?? {};

  if (req.method === 'GET') {
    const { searchParams } = new URL(req.url ?? '', 'http://localhost');
    const accountId = (searchParams.get('accountId') || '').trim();
    if (!accountId) {
      deps.sendJson(res, 400, { error: 'missing-account' });
      return;
    }
    deps.sendJson(res, 200, { ok: true, ...(deps.soloistAdmin.pairingSnapshot(accountId) ?? { state: 'idle' }) });
    return;
  }

  const body = (await deps.readJsonBody(req, res)) as
    | { accountId?: string; deviceName?: string; timeoutMs?: number; cancel?: boolean }
    | null;
  if (res.writableEnded) {
    return;
  }
  const accountId = (body?.accountId || '').trim();
  if (!accountId) {
    deps.sendJson(res, 400, { error: 'missing-account' });
    return;
  }
  if (body?.cancel) {
    deps.soloistAdmin.cancelPairing(accountId);
    deps.sendJson(res, 200, { ok: true, state: 'idle' });
    return;
  }
  const apiKey = settings.apiKey?.trim();
  if (!apiKey) {
    deps.sendJson(res, 400, { error: 'no-api-key' });
    return;
  }
  const binary = await deps.soloistAdmin.binaryStatus();
  if (!binary.present || !binary.executable) {
    deps.sendJson(res, 400, { error: 'no-binary' });
    return;
  }
  const accounts = await deps.spotifyInputService.soloistAccounts();
  const account = accounts.find((entry) => entry.id === accountId);
  if (!account) {
    deps.sendJson(res, 404, { error: 'account-not-found' });
    return;
  }
  // Named after the account rather than the server, because this is what the listener is about to
  // pick out of a device list that may already hold every room in the house.
  const deviceName = (body?.deviceName || '').trim() || `Sonn — ${account.label}`;
  // Which Spotify account this one is supposed to be, so signing in from the wrong app is caught
  // rather than quietly leaving a store that browses as one person and plays as another.
  const expectedSpotifyId = (cfg.content?.spotify?.accounts ?? [])
    .find((entry) => entry.id === accountId)?.spotifyId?.trim();
  const state = await deps.soloistAdmin.startPairing({
    accountId,
    apiKey,
    deviceName,
    ...(expectedSpotifyId ? { expectedSpotifyId } : {}),
    ...(typeof body?.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
  });
  log.info('soloist pairing offered', { accountId, deviceName });
  deps.sendJson(res, 202, { ok: true, ...state });
}
