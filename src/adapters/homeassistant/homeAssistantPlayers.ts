import { HomeAssistantError, type HomeAssistantConnection } from '@/adapters/homeassistant/homeAssistantClient';

/** The integration that makes each room a media player there, and where it is downloaded from. */
const DOMAIN = 'sonn';
const REPOSITORY = 'sonn-audio/sonn-ha';

const DOWNLOAD_TIMEOUT_MS = 90_000;
/** Home Assistant checks its whole configuration before it goes down. */
const RESTART_TIMEOUT_MS = 60_000;
/** Its form looks for a server on the network first. */
const FLOW_TIMEOUT_MS = 30_000;

/**
 * How far the rooms are from being players there:
 *  - `by-hand` nothing there can install it from here.
 *  - `prepare` its Marketplace can, once its owner has read the warning there and connected GitHub.
 *    That is theirs to agree to, so it is not done from here.
 *  - `install` it can be installed.
 *  - `restart` it is installed, yet Home Assistant does not find it: only a start does it then. Seldom, as
 *    both the Marketplace and HACS have it look again after a first install.
 *  - `add` it is found, and this server is not added to it.
 *  - `added` done.
 */
export type PlayersStep = 'by-hand' | 'prepare' | 'install' | 'restart' | 'add' | 'added';

type Repository = { id: string; full_name: string; installed: boolean; can_install?: boolean; can_download?: boolean };
/** `ready` says whether something not listed yet may be added and installed. */
type Store = { name: 'marketplace' | 'hacs'; warned: boolean; ready: boolean };
type Device = { id: string; area_id: string | null; identifiers?: string[][] };
type FlowAnswer = { type?: string; flow_id?: string; reason?: string; result?: { entry_id?: string } };

/** Null when it is refused with one of these codes. */
async function orNone<T>(asked: Promise<T>, ...codes: string[]): Promise<T | null> {
  try {
    return await asked;
  } catch (err) {
    if (err instanceof HomeAssistantError && err.code && codes.includes(err.code)) return null;
    throw err;
  }
}

/** What installs integrations there: the Marketplace since 2026.12, HACS in one that is older. */
async function storeOf(connection: HomeAssistantConnection): Promise<Store | null> {
  type Info = { disabled_reason?: string | null; github_connected?: boolean; warning_accepted?: boolean };
  const market = await orNone(connection.command<Info>('marketplace/info'), 'unknown_command', 'not_loaded');
  if (market && !market.disabled_reason) {
    const warned = market.warning_accepted === true;
    return { name: 'marketplace', warned, ready: warned && market.github_connected === true };
  }
  const hacs = await orNone(connection.command<Info>('hacs/info'), 'unknown_command');
  return hacs && !hacs.disabled_reason ? { name: 'hacs', warned: true, ready: true } : null;
}

async function repositoryIn(connection: HomeAssistantConnection, store: Store): Promise<Repository | undefined> {
  const list = await connection.command<Repository[]>(`${store.name}/repositories/list`, { categories: ['integration'] });
  return list.find((entry) => entry.full_name.toLowerCase() === REPOSITORY);
}

/** `serverId` is this server's identity as the integration knows it; `entryId` the entry made from here. */
export async function playersStep(connection: HomeAssistantConnection, serverId: string, entryId: string | null): Promise<PlayersStep> {
  if (await orNone(connection.command('manifest/get', { integration: DOMAIN }), 'not_found')) {
    const entries = await connection.command<Array<{ entry_id: string }>>('config_entries/get', { domain: DOMAIN });
    if (entries.length === 0) return 'add';
    if (entries.some((entry) => entry.entry_id === entryId)) return 'added';
    // An entry does not say which server it is of, but its rooms do: another Sonn may be added there.
    const devices = await connection.command<Device[]>('config/device_registry/list');
    const ours = devices.some((device) => device.identifiers?.some(([domain, id]) => domain === DOMAIN && id?.startsWith(`${serverId}_`)));
    return ours ? 'added' : 'add';
  }
  const store = await storeOf(connection);
  if (!store) return 'by-hand';
  const listed = await repositoryIn(connection, store);
  if (listed?.installed) return 'restart';
  return store.ready || (listed && store.warned) ? 'install' : 'prepare';
}

