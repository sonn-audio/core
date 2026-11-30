import { createLogger, type ComponentLogger } from '@/shared/logging/logger';
import {
  BLUOS_MAX_ACTION_PARAMS,
  isHttpUrl,
  type BluOsCommandPlan,
  type BluOsCommandRequest,
} from '@/shared/bluos/bluosCommands';
import {
  BLUOS_DEFAULT_PORT,
  BLUOS_DEFAULT_REQUEST_TIMEOUT_MS,
  BluOsAbortedError,
  BluOsRequestRefusedError,
  bluOsOrigin,
  fetchBluOsText,
} from '@/shared/bluos/bluosHttp';
import { parseBluOsXml, type BluOsXmlElement } from '@/shared/bluos/bluosXml';

/**
 * Sends planned commands to a BluOS player — and, unless told otherwise, does not.
 *
 * - `disabled` (the default): a plan that would send throws `BluOsCommandsDisabledError`.
 *   Nothing reaches the player.
 * - `dry-run`: the exact request is logged and returned, and not sent.
 * - `live`: the request is sent.
 *
 * Whatever the mode, a request is checked once more before it leaves: only the command endpoints
 * this integration uses, each with its exact parameter set and validated values, or an `/Action`
 * URL the player itself handed out. Anything else is refused locally, so a bug upstream cannot
 * turn into `/Clear`, `/reboot` or a grouping change.
 *
 * Commands go out one at a time, in order. None is retried: `/Skip` sent twice skips twice. A
 * command that timed out has an unknown outcome, and the answer to that is to read the player's
 * state again, which the status monitor does anyway.
 */

export type BluOsCommandMode = 'disabled' | 'dry-run' | 'live';

export class BluOsCommandsDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsCommandsDisabledError';
  }
}

export type BluOsCommandReply = {
  xml: string;
  /** The parsed reply, or null when it was not XML (the command was sent all the same). */
  root: BluOsXmlElement | null;
};

/** What became of one request: sent and answered, or only shown (dry run). */
export type BluOsRequestResult = { outcome: 'sent'; url: string; reply: BluOsCommandReply } | { outcome: 'dry-run'; url: string };

export type BluOsCommandResult =
  | (BluOsRequestResult & { plan: BluOsCommandPlan })
  /** The plan was a no-op or a refusal: there was nothing to send. */
  | { outcome: 'skipped'; plan: BluOsCommandPlan };

export type BluOsCommandClientOptions = {
  host: string;
  port?: number;
  mode?: BluOsCommandMode;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: ComponentLogger;
  /** Added to every log line, e.g. the zone the player is. */
  logContext?: Record<string, unknown>;
};

type ValueRule = (value: string) => boolean;

const oneOf =
  (...allowed: string[]): ValueRule =>
  (value) =>
    allowed.includes(value);
const isPercent: ValueRule = (value) => /^(\d|[1-9]\d|100)$/.test(value);
const isSeconds: ValueRule = (value) => /^(0|[1-9]\d{0,6})$/.test(value);
const isPresetId: ValueRule = (value) => /^[1-9]\d{0,3}$/.test(value);

/**
 * The command endpoints this integration uses (API 3–4, 6.2), each with the parameter sets
 * it may carry. A request matches one set exactly or is refused. Queue editing, grouping, reboot,
 * doorbell and Bluetooth settings are deliberately absent.
 */
const COMMAND_ENDPOINTS: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, ValueRule>>>>> = {
  '/Play': [{}, { seek: isSeconds }, { url: isHttpUrl }],
  '/Pause': [{}],
  '/Stop': [{}],
  '/Skip': [{}],
  '/Back': [{}],
  '/Shuffle': [{ state: oneOf('0', '1') }],
  '/Repeat': [{ state: oneOf('0', '1', '2') }],
  '/Volume': [{ level: isPercent }, { mute: oneOf('0', '1') }],
  '/Preset': [{ id: isPresetId }],
};

