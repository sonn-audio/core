import { randomBytes } from 'node:crypto';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import {
  HomeAssistantConnection,
  HomeAssistantError,
  lastingToken,
  type HomeAssistantArea,
  type HomeAssistantProblem,
} from '@/adapters/homeassistant/homeAssistantClient';
import { addPlayers, installPlayers, placePlayers, playersStep, restartHomeAssistant, type PlayersStep } from '@/adapters/homeassistant/homeAssistantPlayers';
import { MAX_ROOMS, nextZoneId, roomOwner } from '@/domain/config/roomOwner';
import type { HomeAssistantConfig, ZoneConfig, ZoneVolumesConfig } from '@/domain/config/types';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { MdnsBrowser, MdnsPort } from '@/ports/MdnsPort';
import { normalizeMacId } from '@/shared/utils/mac';
import { createLogger } from '@/shared/logging/logger';

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
/** It was told to restart, so it is back soon. */
const RETRY_RESTART_MS = 5_000;
/** The rooms come there one after another; they are put in their areas together. */
const PLACE_MS = 500;
/** A sign-in begun and not finished is forgotten after this. */
const SIGN_IN_MS = 10 * 60_000;

export type FoundHomeAssistant = { name: string; url: string };

export type HomeAssistantStatus = {
  enabled: boolean;
  url: string | null;
  name: string | null;
  connected: boolean;
  /** Why it is not connected; null while it is, or while nothing was tried yet. */
  problem: HomeAssistantProblem | null;
  /** The ones on the network, to choose from. */
  found: FoundHomeAssistant[];
  /** Its areas are the rooms; otherwise the rooms are only players there. */
  suppliesRooms: boolean;
  /** Its areas, each with the room it is here. Empty until it was connected once. */
  areas: Array<HomeAssistantArea & { zoneId: number | null }>;
  /** Rooms that are no area of it: the area was removed, or they were made here before. */
  elsewhere: number[];
};

/** The rooms as players there. `working` while a step is being taken; `restarting` until it is back. */
export type HomeAssistantPlayers = { step: PlayersStep | 'restarting' | null; working: boolean };

export type ChooseAreasResult = 'ok' | 'not-connected' | 'unknown-area' | 'zone-limit-reached';

type SignIn = { state: string; url: string; clientId: string; until: number; rooms: boolean };

export type HomeAssistantServiceDeps = {
  config: ConfigPort;
  zones: Pick<ZoneManagerFacade, 'replaceAll' | 'replaceZones' | 'renameZone'>;
  mdns: MdnsPort;
  defaultVolumes: () => ZoneVolumesConfig;
  /** The port this server's API is at. */
  httpPort: number;
};

