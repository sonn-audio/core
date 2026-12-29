import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { BeolinkLineInService } from '@/adapters/inputs/linein/beolinkLineInService';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { Route } from '@/adapters/http/adminApi/routeTypes';

export type BeolinkHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  beolinkLineInService: Pick<BeolinkLineInService, 'sources'>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * Whether B&O products are offered as speakers: `GET /beolink/status` and `POST /beolink/config`.
 * It only decides what is offered. A room that plays on one goes on when it is switched off.
 * `GET /beolink/sources`: the sources of the products that can be a line-in.
 */
export function buildBeolinkRoutes(deps: BeolinkHandlerDeps): Route[] {
  const status = (res: ServerResponse): void => deps.sendJson(res, 200, { enabled: deps.configPort.getConfig().beolink?.enabled === true });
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
        const body = (await deps.readJsonBody(req, res)) as { enabled?: unknown } | null;
        if (res.writableEnded) return;
        const enabled = body?.enabled;
        if (typeof enabled !== 'boolean') {
          deps.sendJson(res, 400, { error: 'invalid-beolink-payload' });
          return;
        }
        await deps.configPort.updateConfig((cfg) => {
          cfg.beolink = { ...cfg.beolink, enabled };
        });
        deps.log.info('beolink updated', { enabled });
        status(res);
      },
    },
  ];
}
