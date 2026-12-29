import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { Route } from '@/adapters/http/adminApi/routeTypes';

export type BeolinkHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  /** Brings the rooms in the B&O app in line with the setting. */
  syncApp?: () => Promise<void>;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * `GET /beolink/status` and `POST /beolink/config`, with one or both of:
 * - `enabled`, whether B&O products are offered as speakers. It only decides what is offered: a room that
 *   plays on one goes on when it is switched off.
 * - `app`, whether the rooms are in the B&O app.
 */
export function buildBeolinkRoutes(deps: BeolinkHandlerDeps): Route[] {
  const status = (res: ServerResponse): void => {
    const { enabled, app } = deps.configPort.getConfig().beolink ?? {};
    deps.sendJson(res, 200, { enabled: enabled === true, app: app === true });
  };
  return [
    { method: 'GET', pattern: /^\/beolink\/status$/, handler: (_req, res) => status(res) },
    {
      method: 'POST',
      pattern: /^\/beolink\/config$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { enabled?: unknown; app?: unknown } | null;
        if (res.writableEnded) return;
        const { enabled, app } = body ?? {};
        const isSwitch = (value: unknown): value is boolean | undefined => value === undefined || typeof value === 'boolean';
        if (!isSwitch(enabled) || !isSwitch(app) || (enabled === undefined && app === undefined)) {
          deps.sendJson(res, 400, { error: 'invalid-beolink-payload' });
          return;
        }
        await deps.configPort.updateConfig((cfg) => {
          cfg.beolink = { ...cfg.beolink, ...(enabled === undefined ? {} : { enabled }), ...(app === undefined ? {} : { app }) };
        });
        deps.log.info('beolink updated', { enabled, app });
        if (app !== undefined) await deps.syncApp?.();
        status(res);
      },
    },
  ];
}
