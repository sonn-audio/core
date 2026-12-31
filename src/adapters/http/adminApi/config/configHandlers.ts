import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { LoxoneWsNotifier } from '@/adapters/loxone/ws/notifier';
import type { BeolinkLineInService } from '@/adapters/inputs/linein/beolinkLineInService';
import type { SendspinLineInService } from '@/adapters/inputs/linein/sendspinLineInService';
import type { DlnaLineInService } from '@/adapters/inputs/linein/dlnaLineInService';
import type { HomeAssistantService } from '@/adapters/homeassistant/homeAssistantService';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type {
  AudioServerConfig,
  ZoneConfig,
  ZoneEqualizerConfig,
  ZonePlaybackConfig,
  ZoneStateConfig,
  ZoneTransportConfig,
  ZoneVolumesConfig,
} from '@/domain/config/types';
import { dropUnreadableAccounts, hasAdminUser } from '@/application/auth/localUsers';
import { MAX_ROOMS, nextZoneId, roomOwner } from '@/domain/config/roomOwner';
import { defaultServerName } from '@/domain/config/serverName';
import { defaultMacId, normalizeMacId } from '@/shared/utils/mac';
import { defaultLocalIp } from '@/shared/utils/net';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import { primaryZoneOutput } from '@/domain/config/zoneOutput';
import { CONTROLLERS_OF_ONE_OUTPUT, OUTPUT_STATE_CONTROLLERS, knownStateControllerId } from '@/application/zones/state/authorityPolicies';

export type ConfigHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  contentManager: ContentManager;
  loxoneNotifier: LoxoneWsNotifier;
  sendspinLineInService: SendspinLineInService;
  beolinkLineInService: Pick<BeolinkLineInService, 'refresh'>;
  dlnaLineInService?: DlnaLineInService;
  zoneManager: ZoneManagerFacade;
  /** Start/stop the DLNA MediaServer advertisement to match its current enabled
   *  flag, so a runtime toggle takes effect without a server restart. */
  syncMediaServer?: () => Promise<void>;
  /** Connect or disconnect the Loxone side while the server runs. */
  onLoxoneToggle?: (enabled: boolean) => Promise<void>;
  /** The connection with Home Assistant, which may say which rooms there are. */
  homeAssistant?: Pick<HomeAssistantService, 'mayRemove' | 'reload'>;
  /** Ends every sign-in, the admin UI's and the players'. See `AdminSessionStore.clearAll`. */
  endSessions?: () => void;
  /**
   * Forgets what the rooms kept beside the configuration: what each played lately, its favourites
   * and its queue. The radio stations made here and the music library are the house's, and stay.
   */
  forgetRooms?: () => Promise<void>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/** Resolve the primary output for a zone, prefering the explicit `output`
 *  field with a fallback to the legacy `transports[]` shape. */
/** Default config used to seed missing sections during partial updates and
 *  on first run. Used by config/inputs/system/content handlers, and by
 *  spotify/misc handlers when reseeding their respective sections. */
export function defaultConfig(): AudioServerConfig {
  const macId = defaultMacId();
  return {
    system: {
      miniserver: { ip: '', serial: '', port: 80, protocol: 'http' },
      audioserver: {
        ip: defaultLocalIp(),
        name: defaultServerName(macId),
        uuid: '',
        macId,
        paired: false,
        extensions: [],
      },
      logging: {
        consoleLevel: 'none',
        fileLevel: 'none',
      },
      adminHttp: { enabled: true },
    },
    content: {
      radio: {
        tuneInUsername: '',
      },
      spotify: {
        clientId: '',
        accounts: [],
      },
      streamingServices: [],
      library: {
        enabled: true,
        autoScan: true,
      },
    },
    inputs: {
      lineIn: { inputs: [] },
    },
    groups: {
      powerGroups: [],
    },
    zones: [],
    rawAudioConfig: {
      raw: null,
      rawString: null,
      crc32: null,
    },
  };
}

