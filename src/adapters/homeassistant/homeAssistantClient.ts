import WebSocket from 'ws';

export type HomeAssistantArea = { id: string; name: string };

/** Why Home Assistant could not be used, as the admin API names it. */
export type HomeAssistantProblem = 'unreachable' | 'refused' | 'signed-out' | 'too-old' | 'not-reached';

export class HomeAssistantError extends Error {
  /** `code` is Home Assistant's own word for a command it refused. */
  constructor(
    public readonly problem: HomeAssistantProblem,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'HomeAssistantError';
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
/** A connection that is quiet this long is asked for a sign of life. */
const PING_MS = 30_000;

type Message = { id?: number; type?: string; success?: boolean; result?: unknown; error?: { code?: string; message?: string }; event?: unknown };

function socketUrl(url: string): string {
  return `${url.replace(/^http/, 'ws')}/api/websocket`;
}

/** One signed-in connection to Home Assistant's websocket API. */
export class HomeAssistantConnection {
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Map<number, (data: { action?: string }) => void>();
  private nextId = 1;
  private pinging: NodeJS.Timeout | null = null;

  /** This server's own address on the way there. */
  public localAddress: string | undefined;

  private constructor(private readonly socket: WebSocket) {
    socket.once('upgrade', (response) => {
      this.localAddress = response.socket.localAddress?.replace(/^::ffff:/, '');
    });
  }

  /** Connects and signs in. `onClosed` is called once, when the connection is lost or closed. */
  public static open(url: string, token: string, onClosed: () => void = () => undefined): Promise<HomeAssistantConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(socketUrl(url), { handshakeTimeout: REQUEST_TIMEOUT_MS });
      const connection = new HomeAssistantConnection(socket);
      let open = false;
      const fail = (error: HomeAssistantError): void => {
        clearTimeout(timer);
        socket.terminate();
        reject(error);
      };
      const timer = setTimeout(() => fail(new HomeAssistantError('unreachable', 'no answer in time')), REQUEST_TIMEOUT_MS);
      socket.on('error', (err) => {
        if (!open) fail(new HomeAssistantError('unreachable', err.message));
      });
      socket.on('close', () => {
        connection.end();
        if (open) onClosed();
        else fail(new HomeAssistantError('unreachable', 'the connection was closed'));
      });
      socket.on('message', (raw) => {
        let message: Message;
        try {
          message = JSON.parse(String(raw)) as Message;
        } catch {
          return;
        }
        if (open) {
          connection.receive(message);
        } else if (message.type === 'auth_required') {
          socket.send(JSON.stringify({ type: 'auth', access_token: token }));
        } else if (message.type === 'auth_invalid') {
          fail(new HomeAssistantError('signed-out', 'the access token is not accepted'));
        } else if (message.type === 'auth_ok') {
          open = true;
          clearTimeout(timer);
          connection.keepAlive();
          resolve(connection);
        }
      });
    });
  }

  public command<T>(type: string, body: Record<string, unknown> = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => settle(() => reject(new HomeAssistantError('unreachable', `no answer to ${type}`))), timeoutMs);
      const settle = (done: () => void): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        done();
      };
      this.waiting.set(id, {
        resolve: (value) => settle(() => resolve(value as T)),
        reject: (error) => settle(() => reject(error)),
      });
      this.socket.send(JSON.stringify({ id, type, ...body }), (err) => {
        if (err) this.waiting.get(id)?.reject(new HomeAssistantError('unreachable', err.message));
      });
    });
  }

  public async areas(): Promise<HomeAssistantArea[]> {
    const list = await this.command<Array<{ area_id: string; name: string }>>('config/area_registry/list');
    return list.map((area) => ({ id: area.area_id, name: area.name }));
  }

  public async name(): Promise<string | undefined> {
    return (await this.command<{ location_name?: string }>('get_config')).location_name;
  }

  public onAreasChanged(changed: () => void): Promise<void> {
    return this.onEvent('area_registry_updated', changed);
  }

  /** A device was made there: a room of this server that came may be among them. */
  public onDeviceMade(made: () => void): Promise<void> {
    return this.onEvent('device_registry_updated', (data) => {
      if (data.action === 'create') made();
    });
  }

  private async onEvent(type: string, listener: (data: { action?: string }) => void): Promise<void> {
    this.listeners.set(this.nextId, listener);
    await this.command('subscribe_events', { event_type: type });
  }

  public close(): void {
    this.socket.close();
  }

  private receive(message: Message): void {
    if (message.id === undefined) return;
    if (message.type === 'event') {
      this.listeners.get(message.id)?.((message.event as { data?: { action?: string } } | undefined)?.data ?? {});
      return;
    }
    const waiting = this.waiting.get(message.id);
    if (message.type === 'pong' || message.success === true) waiting?.resolve(message.result);
    else waiting?.reject(new HomeAssistantError('refused', message.error?.message ?? 'refused', message.error?.code));
  }

  private keepAlive(): void {
    this.pinging = setInterval(() => {
      this.command('ping').catch(() => this.socket.terminate());
    }, PING_MS);
    this.pinging.unref();
  }

  private end(): void {
    if (this.pinging) clearInterval(this.pinging);
    for (const { reject } of [...this.waiting.values()]) {
      reject(new HomeAssistantError('unreachable', 'the connection was closed'));
    }
  }
}

async function post(url: string, form: Record<string, string>): Promise<Response> {
  try {
    return await fetch(url, { method: 'POST', body: new URLSearchParams(form), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new HomeAssistantError('unreachable', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Trades the code of a sign-in for an access token that stays, made in the name of `clientName` so
 * its owner finds it in their Home Assistant profile and can take it back there. The short session
 * the sign-in itself made is ended.
 */
export async function lastingToken(url: string, code: string, clientId: string, clientName: string): Promise<string> {
  const answer = await post(`${url}/auth/token`, { grant_type: 'authorization_code', code, client_id: clientId });
  const session = (await answer.json().catch(() => null)) as { access_token?: string; refresh_token?: string } | null;
  if (!answer.ok || !session?.access_token) {
    throw new HomeAssistantError('refused', `the sign-in was not accepted (${answer.status})`);
  }
  const connection = await HomeAssistantConnection.open(url, session.access_token);
  let token: string;
  try {
    token = await connection.command<string>('auth/long_lived_access_token', { client_name: clientName, lifespan: 3650 });
  } finally {
    connection.close();
  }
  if (session.refresh_token) {
    await post(`${url}/auth/revoke`, { token: session.refresh_token }).catch(() => undefined);
  }
  return token;
}

/** Whether Home Assistant answers there: asked before the browser is sent to it, which would strand on an error page. */
export async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/auth/providers`, { signal: AbortSignal.timeout(5_000) });
    // The ways to sign in, by name; turned away before that (no user yet, not from here), it is still one.
    const body: unknown = await response.json();
    return Array.isArray(body) || (typeof body === 'object' && body !== null && ('providers' in body || 'code' in body || 'message' in body));
  } catch {
    return false;
  }
}
