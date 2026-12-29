import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BeolinkNetwork } from '@/adapters/outputs/beolink/beolinkNetwork';
import { BEOLINK_QUEUE_PATH } from '@/adapters/outputs/beolink/beolinkQueue';

const ADDRESS = new RegExp(`^${BEOLINK_QUEUE_PATH}(\\d+)/([^/]+)\\.mp3$`);

/**
 * Where a product goes for an item of the queue we put in it. It gets no audio there: the room plays the item, and
 * the product is asked back. Until then its request stays open, as without an answer it goes on to the next item.
 */
export class BeolinkQueueRoute {
  constructor(private readonly network: Pick<BeolinkNetwork, 'choosing' | 'choose'>) {}

  public matches(pathname: string): boolean {
    return pathname.startsWith(BEOLINK_QUEUE_PATH);
  }

  public async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const [, zone, item] = ADDRESS.exec(pathname) ?? [];
    let id: string | null = null;
    try {
      id = item ? decodeURIComponent(item) : null;
    } catch {
      // Not one of ours.
    }
    if (id && req.method === 'HEAD') {
      this.network.choosing(Number(zone));
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end();
      return;
    }
    const isBack = id && req.method === 'GET' ? await this.network.choose(Number(zone), id) : false;
    if (isBack) res.destroy();
    else res.writeHead(404).end();
  }
}