export function buildConfigRoutes(deps: ConfigHandlerDeps): Route[] {
  return [
    { method: 'GET', pattern: /^\/config\/?$/, handler: (_req, res) => handleGetConfig(res, deps) },
    { method: 'POST', pattern: /^\/config\/clear$/, handler: async (_req, res) => handleClear(res, deps) },
    { method: 'POST', pattern: /^\/config\/zones$/, handler: async (req, res) => handleZonesUpdate(req, res, deps) },
    { method: 'POST', pattern: /^\/config\/zones\/create$/, handler: async (req, res) => handleZoneCreate(req, res, deps) },
    { method: 'DELETE', pattern: /^\/config\/zones\/(\d+)$/, handler: async (_req, res, match) => handleZoneDelete(Number(match[1]), res, deps) },
    { method: 'POST', pattern: /^\/config\/inputs$/, handler: async (req, res) => handleInputsUpdate(req, res, deps) },
    { method: 'POST', pattern: /^\/config\/system$/, handler: async (req, res) => handleSystemUpdate(req, res, deps) },
    { method: 'POST', pattern: /^\/config\/groups$/, handler: async (req, res) => handleGroupsUpdate(req, res, deps) },
    { method: 'POST', pattern: /^\/config\/content$/, handler: async (req, res) => handleContentUpdate(req, res, deps) },
    { method: 'POST', pattern: /^\/config\/import$/, handler: async (req, res) => handleImport(req, res, deps) },
  ];
}

function handleGetConfig(res: ServerResponse, deps: ConfigHandlerDeps): void {
  const cfg = deps.configPort.getConfig();
  const snapshot = buildAdminConfigSnapshot(cfg);
  deps.sendJson(res, 200, { config: snapshot });
}

async function handleClear(res: ServerResponse, deps: ConfigHandlerDeps): Promise<void> {
  const currentMacId = deps.configPort.getConfig()?.system?.audioserver?.macId;
  // A cleared server is a fresh one, and a fresh one is not connected to Loxone. The Loxone side
  // is a running subsystem, so emptying the stored configuration did not stop it: the Miniserver,
  // which still knows this server by the address kept below, paired again and sent its zones
  // before the restart that follows a clear, and that start then read a paired server and skipped
  // the first run. Disconnected first, nothing can arrive while the configuration is empty.
  if (deps.onLoxoneToggle) {
    try {
      await deps.onLoxoneToggle(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.warn('could not disconnect loxone before clearing the configuration', { message });
    }
  }
  await deps.configPort.updateConfig((cfg) => {
    // Emptied first, then filled with the defaults. Assigning the defaults on top only replaces the
    // sections they name, so every section added since — Sonn client devices, and whatever comes
    // next — quietly survived a reset: a speaker that had been wiped and reinstalled kept coming
    // back as an offline ghost, and nothing about "clear the configuration" suggests that.
    for (const key of Object.keys(cfg)) {
      delete (cfg as unknown as Record<string, unknown>)[key];
    }
    Object.assign(cfg, defaultConfig());
    if (currentMacId) {
      cfg.system.audioserver.macId = currentMacId;
      // Its own name is made from the serial, so it is the kept serial's and not the default one's.
      cfg.system.audioserver.name = defaultServerName(currentMacId);
    }
  });
  // The accounts went with the rest, and so does everyone signed in with one: kept, a session went
  // on naming an account that no longer exists, and the server answered it as somebody's instead
  // of as a new one waiting to be set up.
  deps.endSessions?.();
  await reloadZones(deps);
  deps.homeAssistant?.reload();
  // After the rooms are gone, so none of them writes its queue back. They are kept by the room's
  // number, apart from the configuration: kept, a new room that got a number back started with
  // the old room's history, favourites and queue, and the browser's player with all of its own.
  if (deps.forgetRooms) {
    try {
      await deps.forgetRooms();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.warn('could not forget the rooms\' history, favourites and queues', { message });
    }
  }
  deps.sendJson(res, 204, {});
}

async function handleZonesUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as { zones?: Partial<AudioServerConfig['zones']> } | null;
  if (res.writableEnded) {
    return;
  }
  if (!body?.zones || !Array.isArray(body.zones)) {
    deps.sendJson(res, 400, { error: 'invalid-zones-payload' });
    return;
  }
  const updatedIds = Array.from(
    new Set(
      body.zones
        .map((z) => Number(z?.id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  );
  // With the Miniserver or Home Assistant deciding which zones exist, a zone it does not list is not made here either,
  // as create refuses it. A page open since before pairing still listed the zone pairing dropped, and
  // saving it brought it back beside the Miniserver's, with no name (#473).
  const config = deps.configPort.getConfig();
  const owner = roomOwner(config);
  if (owner !== 'sonn') {
    const known = new Set((config.zones ?? []).map((zone) => zone.id));
    const unknown = body.zones.filter((zone) => zone && !known.has(Number(zone.id))).map((zone) => zone?.id ?? null);
    if (unknown.length > 0) {
      deps.sendJson(res, 409, { error: owner === 'loxone' ? 'loxone-managed' : 'home-assistant-managed', zones: unknown });
      return;
    }
  }

  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.zones) cfg.zones = [];
    body.zones!.forEach((incoming) => {
      if (!incoming) return;
      const target = cfg.zones!.find((z) => z.id === incoming.id);
      if (target) {
        if (incoming.inputs !== undefined) {
          target.inputs = incoming.inputs;
        }
        if (incoming.powerManager !== undefined) {
          target.powerManager = incoming.powerManager;
        }
        if (incoming.playback !== undefined) {
          target.playback = normalizePlaybackPayload(target.playback, incoming.playback);
        }
        if (incoming.equalizer !== undefined) {
          target.equalizer = normalizeEqualizerPayload(target.equalizer, incoming.equalizer);
        }
        if (incoming.state !== undefined) {
          target.state = normalizeZoneStatePayload(incoming.state);
        }
        // A room that is an area is named there.
        if (incoming.name !== undefined && !(target.homeAssistantArea && roomOwner(cfg) === 'homeassistant')) {
          target.name = incoming.name;
        }
        if (incoming.source !== undefined) target.source = incoming.source;
        if (incoming.sourceSerial !== undefined) target.sourceSerial = incoming.sourceSerial;
        if (
          incoming.output !== undefined ||
          (incoming as { transport?: unknown }).transport !== undefined ||
          incoming.transports !== undefined
        ) {
          target.output = normalizeOutputPayload(incoming);
          delete target.transports;
        }
        target.state = enforceStateControllerForOutput(target.state, target.output);
      } else {
        const nextZone = { ...incoming } as ZoneConfig & { transport?: unknown };
        if (
          incoming.output !== undefined ||
          (incoming as { transport?: unknown }).transport !== undefined ||
          incoming.transports !== undefined
        ) {
          nextZone.output = normalizeOutputPayload(incoming);
          delete nextZone.transport;
          delete nextZone.transports;
        }
        if (incoming.state !== undefined) {
          nextZone.state = normalizeZoneStatePayload(incoming.state);
        }
        nextZone.state = enforceStateControllerForOutput(nextZone.state, nextZone.output);
        if (incoming.powerManager !== undefined) {
          nextZone.powerManager = incoming.powerManager;
        }
        if (incoming.playback !== undefined) {
          nextZone.playback = incoming.playback;
        }
        if (incoming.equalizer !== undefined) {
          nextZone.equalizer = normalizeEqualizerPayload(undefined, incoming.equalizer);
        }
        cfg.zones!.push(nextZone as ZoneConfig);
      }
    });
  });
  await reloadZones(deps, updatedIds);
  deps.sendJson(res, 204, {});
}

