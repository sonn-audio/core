import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { BrowsableService } from '@/ports/ContentTypes';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import { JELLYFIN_ACCESS_PATH } from '@/adapters/jellyfin/jellyfinApi';
import { SubsonicAuthenticator } from '@/adapters/subsonic/subsonicAuthenticator';
import { buildBaseUrl } from '@/shared/streamUrl';
import { resolveCoverHost } from '@/shared/utils/net';

export type JellyfinAccessHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  listBrowsableServices: (providers?: string[] | null) => BrowsableService[];
  httpPort: number;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * The switch for apps made for Jellyfin: `GET /jellyfin-access/status` and
 * `POST /jellyfin-access/config`. It takes effect at once, since the API reads the config per
 * request. Accounts are those of `/users`.
 */
export function buildJellyfinAccessRoutes(deps: JellyfinAccessHandlerDeps): Route[] {
  return [
    { method: 'GET', pattern: /^\/jellyfin-access\/status$/, handler: (_req, res) => sendStatus(res, deps) },
    { method: 'POST', pattern: /^\/jellyfin-access\/config$/, handler: (req, res) => update(req, res, deps) },
  ];
}

function sendStatus(res: ServerResponse, deps: JellyfinAccessHandlerDeps): void {
  const { content, system } = deps.configPort.getConfig();
  const auth = new SubsonicAuthenticator(deps.configPort).availability();
  const host = resolveCoverHost(system.audioserver.ip);
  deps.sendJson(res, 200, {
    enabled: content.jellyfinAccess?.enabled === true,
    /** True when at least one account can sign in. */
    configured: auth.local || auth.loxone,
    /** What to type into the app as the server's address. */
    url: `${buildBaseUrl({ host, port: deps.httpPort })}${JELLYFIN_ACCESS_PATH}`,
    providers: content.jellyfinAccess?.providers ?? null,
  });
}

async function update(req: IncomingMessage, res: ServerResponse, deps: JellyfinAccessHandlerDeps): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as { enabled?: unknown; providers?: unknown } | null;
  if (res.writableEnded) {
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    deps.sendJson(res, 400, { error: 'invalid-jellyfin-access-payload' });
    return;
  }
  const auth = new SubsonicAuthenticator(deps.configPort).availability();
  if (body.enabled === true && !auth.local && !auth.loxone) {
    deps.sendJson(res, 400, {
      error: 'no-usable-credentials',
      message: 'Create a user (POST /users) first: this server has no Miniserver to authenticate against',
    });
    return;
  }
  const { providers } = body;
  if (providers !== undefined && providers !== null) {
    const known = new Set(deps.listBrowsableServices().map((service) => service.provider));
    if (!Array.isArray(providers) || providers.some((provider) => !known.has(provider as string))) {
      deps.sendJson(res, 400, { error: 'unknown-provider' });
      return;
    }
  }

  await deps.configPort.updateConfig((cfg) => {
    const target = { ...(cfg.content.jellyfinAccess ?? {}) };
    if (typeof body.enabled === 'boolean') {
      target.enabled = body.enabled;
    }
    if (Array.isArray(providers) && providers.length) {
      target.providers = [...new Set(providers as string[])];
    } else if (providers !== undefined) {
      // None chosen means no restriction, as it does for the Subsonic API.
      delete target.providers;
    }
    cfg.content.jellyfinAccess = target;
  });
  deps.log.info('jellyfin access updated', { enabled: deps.configPort.getConfig().content.jellyfinAccess?.enabled === true });
  sendStatus(res, deps);
}
