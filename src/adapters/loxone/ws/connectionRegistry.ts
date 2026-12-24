import type { connection as WebSocketConnection } from 'websocket';
import { createLogger } from '@/shared/logging/logger';
import { plainAddress } from '@/application/playback/outsideListeners';

/**
 * The two ends that speak the Loxone protocol to this server: the Miniserver on its own port, and
 * the apps (and anything else following the event stream) on the shared one.
 */
export type LoxoneClientKind = 'miniserver' | 'app';

export type LoxoneClient = { kind: LoxoneClientKind; address?: string; since: number };

export class ConnectionRegistry {
  private readonly log = createLogger('LoxoneHttp', 'WS');
  /** Each open connection with who it is and the moment it was made, in epoch milliseconds. */
  private readonly connections = new Map<WebSocketConnection, { kind: LoxoneClientKind; since: number }>();

  public registerConnection(connection: WebSocketConnection, kind: LoxoneClientKind = 'app'): void {
    if (!this.connections.has(connection)) {
      this.connections.set(connection, { kind, since: Date.now() });
    }
    this.log.debug('ws connected', { total: this.connections.size });
  }

  public unregisterConnection(connection: WebSocketConnection): void {
    if (this.connections.delete(connection)) {
      this.log.debug('ws disconnected', { total: this.connections.size });
    }
  }

  public broadcastMessage(payload: string): void {
    for (const connection of this.connections.keys()) {
      if (!connection.connected) {
        continue;
      }
      try {
        connection.sendUTF(payload);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn('failed to broadcast message', { message });
      }
    }
  }

  /** Who is connected now: what it is, its address and since when, the longest connected first. */
  public list(): LoxoneClient[] {
    return [...this.connections.entries()]
      .filter(([connection]) => connection.connected)
      .map(([connection, entry]) => ({ ...entry, address: plainAddress(connection.remoteAddress) }))
      .sort((a, b) => a.since - b.since);
  }

  public get size(): number {
    return this.connections.size;
  }
}
