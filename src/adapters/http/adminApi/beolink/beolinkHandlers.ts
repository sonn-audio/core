import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { BeolinkLineInService } from '@/adapters/inputs/linein/beolinkLineInService';
import type { BeolinkInputService } from '@/adapters/inputs/beolink/beolinkInputService';
import type { BeolinkSharedSources } from '@/adapters/inputs/beolink/beolinkSharedSources';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { Route } from '@/adapters/http/adminApi/routeTypes';

export type BeolinkHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  beolinkLineInService: Pick<BeolinkLineInService, 'sources'>;
  beolinkSharedSources: Pick<BeolinkSharedSources, 'sync'>;
  beolinkInputService: Pick<BeolinkInputService, 'sourceManager'>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * `GET /beolink/status` and `POST /beolink/config`, each part by itself:
 * - `enabled`: whether B&O products are offered as speakers. A room that plays on one goes on when it is off.
 * - `sources`: whether the line-ins and the radio are shared with those products.
 * Its answer also has `sourceManager`: the room that is one, or was refused that as the ports for it are taken.
 * `GET /beolink/sources`: the sources of the products that can be a line-in.
 */
export function buildBeolinkRoutes(deps: BeolinkHandlerDeps): Route[] {
  const status = (res: ServerResponse): void => {
    const { enabled, sources } = deps.configPort.getConfig().beolink ?? {};
    deps.sendJson(res, 200, { enabled: enabled === true, sources: sources === true, sourceManager: deps.beolinkInputService.sourceManager() });
  };
  return [
    { method: 'GET', pattern: /^\/beolink\/status$/, handler: (_req, res) => status(res) },
    {
      method: 'GET',
      pattern: /^\/beolink\/sources$/,
      handler: async (_req, res) => {
        try {
          deps.sendJson(res, 200, { sources: await deps.beolinkLineInService.sources() });
        } catch (err) {
          deps.log.warn('beolink sources not found', { err });
          deps.sendJson(res, 500, { error: 'beolink-sources-failed' });
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/beolink\/config$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { enabled?: unknown; sources?: unknown } | null;
        if (res.writableEnded) return;
        const { enabled, sources } = body ?? {};
        const isFlag = (value: unknown): value is boolean | undefined => value === undefined || typeof value === 'boolean';
        if (!isFlag(enabled) || !isFlag(sources) || (enabled === undefined && sources === undefined)) {
          deps.sendJson(res, 400, { error: 'invalid-beolink-payload' });
          return;
        }
        await deps.configPort.updateConfig((cfg) => {
          cfg.beolink = { ...cfg.beolink, ...(enabled === undefined ? {} : { enabled }), ...(sources === undefined ? {} : { sources }) };
        });
        deps.log.info('beolink updated', { enabled, sources });
        deps.beolinkSharedSources.sync();
        status(res);
      },
    },
  ];
}