/** Default volumes for a freshly created zone (mirrors the Loxone extractor). */
export function defaultZoneVolumes(): ZoneVolumesConfig {
  return {
    default: 30,
    alarm: 40,
    fire: 50,
    bell: 35,
    buzzer: 35,
    tts: 40,
    volstep: 2,
    fading: 5,
    maxVolume: 80,
  };
}

/**
 * Create a new zone with just a name (only when Loxone is not connected). Output,
 * inputs and other settings are configured afterwards via the normal /config/zones
 * path. The zone is sourced from the audioserver itself (no Miniserver / extension).
 */
async function handleZoneCreate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  if (roomOwner(deps.configPort.getConfig()) === 'loxone') {
    // Loxone owns the players — they are pushed by the Miniserver, not created here.
    deps.sendJson(res, 409, { error: 'loxone-managed' });
    return;
  }
  if (roomOwner(deps.configPort.getConfig()) === 'homeassistant') {
    // Its areas are the rooms: one is chosen among them (`/homeassistant/rooms`), not made here.
    deps.sendJson(res, 409, { error: 'home-assistant-managed' });
    return;
  }
  const body = (await deps.readJsonBody(req, res)) as { name?: string } | null;
  if (res.writableEnded) {
    return;
  }
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) {
    deps.sendJson(res, 400, { error: 'invalid-zone-name' });
    return;
  }
  if ((deps.configPort.getConfig().zones?.length ?? 0) >= MAX_ROOMS) {
    deps.sendJson(res, 409, { error: 'zone-limit-reached', max: MAX_ROOMS });
    return;
  }
  let created: ZoneConfig | undefined;
  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.zones) cfg.zones = [];
    created = {
      id: nextZoneId(cfg.zones),
      name,
      sourceMac: cfg.system.audioserver.macId,
      // Receivers start off — the user turns on the ones they want per player.
      inputs: {},
      volumes: defaultZoneVolumes(),
    };
    cfg.zones.push(created);
  });
  if (!created) {
    deps.sendJson(res, 500, { error: 'zone-create-failed' });
    return;
  }
  await reloadZones(deps, [created.id]);
  deps.sendJson(res, 201, { zone: created });
}