/**
 * Puts each room's player in the area the room is. `areas` are those by room. One that has an area
 * already stays there: someone chose it. Answers how many were put somewhere.
 */
export async function placePlayers(connection: HomeAssistantConnection, serverId: string, areas: ReadonlyMap<number, string>): Promise<number> {
  const wanted = new Map([...areas].map(([zoneId, area]) => [`${serverId}_${zoneId}`, area]));
  let placed = 0;
  for (const device of await connection.command<Device[]>('config/device_registry/list')) {
    const own = device.identifiers?.find(([domain]) => domain === DOMAIN)?.[1];
    const area = own ? wanted.get(own) : undefined;
    if (!area || device.area_id) continue;
    await connection.command('config/device_registry/update', { device_id: device.id, area_id: area });
    placed += 1;
  }
  return placed;
}

export async function installPlayers(connection: HomeAssistantConnection): Promise<void> {
  const store = await storeOf(connection);
  if (!store) throw new HomeAssistantError('refused', 'nothing there can install it');
  let found = await repositoryIn(connection, store);
  if (!found) {
    await connection.command(`${store.name}/repositories/add`, { repository: REPOSITORY, category: 'integration' }, DOWNLOAD_TIMEOUT_MS);
    found = await repositoryIn(connection, store);
  }
  // HACS answers the same whether it took it or not.
  if (!found) throw new HomeAssistantError('refused', 'the repository was not taken');
  if (!(found.can_install ?? found.can_download)) throw new HomeAssistantError('too-old', 'this Home Assistant is older than the integration needs');
  await connection.command(store.name === 'marketplace' ? 'marketplace/repository/install' : 'hacs/repository/download', { repository: found.id }, DOWNLOAD_TIMEOUT_MS);
}

export async function restartHomeAssistant(connection: HomeAssistantConnection): Promise<void> {
  try {
    await connection.command('call_service', { domain: 'homeassistant', service: 'restart' }, RESTART_TIMEOUT_MS);
  } catch (err) {
    // Gone before it could answer is what was asked.
    if (!(err instanceof HomeAssistantError) || err.problem !== 'unreachable') throw err;
  }
}

/**
 * Adds this server to the integration, as its own form does. `hosts` are the addresses this server
 * may be reached at, tried in turn, as Home Assistant may stand elsewhere on the network. Answers
 * the entry that was made; null when it was there already.
 */
export async function addPlayers(url: string, token: string, hosts: string[], port: number): Promise<string | null> {
  const flows = `${url}/api/config/config_entries/flow`;
  const send = async (method: string, address: string, body?: unknown): Promise<FlowAnswer> => {
    let response: Response;
    try {
      response = await fetch(address, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(FLOW_TIMEOUT_MS),
      });
    } catch (err) {
      throw new HomeAssistantError('unreachable', err instanceof Error ? err.message : String(err));
    }
    if (!response.ok) throw new HomeAssistantError('refused', `the integration could not be added (${response.status})`);
    return (await response.json().catch(() => ({}))) as FlowAnswer;
  };
  const form = await send('POST', flows, { handler: DOMAIN });
  if (form.type !== 'form' || !form.flow_id) throw new HomeAssistantError('refused', form.reason ?? 'no form');
  for (const host of hosts) {
    const answer = await send('POST', `${flows}/${form.flow_id}`, { host, port });
    if (answer.type === 'create_entry') return answer.result?.entry_id ?? null;
    if (answer.type === 'abort') {
      if (answer.reason === 'already_configured') return null;
      throw new HomeAssistantError('refused', answer.reason ?? 'aborted');
    }
  }
  await send('DELETE', `${flows}/${form.flow_id}`).catch(() => undefined);
  throw new HomeAssistantError('not-reached', 'Home Assistant cannot reach this server');
}