/** The address without a path, or null when it is not one. */
export function homeAssistantUrl(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // Typed without a port, http is Home Assistant's own port and not a web server's.
    if (url.protocol === 'http:' && !url.port && !/:80\b/.test(text)) url.port = '8123';
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The integration with Home Assistant: the sign-in there, the connection that is kept, and the two
 * things it is for. The rooms are media players there, each in its area, wherever the rooms come
 * from. And its areas can be this server's rooms.
 *
 * For that an admin chooses which areas are rooms, because a house has areas no music belongs in. From then
 * on a room carries its area's name, also when it changes there. An area that is removed leaves its
 * room: the room holds a speaker, favourites and settings, and a slip in another program should not
 * throw those away. It is listed as `elsewhere` and can be removed here.
 */
export class HomeAssistantService {
  private readonly log = createLogger('HomeAssistant');
  private readonly found = new Map<string, FoundHomeAssistant>();
  private browser: MdnsBrowser | null = null;
  private connection: HomeAssistantConnection | null = null;
  private areas: HomeAssistantArea[] = [];
  private problem: HomeAssistantProblem | null = null;
  private retry: NodeJS.Timeout | null = null;
  private retryMs = RETRY_MIN_MS;
  private signIn: SignIn | null = null;
  /** Counts up when the connection is replaced or stopped, so an older attempt knows it is over. */
  private turn = 0;
  /** It was told to restart from here and is not back yet. */
  private restarting = false;
  private taking: Promise<void> | null = null;
  /** Finding out what is next, after a sign-in: to who asks, that is working already. */
  private goingOn = false;
  private entryId: string | null = null;
  private placing: NodeJS.Timeout | null = null;

  constructor(private readonly deps: HomeAssistantServiceDeps) {}

  public start(): void {
    this.browser ??= this.deps.mdns.browse(
      { type: 'home-assistant', protocol: 'tcp' },
      (service) => {
        const said = service.txt?.internal_url || service.txt?.base_url;
        const url = homeAssistantUrl(typeof said === 'string' && said ? said : `${service.addresses?.[0] ?? service.host ?? ''}:${service.port}`);
        if (url) this.found.set(service.name ?? url, { name: service.name ?? url, url });
      },
      (service) => this.found.delete(service.name ?? ''),
    );
    void this.connect();
  }

  public stop(): void {
    this.browser?.stop();
    this.browser = null;
    this.hangUp();
  }

  /** The stored configuration was replaced: connects as it now says, or not at all. */
  public reload(): void {
    this.hangUp();
    this.forgetPlayers();
    this.areas = [];
    this.problem = null;
    void this.connect();
  }

  public status(): HomeAssistantStatus {
    const settings = this.settings();
    const zones = this.zones();
    const known = new Set(this.areas.map((area) => area.id));
    const enabled = settings?.enabled === true;
    return {
      enabled,
      suppliesRooms: this.suppliesRooms(),
      url: settings?.url ?? null,
      name: settings?.name ?? null,
      connected: this.connection !== null,
      problem: this.connection ? null : this.problem,
      found: [...this.found.values()],
      areas: this.areas.map((area) => ({ ...area, zoneId: zones.find((zone) => zone.homeAssistantArea === area.id)?.id ?? null })),
      // Not known while it was never reached: then every room would look removed.
      elsewhere:
        this.suppliesRooms() && this.connection
          ? zones.filter((zone) => !zone.homeAssistantArea || !known.has(zone.homeAssistantArea)).map((zone) => zone.id)
          : [],
    };
  }

  /** Whether a room may be removed here: only one that is no area of the connected Home Assistant. */
  public mayRemove(zoneId: number): boolean {
    return this.status().elsewhere.includes(zoneId);
  }

  /**
   * Begins the sign-in: the address to send the browser to. `returnTo` is the page it comes back to
   * with a code. Home Assistant takes any page on the origin that asks, which is this server's own
   * as the browser sees it. `rooms` is whether its areas are to be the rooms.
   */
  public beginSignIn(address: string, returnTo: string, rooms: boolean): string | null {
    const url = homeAssistantUrl(address);
    let back: URL;
    try {
      back = new URL(returnTo);
    } catch {
      return null;
    }
    if (!url || !/^https?:$/.test(back.protocol)) return null;
    this.signIn = { state: randomBytes(24).toString('base64url'), url, clientId: `${back.origin}/`, until: Date.now() + SIGN_IN_MS, rooms };
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: this.signIn.clientId,
      redirect_uri: back.href,
      state: this.signIn.state,
    });
    return `${url}/auth/authorize?${query.toString()}`;
  }

  /** Ends the sign-in: keeps the access token, and connects. */
  public async finishSignIn(code: string, state: string): Promise<void> {
    const begun = this.signIn;
    this.signIn = null;
    if (!begun || begun.state !== state || begun.until < Date.now()) {
      throw new HomeAssistantError('refused', 'this sign-in was not begun here');
    }
    // Home Assistant wants every token of one user under its own name.
    const token = await lastingToken(begun.url, code, begun.clientId, `Sonn ${randomBytes(3).toString('hex')}`);
    await this.deps.config.updateConfig((cfg) => {
      // Loxone may have been connected meanwhile: then the rooms are its.
      const rooms = begun.rooms && cfg.system.audioserver.loxoneEnabled !== true;
      cfg.system.homeAssistant = { enabled: true, url: begun.url, token, playersPending: true, ...(rooms ? {} : { playersOnly: true }) };
      if (rooms) cfg.system.audioserver.managedPlayers = true;
    });
    await this.connect();
  }

  /**
   * Whether its areas are the rooms, on the connection there is. Turned off, the rooms stay and are
   * managed here, and they stay players there. False when it is not connected to one.
   */
  public async supplyRooms(rooms: boolean): Promise<boolean> {
    if (!this.settings()?.enabled) return false;
    await this.deps.config.updateConfig((cfg) => {
      const settings = cfg.system.homeAssistant;
      if (!settings) return;
      if (rooms) delete settings.playersOnly;
      else settings.playersOnly = true;
      if (rooms) cfg.system.audioserver.managedPlayers = true;
    });
    if (rooms) await this.followNames();
    this.placeSoon();
    return true;
  }

  /** Leaves Home Assistant. The rooms stay, and are managed here from then on. */
  public async disconnect(): Promise<void> {
    this.hangUp();
    this.forgetPlayers();
    this.areas = [];
    this.problem = null;
    await this.deps.config.updateConfig((cfg) => {
      delete cfg.system.homeAssistant;
    });
  }

  /**
   * Makes these areas the rooms. An area that is new here takes over a room of the same name that is
   * no area yet, with its speaker and settings; otherwise a room is made. A room whose area is not
   * among them is removed. Rooms that are no area stay.
   */
  public async chooseAreas(ids: string[]): Promise<ChooseAreasResult> {
    if (!this.connection || !this.suppliesRooms()) return 'not-connected';
    const chosen = this.areas.filter((area) => ids.includes(area.id));
    if (chosen.length !== new Set(ids).size) return 'unknown-area';
    const known = new Set(this.areas.map((area) => area.id));
    let result: ChooseAreasResult = 'ok';
    await this.deps.config.updateConfig((cfg) => {
      const wanted = new Set(ids);
      const zones = (cfg.zones ?? []).filter(
        (zone) => !zone.homeAssistantArea || !known.has(zone.homeAssistantArea) || wanted.has(zone.homeAssistantArea),
      );
      for (const area of chosen) {
        if (zones.some((zone) => zone.homeAssistantArea === area.id)) continue;
        const same = zones.find(
          (zone) => (!zone.homeAssistantArea || !known.has(zone.homeAssistantArea)) && zone.name.trim().toLowerCase() === area.name.trim().toLowerCase(),
        );
        if (same) {
          zones[zones.indexOf(same)] = { ...same, name: area.name, homeAssistantArea: area.id };
          continue;
        }
        zones.push({
          id: nextZoneId([...(cfg.zones ?? []), ...zones]),
          name: area.name,
          sourceMac: cfg.system.audioserver.macId,
          homeAssistantArea: area.id,
          inputs: {},
          volumes: this.deps.defaultVolumes(),
        });
      }
      if (zones.length > MAX_ROOMS) {
        result = 'zone-limit-reached';
        return;
      }
      cfg.zones = zones;
    });
    if (result === 'ok') {
      const cfg = this.deps.config.getConfig();
      await this.deps.zones.replaceAll(cfg.zones ?? [], cfg.inputs ?? null, cfg.groups ?? null);
      this.placeSoon();
      this.goOnWithPlayers();
    }
    return result;
  }

  /** How far the rooms are from being players there, asked of it now. `null` while it is not connected. */
  public async players(): Promise<HomeAssistantPlayers> {
    const working = this.taking !== null || this.goingOn;
    if (this.restarting) return { step: 'restarting', working };
    if (!this.connection) return { step: null, working };
    return { step: await playersStep(this.connection, this.serverId(), this.entryId), working };
  }

  /**
   * Takes the next step towards it: installs the integration, restarts Home Assistant, or adds this
   * server. After a sign-in installing and adding go by themselves (`goOnWithPlayers`). A restart
   * stops a whole house for a while, so that is only ever asked for.
   */
  public async takePlayersStep(expected: PlayersStep): Promise<void> {
    if (this.taking) return this.taking;
    this.taking = this.takeStep(expected).finally(() => {
      this.taking = null;
    });
    return this.taking;
  }

  private async takeStep(expected: PlayersStep): Promise<void> {
    const connection = this.connection;
    const settings = this.settings();
    if (!connection || !settings) throw new HomeAssistantError('unreachable', 'not connected');
    const step = await playersStep(connection, this.serverId(), this.entryId);
    // Pressed on a page that was behind: the next one is not what was asked for.
    if (step !== expected) return;
    if (step === 'install') {
      await installPlayers(connection);
      this.log.info('the integration is installed there');
      // It looks for integrations again after a first install, so as a rule no restart is needed.
      if ((await playersStep(connection, this.serverId(), this.entryId)) === 'add') await this.addThisServer(connection, settings);
    } else if (step === 'restart') {
      await this.setPending(true);
      this.restarting = true;
      try {
        await restartHomeAssistant(connection);
      } catch (err) {
        this.restarting = false;
        throw err;
      }
      this.log.info('home assistant restarts');
    } else if (step === 'add') {
      await this.addThisServer(connection, settings);
    }
  }

  private async addThisServer(connection: HomeAssistantConnection, settings: HomeAssistantConfig): Promise<void> {
    const hosts = [this.deps.config.getConfig().system.audioserver.ip, connection.localAddress].filter((host): host is string => Boolean(host?.trim()));
    this.entryId = await addPlayers(settings.url, settings.token, [...new Set(hosts)], this.deps.httpPort);
    await this.setPending(false);
    this.log.info('the rooms are players there');
  }

  /**
   * The rooms become players there after a sign-in, without being asked for: at once, or where it
   * needs a restart first, whenever that has been. Once: taken out there later, they stay out.
   */
  private goOnWithPlayers(): void {
    const connection = this.connection;
    if (!connection || !this.settings()?.playersPending) return;
    // Its areas are still to be chosen: before that there is nothing to play on.
    if (this.suppliesRooms() && !this.zones().some((zone) => zone.homeAssistantArea)) return;
    this.goingOn = true;
    playersStep(connection, this.serverId(), this.entryId)
      .then(async (step) => {
        if (step === 'install' || step === 'add') await this.takePlayersStep(step);
        else if (step === 'added') await this.setPending(false);
      })
      .catch((err: unknown) => {
        this.log.warn('could not make the rooms players there', { message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.goingOn = false;
      });
  }

  private async setPending(pending: boolean): Promise<void> {
    if ((this.settings()?.playersPending === true) === pending) return;
    await this.deps.config.updateConfig((cfg) => {
      if (!cfg.system.homeAssistant) return;
      if (pending) cfg.system.homeAssistant.playersPending = true;
      else delete cfg.system.homeAssistant.playersPending;
    });
  }

  private suppliesRooms(): boolean {
    return roomOwner(this.deps.config.getConfig()) === 'homeassistant';
  }

  /** Each room's player there goes to the area the room is; a room from elsewhere, to the one of its name. */
  private placeSoon(): void {
    if (this.placing) clearTimeout(this.placing);
    this.placing = setTimeout(() => {
      this.placing = null;
      const connection = this.connection;
      if (!connection) return;
      const plain = (name: string): string => name.trim().toLowerCase();
      const areas = new Map(
        this.zones().flatMap((zone) => {
          const area = this.areas.find((one) => one.id === zone.homeAssistantArea) ?? this.areas.find((one) => plain(one.name) === plain(zone.name));
          return area ? [[zone.id, area.id]] : [];
        }),
      );
      placePlayers(connection, this.serverId(), areas)
        .then((placed) => {
          if (placed > 0) this.log.info('players put in their areas there', { placed });
        })
        .catch((err: unknown) => this.log.warn('could not put the players in their areas', { message: err instanceof Error ? err.message : String(err) }));
    }, PLACE_MS);
    this.placing.unref();
  }

  private forgetPlayers(): void {
    this.restarting = false;
    this.entryId = null;
  }

  private serverId(): string {
    return normalizeMacId(this.deps.config.getConfig().system.audioserver.macId) ?? '';
  }

  private settings(): HomeAssistantConfig | undefined {
    return this.deps.config.getConfig().system?.homeAssistant;
  }

  private zones(): ZoneConfig[] {
    return this.deps.config.getConfig().zones ?? [];
  }

  private hangUp(): void {
    this.turn += 1;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (this.placing) clearTimeout(this.placing);
    this.placing = null;
    this.connection?.close();
    this.connection = null;
  }

  private async connect(): Promise<void> {
    this.hangUp();
    const turn = this.turn;
    const settings = this.settings();
    if (!settings?.enabled) return;
    let opened: HomeAssistantConnection | null = null;
    try {
      opened = await HomeAssistantConnection.open(settings.url, settings.token, () => {
        if (turn === this.turn) this.lost(new HomeAssistantError('unreachable', 'the connection was lost'));
      });
      const connection = opened;
      const read = async (): Promise<void> => {
        const areas = await connection.areas();
        if (turn !== this.turn) return;
        this.areas = areas;
        await this.followNames();
      };
      const [name] = await Promise.all([
        connection.name(),
        connection.onAreasChanged(() => {
          read().catch((err: unknown) => this.log.warn('could not read the areas', { message: String(err) }));
        }),
        connection.onDeviceMade(() => this.placeSoon()),
      ]);
      const areas = await connection.areas();
      if (turn !== this.turn) {
        connection.close();
        return;
      }
      this.areas = areas;
      this.connection = connection;
      this.problem = null;
      this.retryMs = RETRY_MIN_MS;
      if (name && name !== settings.name) {
        await this.deps.config.updateConfig((cfg) => {
          if (cfg.system.homeAssistant) cfg.system.homeAssistant.name = name;
        });
      }
      await this.followNames();
      this.log.info('connected', { url: settings.url, areas: areas.length });
      this.placeSoon();
      this.restarting = false;
      this.goOnWithPlayers();
    } catch (err) {
      if (turn === this.turn) this.lost(err);
      opened?.close();
    }
  }

  private lost(err: unknown): void {
    const problem = err instanceof HomeAssistantError ? err.problem : 'unreachable';
    // Said once per problem: a house assistant that is off for a night is one line, not a thousand.
    if (this.connection || this.problem !== problem) {
      this.log.warn('not connected', { problem, message: err instanceof Error ? err.message : String(err) });
    }
    this.hangUp();
    this.problem = problem;
    // A token that was taken back stays refused; only signing in again helps.
    if (problem === 'signed-out') return;
    this.retry = setTimeout(() => void this.connect(), this.retryMs);
    this.retry.unref();
    this.retryMs = Math.min(this.retryMs * 2, this.restarting ? RETRY_RESTART_MS : RETRY_MAX_MS);
  }

  private async followNames(): Promise<void> {
    if (!this.suppliesRooms()) return;
    const names = new Map(this.areas.map((area) => [area.id, area.name]));
    const renamed = this.zones().flatMap((zone) => {
      const name = zone.homeAssistantArea ? names.get(zone.homeAssistantArea) : undefined;
      return name && name !== zone.name ? [{ id: zone.id, name }] : [];
    });
    if (renamed.length === 0) return;
    await this.deps.config.updateConfig((cfg) => {
      for (const { id, name } of renamed) {
        const zone = cfg.zones?.find((entry) => entry.id === id);
        if (zone) zone.name = name;
      }
    });
    for (const { id, name } of renamed) this.deps.zones.renameZone(id, name);
  }
}