/** Delete a config zone and rebuild the running zone set (only when Loxone is off). */
async function handleZoneDelete(
  zoneId: number,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  if (roomOwner(deps.configPort.getConfig()) === 'loxone') {
    // Loxone owns the players — they are pushed by the Miniserver, not created here.
    deps.sendJson(res, 409, { error: 'loxone-managed' });
    return;
  }
  if (
    roomOwner(deps.configPort.getConfig()) === 'homeassistant' &&
    !deps.homeAssistant?.mayRemove(zoneId)
  ) {
    // A room that is an area goes by no longer choosing it. One whose area is gone goes here.
    deps.sendJson(res, 409, { error: 'home-assistant-managed' });
    return;
  }
  let existed = false;
  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.zones) {
      cfg.zones = [];
      return;
    }
    const before = cfg.zones.length;
    cfg.zones = cfg.zones.filter((z) => z.id !== zoneId);
    existed = cfg.zones.length !== before;
  });
  if (!existed) {
    deps.sendJson(res, 404, { error: 'zone-not-found' });
    return;
  }
  // Full rebuild tears down every zone and re-registers the remaining set,
  // so the deleted zone's player/outputs/power are disposed.
  await reloadZones(deps);
  deps.sendJson(res, 204, {});
}

async function handleInputsUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as
    | {
        lineIn?: { inputs?: Array<Record<string, unknown>> | null };
      }
    | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object') {
    deps.sendJson(res, 400, { error: 'invalid-inputs-payload' });
    return;
  }

  const lineInUpdated =
    typeof body.lineIn === 'object' &&
    body.lineIn !== null &&
    Object.prototype.hasOwnProperty.call(body.lineIn, 'inputs');
  const lineInInputs = lineInUpdated
    ? Array.isArray(body.lineIn?.inputs)
      ? body.lineIn?.inputs
      : []
    : null;

  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.inputs) cfg.inputs = defaultConfig().inputs;
    if (lineInUpdated) {
      cfg.inputs!.lineIn = { ...(cfg.inputs!.lineIn ?? {}), inputs: lineInInputs ?? [] };
    }
  });
  if (lineInUpdated) {
    deps.loxoneNotifier.notifyLineInChanged();
    deps.sendspinLineInService.refresh();
    deps.beolinkLineInService.refresh();
    deps.dlnaLineInService?.refresh();
  }
  await reloadZones(deps);
  deps.sendJson(res, 204, {});
}