/** Throws `BluOsRequestRefusedError` unless the request is one this integration may send. */
export function assertCommandRequest(request: BluOsCommandRequest): void {
  const keys = Object.keys(request.params);
  if (request.origin === 'action') {
    // API 4.8: the player gives the URL. Only its documented /Action form is accepted.
    if (request.path !== '/Action' || !request.params.service || keys.length < 2 || keys.length > BLUOS_MAX_ACTION_PARAMS) {
      throw new BluOsRequestRefusedError(`not an /Action request handed out by the player: ${request.path}`);
    }
    for (const value of Object.values(request.params)) {
      if (Array.from(value).some((char) => char.charCodeAt(0) < 0x20)) {
        throw new BluOsRequestRefusedError('control characters in an /Action parameter');
      }
    }
    return;
  }
  const variants = Object.hasOwn(COMMAND_ENDPOINTS, request.path) ? COMMAND_ENDPOINTS[request.path] : undefined;
  if (!variants) {
    throw new BluOsRequestRefusedError(`${request.path} is not a command this integration sends`);
  }
  const variant = variants.find((candidate) => {
    const expected = Object.keys(candidate);
    return expected.length === keys.length && expected.every((key) => keys.includes(key));
  });
  if (!variant) {
    throw new BluOsRequestRefusedError(`parameters (${keys.join(', ') || 'none'}) are not allowed on ${request.path}`);
  }
  for (const [key, rule] of Object.entries(variant)) {
    const value = request.params[key];
    if (value === undefined || !rule(value)) {
      throw new BluOsRequestRefusedError(`invalid value for '${key}' on ${request.path}`);
    }
  }
}

/** Path and query as sent, e.g. `/Volume?level=30`. */
export function commandRequestTarget(request: BluOsCommandRequest): string {
  const query = new URLSearchParams(request.params).toString();
  return query ? `${request.path}?${query}` : request.path;
}

/** The same, fit for a log line: a URL to play is not written out (it may carry a token). */
export function describeCommandRequest(request: BluOsCommandRequest): string {
  if (request.params.url === undefined) {
    return commandRequestTarget(request);
  }
  return commandRequestTarget({ ...request, params: { ...request.params, url: '<url>' } }).replace('%3Curl%3E', '<url>');
}

export class BluOsCommandClient {
  public readonly origin: string;
  public readonly mode: BluOsCommandMode;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: ComponentLogger;
  private readonly logContext: Record<string, unknown>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: BluOsCommandClientOptions) {
    this.origin = bluOsOrigin(options.host, options.port ?? BLUOS_DEFAULT_PORT);
    this.mode = options.mode ?? 'disabled';
    if (this.mode !== 'disabled' && this.mode !== 'dry-run' && this.mode !== 'live') {
      throw new RangeError(`invalid BluOS command mode: ${String(options.mode)}`);
    }
    this.requestTimeoutMs = options.requestTimeoutMs ?? BLUOS_DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? createLogger('Transport', 'BluOS', 'Commands');
    this.logContext = options.logContext ?? {};
  }

  /**
   * Carry out a plan from `planBluOsCommand`. Resolves once the player has answered (or at once in
   * dry-run, or for a plan with nothing to send). Commands are sent strictly one after another.
   */
  public execute(plan: BluOsCommandPlan, options: { signal?: AbortSignal } = {}): Promise<BluOsCommandResult> {
    if (plan.outcome !== 'send') {
      return Promise.resolve({ outcome: 'skipped', plan });
    }
    return this.request(plan.request, { ...options, label: plan.command.kind }).then((result) => ({ ...result, plan }));
  }

  /** One planned request: checked against the allow-list, then sent, shown or refused by mode. */
  private request(request: BluOsCommandRequest, options: { signal?: AbortSignal; label?: string } = {}): Promise<BluOsRequestResult> {
    // Checked before queueing, so a refusal never waits behind another command.
    try {
      assertCommandRequest(request);
    } catch (err) {
      return Promise.reject(err);
    }
    const target = commandRequestTarget(request);
    const label = options.label ?? 'request';
    if (this.mode === 'disabled') {
      return Promise.reject(new BluOsCommandsDisabledError(`commands are disabled; not sending ${describeCommandRequest(request)}`));
    }
    if (this.mode === 'dry-run') {
      this.log.info('dry run: command not sent', { ...this.logContext, request: describeCommandRequest(request), command: label });
      return Promise.resolve({ outcome: 'dry-run', url: target });
    }
    const run = this.tail.then(() => this.send(request, target, label, options.signal));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async send(request: BluOsCommandRequest, target: string, label: string, signal?: AbortSignal): Promise<BluOsRequestResult> {
    if (signal?.aborted) {
      throw new BluOsAbortedError();
    }
    const url = new URL(target, this.origin);
    this.log.debug('sending command', { ...this.logContext, request: describeCommandRequest(request), command: label });
    const xml = await fetchBluOsText(url, { signal, timeoutMs: this.requestTimeoutMs, fetchImpl: this.fetchImpl });
    let root: BluOsXmlElement | null = null;
    try {
      root = parseBluOsXml(xml);
    } catch {
      this.log.debug('command reply is not XML', { ...this.logContext, request: describeCommandRequest(request) });
    }
    return { outcome: 'sent', url: target, reply: { xml, root } };
  }
}
