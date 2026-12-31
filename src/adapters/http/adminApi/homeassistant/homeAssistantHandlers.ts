import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HomeAssistantService } from '@/adapters/homeassistant/homeAssistantService';
import { answers, HomeAssistantError } from '@/adapters/homeassistant/homeAssistantClient';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import type { ConfigPort } from '@/ports/ConfigPort';

export type HomeAssistantHandlerDeps = {
  configPort: ConfigPort;
  /** Absent when the runtime was built without it; the routes then answer 501. */
  homeAssistant?: Pick<HomeAssistantService, 'status' | 'beginSignIn' | 'finishSignIn' | 'chooseAreas' | 'disconnect' | 'players' | 'takePlayersStep' | 'supplyRooms'>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * The integration with Home Assistant, for the admin.
 *
 *  - `GET /homeassistant` how it stands, those on the network, its areas and the rooms they are.
 *  - `POST /homeassistant/connect` `{url, returnTo, rooms?}` begins the sign-in: the address to go to.
 *    With `rooms` false its areas are not to be the rooms.
 *  - `POST /homeassistant/finish` `{code, state}` what the browser came back with.
 *  - `POST /homeassistant/rooms` `{areas}` the areas that are rooms, all of them.
 *  - `GET /homeassistant/players` how far the rooms are from being media players there.
 *  - `POST /homeassistant/players` `{step}` takes that step: `install`, `restart` (of Home Assistant) or `add`.
 *  - `POST /homeassistant/supplies` `{rooms}` whether its areas are the rooms, once connected.
 *  - `DELETE /homeassistant` leaves it; the rooms stay.
 *
 * The access token is in none of the answers.
 */
export function buildHomeAssistantRoutes(deps: HomeAssistantHandlerDeps): Route[] {
  const { homeAssistant, sendJson } = deps;
  if (!homeAssistant) {
    return [{ pattern: /^\/homeassistant(\/.*)?$/, handler: (_req, res) => sendJson(res, 501, { error: 'home-assistant-not-supported' }) }];
  }
  const loxone = (): boolean => deps.configPort.getConfig().system?.audioserver?.loxoneEnabled === true;
  const answerPlayers = async (res: ServerResponse, first?: () => Promise<void>): Promise<void> => {
    try {
      await first?.();
      sendJson(res, 200, await homeAssistant.players());
    } catch (err) {
      if (!(err instanceof HomeAssistantError)) throw err;
      sendJson(res, 502, { error: `home-assistant-${err.problem}` });
    }
  };
  return [
    { method: 'GET', pattern: /^\/homeassistant$/, handler: (_req, res) => sendJson(res, 200, homeAssistant.status()) },
    {
      method: 'POST',
      pattern: /^\/homeassistant\/connect$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { url?: unknown; returnTo?: unknown; rooms?: unknown } | null;
        if (res.writableEnded) return;
        const rooms = body?.rooms !== false;
        // One at a time: with the Miniserver deciding which rooms there are, Home Assistant cannot.
        if (rooms && loxone()) return sendJson(res, 409, { error: 'loxone-managed' });
        const authorize =
          typeof body?.url === 'string' && typeof body.returnTo === 'string' ? homeAssistant.beginSignIn(body.url, body.returnTo, rooms) : null;
        if (!authorize) return sendJson(res, 400, { error: 'invalid-home-assistant-url' });
        if (!(await answers(new URL(authorize).origin))) return sendJson(res, 502, { error: 'home-assistant-unreachable' });
        sendJson(res, 200, { authorize });
      },
    },
    {
      method: 'POST',
      pattern: /^\/homeassistant\/finish$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { code?: unknown; state?: unknown } | null;
        if (res.writableEnded) return;
        if (typeof body?.code !== 'string' || typeof body.state !== 'string') {
          return sendJson(res, 400, { error: 'invalid-home-assistant-sign-in' });
        }
        try {
          await homeAssistant.finishSignIn(body.code, body.state);
        } catch (err) {
          if (!(err instanceof HomeAssistantError)) throw err;
          return sendJson(res, 502, { error: `home-assistant-${err.problem}` });
        }
        sendJson(res, 200, homeAssistant.status());
      },
    },
    {
      method: 'POST',
      pattern: /^\/homeassistant\/rooms$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { areas?: unknown } | null;
        if (res.writableEnded) return;
        const areas = body?.areas;
        if (!Array.isArray(areas) || !areas.every((id): id is string => typeof id === 'string')) {
          return sendJson(res, 400, { error: 'invalid-areas' });
        }
        const result = await homeAssistant.chooseAreas(areas);
        if (result !== 'ok') return sendJson(res, result === 'unknown-area' ? 400 : 409, { error: result });
        sendJson(res, 200, homeAssistant.status());
      },
    },
    {
      method: 'POST',
      pattern: /^\/homeassistant\/supplies$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { rooms?: unknown } | null;
        if (res.writableEnded) return;
        if (typeof body?.rooms !== 'boolean') return sendJson(res, 400, { error: 'invalid-rooms' });
        if (body.rooms && loxone()) return sendJson(res, 409, { error: 'loxone-managed' });
        if (!(await homeAssistant.supplyRooms(body.rooms))) return sendJson(res, 409, { error: 'not-connected' });
        sendJson(res, 200, homeAssistant.status());
      },
    },
    {
      method: 'GET',
      pattern: /^\/homeassistant\/players$/,
      handler: (_req, res) => answerPlayers(res),
    },
    {
      method: 'POST',
      pattern: /^\/homeassistant\/players$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { step?: unknown } | null;
        if (res.writableEnded) return;
        const step = body?.step;
        if (step !== 'install' && step !== 'restart' && step !== 'add') return sendJson(res, 400, { error: 'invalid-step' });
        await answerPlayers(res, () => homeAssistant.takePlayersStep(step));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/homeassistant$/,
      handler: async (_req, res) => {
        await homeAssistant.disconnect();
        sendJson(res, 204, {});
      },
    },
  ];
}