async function handleSystemUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as
    | {
        audioserver?: {
          macId?: string;
          ip?: string;
          authEnabled?: boolean;
          loxoneEnabled?: boolean;
          setupComplete?: boolean;
          managedPlayers?: boolean;
          announcedExtensions?: unknown;
          crossfadeSec?: number;
          gapless?: boolean;
        };
        miniserver?: { ip?: string; port?: number; protocol?: 'http' | 'https' };
      }
    | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object') {
    deps.sendJson(res, 400, { error: 'invalid-system-payload' });
    return;
  }
  const hasAudioserver = body.audioserver && typeof body.audioserver === 'object';
  const hasMiniserver = body.miniserver && typeof body.miniserver === 'object';
  if (!hasAudioserver && !hasMiniserver) {
    deps.sendJson(res, 400, { error: 'invalid-system-payload' });
    return;
  }

  const rawMac = hasAudioserver ? body.audioserver!.macId : undefined;
  const rawIp = hasAudioserver ? body.audioserver!.ip : undefined;
  const rawAuthEnabled = hasAudioserver ? body.audioserver!.authEnabled : undefined;
  const rawLoxoneEnabled = hasAudioserver ? body.audioserver!.loxoneEnabled : undefined;
  const rawSetupComplete = hasAudioserver ? body.audioserver!.setupComplete : undefined;
  const rawManagedPlayers = hasAudioserver ? body.audioserver!.managedPlayers : undefined;
  const rawAnnouncedExtensions = hasAudioserver ? body.audioserver!.announcedExtensions : undefined;
  const rawCrossfadeSec = hasAudioserver ? body.audioserver!.crossfadeSec : undefined;
  const rawGapless = hasAudioserver ? body.audioserver!.gapless : undefined;
  const rawMiniserverIp = hasMiniserver ? body.miniserver!.ip : undefined;
  const rawMiniserverPort = hasMiniserver ? body.miniserver!.port : undefined;
  const rawMiniserverProtocol = hasMiniserver ? body.miniserver!.protocol : undefined;
  if (
    typeof rawMac !== 'string' &&
    typeof rawIp !== 'string' &&
    typeof rawAuthEnabled !== 'boolean' &&
    typeof rawLoxoneEnabled !== 'boolean' &&
    typeof rawSetupComplete !== 'boolean' &&
    typeof rawManagedPlayers !== 'boolean' &&
    !Array.isArray(rawAnnouncedExtensions) &&
    typeof rawCrossfadeSec !== 'number' &&
    typeof rawGapless !== 'boolean' &&
    typeof rawMiniserverIp !== 'string' &&
    typeof rawMiniserverPort !== 'number' &&
    typeof rawMiniserverProtocol !== 'string'
  ) {
    deps.sendJson(res, 400, { error: 'invalid-system-payload' });
    return;
  }

  let normalizedMac: string | null = null;
  if (typeof rawMac === 'string') {
    const trimmed = rawMac.trim();
    if (!trimmed) {
      deps.sendJson(res, 400, { error: 'invalid-macid' });
      return;
    }
    const normalized = normalizeMacId(trimmed);
    if (!normalized || normalized.length !== 12) {
      deps.sendJson(res, 400, { error: 'invalid-macid' });
      return;
    }
    normalizedMac = normalized;
  }
  let normalizedIp: string | null = null;
  if (typeof rawIp === 'string') {
    const trimmedIp = rawIp.trim();
    if (!trimmedIp) {
      deps.sendJson(res, 400, { error: 'invalid-ip' });
      return;
    }
    normalizedIp = trimmedIp;
  }
  // 0 disables crossfading; the upper bound matches the admin UI's input range.
  let normalizedCrossfadeSec: number | null = null;
  if (typeof rawCrossfadeSec === 'number') {
    if (!Number.isFinite(rawCrossfadeSec) || rawCrossfadeSec < 0 || rawCrossfadeSec > 20) {
      deps.sendJson(res, 400, { error: 'invalid-crossfade-sec' });
      return;
    }
    normalizedCrossfadeSec = rawCrossfadeSec;
  }
  let normalizedMiniserverIp: string | null = null;
  if (typeof rawMiniserverIp === 'string') {
    const trimmedIp = rawMiniserverIp.trim();
    if (!trimmedIp) {
      deps.sendJson(res, 400, { error: 'invalid-miniserver-ip' });
      return;
    }
    normalizedMiniserverIp = trimmedIp;
  }
  let normalizedMiniserverPort: number | null = null;
  if (typeof rawMiniserverPort === 'number') {
    if (
      !Number.isInteger(rawMiniserverPort) ||
      rawMiniserverPort <= 0 ||
      rawMiniserverPort > 65535
    ) {
      deps.sendJson(res, 400, { error: 'invalid-miniserver-port' });
      return;
    }
    normalizedMiniserverPort = rawMiniserverPort;
  }
  let normalizedMiniserverProtocol: 'http' | 'https' | null = null;
  if (typeof rawMiniserverProtocol === 'string') {
    const value = rawMiniserverProtocol.trim().toLowerCase();
    if (value !== 'http' && value !== 'https') {
      deps.sendJson(res, 400, { error: 'invalid-miniserver-protocol' });
      return;
    }
    normalizedMiniserverProtocol = value;
  }
  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.system) cfg.system = defaultConfig().system;
    if (!cfg.system.audioserver) {
      cfg.system.audioserver = defaultConfig().system.audioserver;
    }
    if (!cfg.system.miniserver) {
      cfg.system.miniserver = defaultConfig().system.miniserver;
    }
    if (normalizedMac) {
      cfg.system.audioserver.macId = normalizedMac;
    }
    if (normalizedIp) {
      cfg.system.audioserver.ip = normalizedIp;
    }
    if (typeof rawAuthEnabled === 'boolean') {
      cfg.system.audioserver.authEnabled = rawAuthEnabled;
    }
    if (typeof rawManagedPlayers === 'boolean') {
      cfg.system.audioserver.managedPlayers = rawManagedPlayers;
    }
    if (Array.isArray(rawAnnouncedExtensions)) {
      // Whole list at a time, so removing one is sending the list without it.
      cfg.system.audioserver.announcedExtensions = Array.from(
        new Set(
          rawAnnouncedExtensions
            .filter((entry): entry is string => typeof entry === 'string')
            .map((entry) => entry.replace(/[^a-fA-F0-9]/g, '').toUpperCase())
            .filter((entry) => entry.length === 12),
        ),
      ).slice(0, 10);
    }
    if (normalizedCrossfadeSec !== null) {
      cfg.system.audioserver.crossfadeSec = normalizedCrossfadeSec;
    }
    if (typeof rawGapless === 'boolean') {
      cfg.system.audioserver.gapless = rawGapless;
    }
    if (typeof rawLoxoneEnabled === 'boolean') {
      cfg.system.audioserver.loxoneEnabled = rawLoxoneEnabled;
      if (rawLoxoneEnabled && cfg.system.homeAssistant) cfg.system.homeAssistant.playersOnly = true;
    }
    if (typeof rawSetupComplete === 'boolean') {
      cfg.system.audioserver.setupComplete = rawSetupComplete;
    }
    if (normalizedMiniserverIp) {
      cfg.system.miniserver.ip = normalizedMiniserverIp;
    }
    if (normalizedMiniserverPort !== null) {
      cfg.system.miniserver.port = normalizedMiniserverPort;
    }
    if (normalizedMiniserverProtocol) {
      cfg.system.miniserver.protocol = normalizedMiniserverProtocol;
    }
  });
  deps.sendJson(res, 204, {});
}

