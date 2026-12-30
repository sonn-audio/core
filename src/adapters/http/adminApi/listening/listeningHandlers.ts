import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import type { ListeningLog } from '@/application/listening/listeningLog';
import type { ConfigPort } from '@/ports/ConfigPort';

export type ListeningHandlerDeps = {
  configPort: ConfigPort;
  listeningLog?: ListeningLog;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * Whether the server keeps what the house listens to, and throwing it away.
 *
 * The figures themselves are on the public API (`GET /api/v1/listening`). Switching it off keeps what
 * is there; `DELETE` empties it, on or off.
 */
export function buildListeningRoutes(deps: ListeningHandlerDeps): Route[] {
  const enabled = (): boolean => deps.configPort.getConfig()?.listening?.enabled !== false;
  return [
    {
      method: 'GET',
      pattern: /^\/listening$/,
      handler: (_req, res) => deps.sendJson(res, 200, { enabled: enabled() }),
    },
    {
      method: 'POST',
      pattern: /^\/listening$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { enabled?: unknown } | null;
        if (res.writableEnded) {
          return;
        }
        const wanted = body?.enabled;
        if (typeof wanted !== 'boolean') {
          deps.sendJson(res, 400, { error: 'invalid-listening-payload' });
          return;
        }
        await deps.configPort.updateConfig((cfg) => {
          cfg.listening = { ...cfg.listening, enabled: wanted };
        });
        deps.sendJson(res, 200, { enabled: enabled() });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/listening$/,
      handler: (_req, res) => {
        deps.listeningLog?.clear();
        deps.sendJson(res, 200, { enabled: enabled() });
      },
    },
  ];
}