async function handleGroupsUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as
    | {
        powerGroups?: AudioServerConfig['groups'] extends infer G
          ? G extends { powerGroups?: infer P }
            ? P
            : never
          : never;
      }
    | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object') {
    deps.sendJson(res, 400, { error: 'invalid-groups-payload' });
    return;
  }
  if (!('powerGroups' in body)) {
    deps.sendJson(res, 400, { error: 'invalid-groups-payload' });
    return;
  }
  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.groups) cfg.groups = {};
    cfg.groups.powerGroups = Array.isArray(body.powerGroups) ? body.powerGroups : [];
  });
  deps.sendJson(res, 204, {});
}

async function handleContentUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as
    | {
        radio?: {
          tuneInUsername?: string | null;
          radioParadise?: { enabled?: boolean };
          somaFm?: { enabled?: boolean };
          songCovers?: { enabled?: boolean };
        };
        spotify?: { clientId?: string | null };
        library?: { enabled?: boolean; autoScan?: boolean };
        tts?: AudioServerConfig['content']['tts'];
        mediaServer?: { enabled?: boolean; friendlyName?: string };
        webdav?: { enabled?: boolean };
      }
    | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object') {
    deps.sendJson(res, 400, { error: 'invalid-content-payload' });
    return;
  }

  await deps.configPort.updateConfig((cfg) => {
    if (!cfg.content) cfg.content = defaultConfig().content;
    if (body.radio) {
      const radio = { ...(cfg.content.radio ?? {}) };
      // Update only the fields present so an RP-only toggle doesn't clobber the
      // TuneIn username and vice versa.
      if (typeof body.radio.tuneInUsername === 'string') {
        radio.tuneInUsername = body.radio.tuneInUsername.trim();
      } else if (body.radio.tuneInUsername === null) {
        radio.tuneInUsername = '';
      }
      if (body.radio.radioParadise && typeof body.radio.radioParadise.enabled === 'boolean') {
        radio.radioParadise = { enabled: body.radio.radioParadise.enabled };
      }
      if (body.radio.somaFm && typeof body.radio.somaFm.enabled === 'boolean') {
        radio.somaFm = { enabled: body.radio.somaFm.enabled };
      }
      if (body.radio.songCovers && typeof body.radio.songCovers.enabled === 'boolean') {
        radio.songCovers = { enabled: body.radio.songCovers.enabled };
      }
      cfg.content.radio = radio;
    }
    if (body.spotify) {
      cfg.content.spotify = {
        ...(cfg.content.spotify ?? { accounts: [] }),
        clientId:
          typeof body.spotify.clientId === 'string'
            ? body.spotify.clientId.trim()
            : '',
        accounts: cfg.content.spotify?.accounts ?? [],
      };
    }
    if (body.library) {
      cfg.content.library = {
        ...(cfg.content.library ?? {}),
        ...body.library,
      };
    }
    if (body.tts) {
      cfg.content.tts = {
        ...(cfg.content.tts ?? { provider: { type: 'internal' }, fallbackToInternal: true }),
        ...body.tts,
      };
    }
    if (body.mediaServer) {
      cfg.content.mediaServer = {
        ...(cfg.content.mediaServer ?? {}),
        ...(typeof body.mediaServer.enabled === 'boolean' && { enabled: body.mediaServer.enabled }),
        ...(typeof body.mediaServer.friendlyName === 'string' && {
          friendlyName: body.mediaServer.friendlyName.trim(),
        }),
      };
    }
    if (body.webdav && typeof body.webdav.enabled === 'boolean') {
      // No lifecycle to sync: the share is served straight off the running
      // gateway and reads this flag per request.
      cfg.content.webdav = { ...(cfg.content.webdav ?? {}), enabled: body.webdav.enabled };
    }
  });
  deps.contentManager.refreshFromConfig();
  // The DLNA advertiser is boot-wired: a runtime enable/disable must start/stop it
  // here, or a freshly-enabled server never announces itself and stays undiscoverable
  // until a restart.
  if (body.mediaServer && typeof body.mediaServer.enabled === 'boolean') {
    await deps.syncMediaServer?.();
  }
  deps.sendJson(res, 204, {});
}

/**
 * Puts an exported configuration in place of the parts it holds and loads the rooms again.
 *
 * The export may come from another installation, whose account passwords this one cannot open:
 * those accounts are taken out (`dropped`), and when that leaves no admin the setup is open again,
 * so whoever imported makes one instead of meeting a door nobody can pass. The Loxone side is
 * started or stopped when the import says otherwise than the server did.
 */
async function handleImport(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConfigHandlerDeps,
): Promise<void> {
  const body = await deps.readJsonBody(req, res);
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object') {
    deps.sendJson(res, 400, { error: 'invalid-config' });
    return;
  }

  const loxoneBefore = deps.configPort.getConfig().system?.audioserver?.loxoneEnabled === true;
  await deps.configPort.updateConfig((cfg) => {
    const own = cfg.system?.homeAssistant;
    Object.assign(cfg, body as Partial<AudioServerConfig>);
    // An export is without the token. This server's own is kept when it is for the same Home
    // Assistant; for another one an admin signs in there again.
    const imported = cfg.system?.homeAssistant;
    if (imported) imported.token = own?.url === imported.url ? own.token : '';
  });
  const dropped = await dropUnreadableAccounts(deps.configPort);
  if (dropped.some((user) => user.admin === true) && !hasAdminUser(deps.configPort)) {
    await deps.configPort.updateConfig((cfg) => {
      cfg.system.audioserver.setupComplete = false;
    });
  }
  await reloadZones(deps);
  const loxoneAfter = deps.configPort.getConfig().system?.audioserver?.loxoneEnabled === true;
  if (loxoneAfter !== loxoneBefore && deps.onLoxoneToggle) {
    await deps.onLoxoneToggle(loxoneAfter);
  }
  deps.homeAssistant?.reload();
  deps.log.info('configuration imported', { dropped: dropped.length });
  deps.sendJson(res, 200, { dropped: dropped.map((user) => user.username.trim()) });
}

// ---- Helpers ----

async function reloadZones(deps: ConfigHandlerDeps, zoneIds?: number[]): Promise<void> {
  const cfg = deps.configPort.getConfig();
  if (!zoneIds || zoneIds.length === 0) {
    await deps.zoneManager.replaceAll(cfg.zones ?? [], cfg.inputs ?? null, cfg.groups ?? null);
    return;
  }
  const set = new Set(zoneIds);
  const targets = (cfg.zones ?? []).filter((z) => set.has(z.id));
  if (targets.length === 0) {
    await deps.zoneManager.replaceAll(cfg.zones ?? [], cfg.inputs ?? null, cfg.groups ?? null);
    return;
  }
  await deps.zoneManager.replaceZones(targets, cfg.inputs ?? null, cfg.groups ?? null);
}

function buildAdminConfigSnapshot(config: AudioServerConfig): AudioServerConfig {
  const zones = (config.zones ?? []).map((zone) => {
    const primaryOutput = primaryZoneOutput(zone);
    const transports = primaryOutput ? [primaryOutput] : [];
    const state = normalizeZoneStatePayload((zone as { state?: unknown }).state);
    const { output: _output, transports: _transports, ...rest } = zone as ZoneConfig & Record<string, unknown>;
    return { ...rest, transports, state };
  });
  const homeAssistant = config.system?.homeAssistant;
  if (!homeAssistant) return { ...config, zones };
  // Its token opens the whole house, and this answer is also the export people pass around.
  return { ...config, zones, system: { ...config.system, homeAssistant: { ...homeAssistant, token: '' } } };
}

function normalizeOutputPayload(payload: unknown): ZoneTransportConfig | null {
  const p = payload as { output?: unknown; transport?: unknown; transports?: unknown } | null;
  if (p?.output === null || p?.transport === null) {
    return null;
  }
  if (p?.output && typeof p.output === 'object') {
    return p.output as ZoneTransportConfig;
  }
  if (p?.transport && typeof p.transport === 'object') {
    return p.transport as ZoneTransportConfig;
  }
  if (Array.isArray(p?.transports)) {
    return (p.transports[0] as ZoneTransportConfig | undefined) ?? null;
  }
  return null;
}

/**
 * A zone's playback settings as the admin sends them, with what is not the admin's to set kept.
 *
 * `autoplay` is switched from a client, in the room. The admin's form does not know it, and clears
 * the whole object when its own switch goes off; that must not take the room's choice with it.
 */
function normalizePlaybackPayload(
  current: ZonePlaybackConfig | null | undefined,
  payload: ZonePlaybackConfig | null,
): ZonePlaybackConfig | null {
  const stated = payload && typeof payload === 'object' ? payload : {};
  const next: ZonePlaybackConfig = {
    ...stated,
    ...(stated.autoplay === undefined && current?.autoplay ? { autoplay: true } : {}),
  };
  return Object.keys(next).length > 0 ? next : null;
}

function normalizeEqualizerPayload(
  current: ZoneEqualizerConfig | null | undefined,
  payload: unknown,
): ZoneEqualizerConfig | null {
  if (payload === null) {
    const bands = current?.bands;
    const kept: ZoneEqualizerConfig = {
      ...(bands && Array.isArray(bands) && bands.length > 0 ? { bands: [...bands] } : {}),
      ...(current?.loudness ? { loudness: true } : {}),
    };
    return Object.keys(kept).length > 0 ? kept : null;
  }
  if (!payload || typeof payload !== 'object') {
    return current ?? null;
  }
  const record = payload as Record<string, unknown>;
  const next: ZoneEqualizerConfig = {};
  if (Array.isArray(current?.bands)) {
    next.bands = [...current!.bands!];
  }
  if (Array.isArray(record.bands)) {
    next.bands = record.bands.map((entry) => Number(entry)).filter((entry) => Number.isFinite(entry));
  }
  if (record.provider !== undefined) {
    const provider = String(record.provider).trim().toLowerCase();
    if (provider === 'squeezelite-mr') {
      next.provider = 'squeezelite-mr';
    } else if (provider === 'builtin') {
      next.provider = 'builtin';
    }
    // 'off' / unknown: omit field for compact persisted config.
  } else if (current?.provider) {
    next.provider = current.provider;
  }
  if (record.callbackUrl !== undefined) {
    const raw = typeof record.callbackUrl === 'string' ? record.callbackUrl.trim() : '';
    if (raw) next.callbackUrl = raw;
  } else if (current?.callbackUrl) {
    next.callbackUrl = current.callbackUrl;
  }
  // The loudness switch is set from the Loxone app, not from this form: keep what is there.
  if (typeof record.loudness === 'boolean') {
    if (record.loudness) next.loudness = true;
  } else if (current?.loudness) {
    next.loudness = true;
  }
  // callbackUrl only makes sense for the squeezelite-mr forwarder.
  if (next.provider !== 'squeezelite-mr') {
    delete next.callbackUrl;
  }
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * Force the state controller to `musicassistant` whenever the zone's primary
 * output is a Music Assistant player — that pairing is the only configuration
 * where state mirroring + command proxying via MA RPC actually works, so we
 * lock it in to avoid silent misconfiguration. A `bluos` output is paired with
 * the `bluos` controller the same way, and a `beolink` output with `beolink`.
 */
function enforceStateControllerForOutput(
  state: ZoneStateConfig | undefined,
  output: unknown,
): ZoneStateConfig | undefined {
  const outputId =
    output && typeof output === 'object'
      ? typeof (output as { id?: unknown }).id === 'string'
        ? ((output as { id: string }).id || '').toLowerCase()
        : ''
      : '';
  const forced = Object.hasOwn(OUTPUT_STATE_CONTROLLERS, outputId) ? OUTPUT_STATE_CONTROLLERS[outputId] : undefined;
  if (forced) {
    return { ...(state ?? {}), controller: forced };
  }
  // A zone moved away from such an output drops its controller, so it doesn't fail silently
  // against another target.
  if (state?.controller && CONTROLLERS_OF_ONE_OUTPUT.has(state.controller)) {
    return { ...state, controller: 'internal' };
  }
  return state;
}

function normalizeZoneStatePayload(payload: unknown): ZoneStateConfig {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    return {
      ...record,
      controller: knownStateControllerId(record.controller) ?? 'internal',
    };
  }
  return { controller: 'internal' };
}
