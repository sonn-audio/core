import type { DeckNews } from '@/application/inputs/lineInDeckService';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import { defaultLocalIp } from '@/shared/utils/net';
import type { ConfigPort } from '@/ports/ConfigPort';
import type {
  SonnClientComponentConfig,
  SonnClientDeviceConfig,
  SonnClientPlayerConfig,
  SonnClientSourceConfig,
  ZoneConfig,
} from '@/domain/config/types';
import { bluetoothClientId } from '@/domain/inputs/bluetoothIdentity';
import type { BluetoothNowPlaying } from '@/adapters/inputs/bluetooth/bluetoothInputService';
import { sendspinCore } from '@sonn-audio/node-sendspin';

/**
 * The management API for devices running Sonn Client.
 *
 * Audio between those devices and this server is plain Sendspin and stays that way. This is
 * everything the protocol has no message for: which sound card to open, what the room is called,
 * which zone a Beoremote drives. The device reports what hardware it has, this replies with what it
 * should be, and the reply to *every* request is the full desired state — so a change made in the
 * admin UI takes effect one poll later without this server having to reach back into the device.
 *
 * Ungated, like `/api/linein`: a speaker has no admin session, and the payloads are its own hardware
 * inventory. The auth-gated read/write surface for the UI lives under `/admin/api/sonnclients`.
 */

type DeviceInventoryEntry = {
  id: string;
  name?: string;
  channels?: number;
  sample_rates?: number[];
  is_default?: boolean;
};

type RegisterPayload = {
  device_id?: string;
  agent?: string;
  version?: string;
  hostname?: string;
  ip?: string;
  mac?: string;
  model?: string;
  os?: string;
  arch?: string;
  outputs?: DeviceInventoryEntry[];
  inputs?: DeviceInventoryEntry[];
  capabilities?: {
    codecs?: string[];
    max_players?: number;
    features?: string[];
  };
  components?: Array<{ name?: string; version?: string | null; state?: string }>;
  /**
   * Every audioserver this device found, this one included.
   *
   * It announces itself to all of them, so this is how each one knows whether it is the only
   * candidate. Alone, it takes the device on; one of several, it waits to be picked — see
   * {@link SonnClientApiHandler.handleRegister}. Absent from older clients, which only ever
   * announced to one server and are treated as that case.
   */
  servers?: Array<{ name?: string; url?: string }>;
  /**
   * The server this device has been claimed by, when that is not us.
   *
   * A device says goodbye rather than leaving a stale entry behind: whoever is not chosen drops it
   * on the spot. Cores do not talk to each other, and the device is the one thing that speaks to
   * all of them.
   */
  claimed_by?: string;
  /**
   * The server this device believes runs it.
   *
   * Not the same as {@link claimed_by}, which says "I have been given away". This says "somebody
   * already has me", and it is what stops a server adopting a device during another server's
   * restart: for that minute it really is the only one answering, and nothing else can tell that
   * minute apart from a house with one server.
   */
  attached_to?: string;
};

type StatusPayload = {
  state?: string;
  version?: string;
  uptime_s?: number;
  players?: unknown[];
  sources?: unknown[];
  outputs?: DeviceInventoryEntry[];
  inputs?: DeviceInventoryEntry[];
  components?: Array<{ name?: string; version?: string | null; state?: string }>;
  pairing?: unknown;
  beoremote?: unknown;
  /** What the device's radio is doing: visible, paired phones, what is connected and playing. */
  bluetooth?: unknown;
};

/**
 * Where this server is told which Sendspin key belongs to which of its client ids.
 *
 * `alias` null takes the name away again.
 */
export type SendspinAliasSink = {
  setClientAlias(sendspinId: string, alias: string | null): void;
};

/** A Sendspin id on the encrypted transport: a 32-byte public key in base64url. */
const SENDSPIN_KEY_ID = /^[A-Za-z0-9_-]{43}$/;

/** Where a phone's now-playing is handed on, so the zone can show what is playing. */
export type BluetoothNowPlayingSink = {
  updateNowPlaying(deviceId: string, playing: BluetoothNowPlaying | null | undefined): void;
};

/** Where the player behind a line-in says what it does, for the rooms that listen to it. */
export type LineInDeckSink = {
  hear(inputId: string, news: DeckNews | null): void;
};

type Registration = {
  deviceId: string;
  agent?: string;
  version?: string;
  hostname?: string;
  ip?: string;
  mac?: string;
  model?: string;
  os?: string;
  arch?: string;
  outputs: DeviceInventoryEntry[];
  inputs: DeviceInventoryEntry[];
  capabilities: NonNullable<RegisterPayload['capabilities']>;
  components: NonNullable<RegisterPayload['components']>;
  /** The audioservers this device can see, itself included. See {@link RegisterPayload.servers}. */
  servers: NonNullable<RegisterPayload['servers']>;
  registeredAt: number;
};

type StatusSnapshot = {
  payload: StatusPayload;
  receivedAt: number;
};

type QueuedCommand = {
  command: string;
  args: string[];
};

/** The last log a device handed over, and when. See {@link SonnClientApiHandler.handleLogs}. */
type DeviceLogs = {
  lines: string[];
  receivedAt: number;
};

/**
 * What a device may hand over in one go. It keeps a few hundred lines and is asked for two hundred,
 * so these are a ceiling on a mistake rather than a limit anyone should meet.
 */
const MAX_LOG_LINES = 1000;
const MAX_LOG_LINE_CHARS = 2000;

/** A device is offline once it has missed a few polls; the client polls every 5s by default. */
const STATUS_STALE_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 60_000;
/**
 * How often a device is asked while it is providing an input a room is listening to.
 *
 * The floor the client accepts, because this is the window a button press waits in.
 */
const ACTIVE_INPUT_POLL_INTERVAL_MS = 1_000;
/** Sendspin lives on the gateway's own port, at this path. */
const SENDSPIN_PATH = '/sendspin';

export type SonnClientAdminView = {
  deviceId: string;
  online: boolean;
  /**
   * Whether this server is the one running the device.
   *
   * False for a device that found several servers and has not been given to one yet: it is showing
   * on every one of their screens, waiting for somebody to say which. It has no settings here until
   * it is claimed — see {@link SonnClientApiHandler.claim}.
   */
  claimed: boolean;
  config: SonnClientDeviceConfig | null;
  registration: Registration | null;
  status: StatusPayload | null;
  statusReceivedAt: string | null;
  queuedCommands: QueuedCommand[];
};

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function toDeckNews(value: unknown): DeckNews | null {
  const { state, disc, track, position } = (value ?? {}) as Record<string, unknown>;
  if (state !== 'playing' && state !== 'paused' && state !== 'stopped') return null;
  const count = (entry: unknown): number | undefined => (Number.isInteger(entry) && (entry as number) > 0 ? (entry as number) : undefined);
  const at = asNumber(position);
  return {
    state,
    ...(count(disc) ? { disc: count(disc) } : {}),
    ...(count(track) ? { track: count(track) } : {}),
    ...(at !== undefined && at >= 0 ? { position: at } : {}),
  };
}

/** What this handler needs of the line-in registry: what is waiting, and what is in use. */
export type LineInCommandSource = {
  takeCommands: (inputId: string) => Array<{ command: string; args: string[] }>;
  isActive: (inputId: string) => boolean;
};

/** Catalogue name under which the client's own build is published. */
export const CLIENT_COMPONENT = 'sonn-client';

export class SonnClientApiHandler {
  private readonly log = createLogger('Http', 'SonnClients');
  /** Last registration per device. In memory: it is a description of hardware, not a setting. */
  private readonly registrations = new Map<string, Registration>();
  private readonly statusByDevice = new Map<string, StatusSnapshot>();
  /** Commands waiting for their device's next poll, oldest first. */
  private readonly commandQueues = new Map<string, QueuedCommand[]>();
  /**
   * The last log each device sent, kept only in memory.
   *
   * On purpose: it is a snapshot someone asked for while looking at a screen, not a record. Writing
   * it to disk would turn a diagnostic into a thing to manage — rotation, size, what happens to it
   * when the device is removed — for something that is stale minutes after it is read.
   */
  private readonly logsByDevice = new Map<string, DeviceLogs>();
  /**
   * Devices somebody has just claimed here, until they say they have heard it.
   *
   * A device names the server it believes runs it, and that normally decides: a server it does not
   * name leaves it alone, however alone that server looks. Somebody pressing Claim is the exception
   * — it is the one moment a person outranks the device — and it stays the exception only until the
   * device answers with our name, which is the same poll.
   */
  private readonly pendingClaims = new Set<string>();

  constructor(
    private readonly configPort: ConfigPort,
    /** Gateway port, for the fallback when a request arrives without a Host header. */
    private readonly httpPort: number,
    /**
     * Where transport commands for a line-in are waiting.
     *
     * The source role carries no command at all — that surface was never in the protocol — so a
     * BeoSound told to skip a track is told over this management channel instead, on the poll the
     * device is making anyway.
     */
    private readonly lineInActivation?: LineInCommandSource,
    /**
     * Where a phone's now-playing goes.
     *
     * It rides the status poll rather than the audio stream because it is the phone's, not the
     * stream's: AVRCP keeps answering while the music is paused, which is exactly when someone looks
     * at the screen to see what stopped.
     */
    private readonly bluetoothInput?: BluetoothNowPlayingSink,
    /**
     * Where the Sendspin server learns which key is which client.
     *
     * A current device connects encrypted, under a key of its own making, while zones and line-ins
     * point at the client ids handed out here. The device reports the key next to each id on its
     * poll, and this is what joins the two.
     */
    private readonly aliases: SendspinAliasSink = sendspinCore,
    private readonly decks?: LineInDeckSink,
  ) {
    // Before the first speaker reconnects: after a restart they dial the Sendspin port at once,
    // well ahead of their next poll, and one that arrives unrecognised is a silent room.
    try {
      this.restoreSendspinAliases();
    } catch (error) {
      this.log.warn('sonn client sendspin ids could not be restored', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  public matches(pathname: string): boolean {
    return pathname.startsWith('/api/sonnclients');
  }

  public async handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const normalized = this.normalizePath(pathname);
    if (!normalized) {
      this.sendJson(res, 404, { error: 'not-found' });
      return;
    }

    if (normalized === '/api/sonnclients') {
      if (req.method !== 'GET') {
        this.sendJson(res, 405, { error: 'method-not-allowed' });
        return;
      }
      this.sendJson(res, 200, { devices: this.listForAdmin() });
      return;
    }

    if (normalized === '/api/sonnclients/register') {
      if (req.method !== 'POST') {
        this.sendJson(res, 405, { error: 'method-not-allowed' });
        return;
      }
      await this.handleRegister(req, res);
      return;
    }

    const logsMatch = normalized.match(/^\/api\/sonnclients\/([^/]+)\/logs$/);
    if (logsMatch) {
      if (req.method !== 'POST') {
        this.sendJson(res, 405, { error: 'method-not-allowed' });
        return;
      }
      await this.handleLogs(req, res, decodeURIComponent(logsMatch[1] ?? '').trim());
      return;
    }

    const statusMatch = normalized.match(/^\/api\/sonnclients\/([^/]+)\/status$/);
    if (statusMatch) {
      if (req.method !== 'POST') {
        this.sendJson(res, 405, { error: 'method-not-allowed' });
        return;
      }
      await this.handleStatus(req, res, decodeURIComponent(statusMatch[1] ?? '').trim());
      return;
    }

    this.sendJson(res, 404, { error: 'not-found' });
  }

  // -------------------------------------------------------------- device-facing

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await this.readJsonBody(req)) as RegisterPayload | null;
    const deviceId = (body?.device_id ?? '').trim();
    if (!deviceId) {
      this.sendJson(res, 400, { error: 'missing-device-id' });
      return;
    }

    const registration: Registration = {
      deviceId,
      agent: body?.agent,
      version: body?.version,
      hostname: body?.hostname,
      ip: body?.ip,
      mac: body?.mac,
      model: body?.model,
      os: body?.os,
      arch: body?.arch,
      outputs: Array.isArray(body?.outputs) ? body!.outputs! : [],
      inputs: Array.isArray(body?.inputs) ? body!.inputs! : [],
      capabilities: body?.capabilities ?? {},
      components: Array.isArray(body?.components) ? body!.components! : [],
      // Kept so the screen can say what else this speaker can see, which is the whole reason it
      // may be sitting here unclaimed.
      servers: Array.isArray(body?.servers) ? body!.servers! : [],
      registeredAt: Date.now(),
    };
    this.registrations.set(deviceId, registration);

    const known = this.findDeviceConfig(deviceId) !== null;
    this.log.info('sonn client registered', {
      deviceId,
      hostname: registration.hostname,
      model: registration.model,
      outputs: registration.outputs.length,
      inputs: registration.inputs.length,
      configured: known,
    });

    // Somebody else has it. Let go rather than keep an entry nobody will ever look at again: the
    // device announces itself to every server it finds, so this is the only moment we hear that it
    // has been given to one of them.
    const claimedBy = (body?.claimed_by ?? '').trim();
    if (claimedBy && !this.isSelf(claimedBy, req)) {
      if (known) {
        this.log.info('sonn client claimed elsewhere', { deviceId, server: claimedBy });
        await this.forget(deviceId);
      }
      this.sendJson(res, 200, { claimed: false, released: true });
      return;
    }

    // Alone with this device, or already its server: take it on, which is what writing it into the
    // config means. With several servers in earshot the choice is a person's to make, so it is kept
    // in memory and offered on every one of their screens until one of them claims it.
    //
    // "Alone" is only ever a claim to adopt on. A device that says another server runs it is not
    // ours to take, however alone we look — that server is restarting, or off for the evening, and
    // the device will go back to it. Claiming it here is a button somebody presses, and after that
    // this server knows it and the first branch above answers.
    const attachedTo = (body?.attached_to ?? '').trim();
    const namesUs = attachedTo ? this.isSelf(attachedTo, req) : false;
    const attachedElsewhere = Boolean(attachedTo) && !namesUs;
    // Somebody pressed Claim here. That outranks what the device believes, exactly once: it is how a
    // device is moved, and how a stale entry on a server that adopted one by accident is corrected.
    const claimedByHand = this.pendingClaims.has(deviceId);
    if (namesUs || claimedByHand) {
      this.pendingClaims.delete(deviceId);
    }
    // Ours when the device says so, when a person just said so, or when nothing else has it and we
    // are the only server it can see. Knowing it from an earlier adoption is deliberately not
    // enough: that is the entry a server keeps after taking a device during another's restart, and
    // it is what made a speaker drift away and stay away.
    const alone = (body?.servers?.length ?? 1) <= 1 && !attachedElsewhere;
    if (namesUs || claimedByHand || (known && !attachedElsewhere) || alone) {
      await this.rememberDevice(registration);
      this.sendJson(res, 200, {
        ...this.buildDesiredState(deviceId, req),
        claimed: true,
        claimed_at: this.claimedAt(deviceId),
        // Said out loud when a person did it. A device does not leave the server it belongs to
        // because another one says it should — that is how it drifted away during a restart — but
        // somebody pressing Claim is exactly the case where it must.
        claimed_by_hand: claimedByHand ? true : undefined,
      });
      return;
    }

    this.log.info('sonn client waiting to be claimed', {
      deviceId,
      servers: body?.servers?.length,
      // Named when it is the reason we did not take it on, so a device that never appears here is
      // explainable from this line alone.
      attachedTo: attachedElsewhere ? body?.attached_to : undefined,
    });
    this.sendJson(res, 200, { claimed: false });
  }

  /**
   * Whether a url names this server.
   *
   * Compared on host and port rather than as text: a device reaches a server by whatever address it
   * discovered, and this handler sees the one the request came in on. Anything unparseable is not
   * us, which errs towards keeping a device rather than dropping it.
   */
  private isSelf(url: string, req: IncomingMessage): boolean {
    try {
      const theirs = new URL(url);
      const host = (req.headers.host ?? '').trim();
      if (!host) {
        return false;
      }
      const ours = new URL(`http://${host}`);
      const port = (value: URL): string => value.port || (value.protocol === 'https:' ? '443' : '80');
      return theirs.hostname === ours.hostname && port(theirs) === port(ours);
    } catch {
      return false;
    }
  }

  /**
   * When this server last heard from the device it has claimed.
   *
   * Sent so a device that two servers both believe is theirs — which only happens to installations
   * from before any of this — can pick the one that has actually been talking to it. A server it
   * left months ago answers with a date months old.
   */
  private claimedAt(deviceId: string): string | undefined {
    return this.findDeviceConfig(deviceId)?.lastSeen;
  }

  /**
   * A device handing over its log, because someone pressed the button that asked for it.
   *
   * Kept for exactly one reader: the screen that asked. Each batch replaces the last, so what is
   * held is one snapshot per device rather than a growing record — see {@link logsByDevice}.
   */
  private async handleLogs(
    req: IncomingMessage,
    res: ServerResponse,
    deviceId: string,
  ): Promise<void> {
    if (!deviceId || !this.isKnown(deviceId)) {
      this.sendJson(res, 404, { error: 'device-not-found' });
      return;
    }
    const body = (await this.readJsonBody(req)) as { lines?: unknown } | null;
    const raw = Array.isArray(body?.lines) ? body.lines : null;
    if (!raw) {
      this.sendJson(res, 400, { error: 'missing-lines' });
      return;
    }
    // Trimmed rather than refused: a batch that is longer or wider than expected is still worth
    // reading, and rejecting it would leave whoever pressed the button with nothing at all.
    const lines = raw
      .slice(-MAX_LOG_LINES)
      .map((line) => (typeof line === 'string' ? line : String(line)).slice(0, MAX_LOG_LINE_CHARS));
    this.logsByDevice.set(deviceId, { lines, receivedAt: Date.now() });
    this.log.debug('sonn client log received', { deviceId, lines: lines.length });
    this.sendJson(res, 200, { ok: true });
  }

  private async handleStatus(
    req: IncomingMessage,
    res: ServerResponse,
    deviceId: string,
  ): Promise<void> {
    if (!deviceId) {
      this.sendJson(res, 400, { error: 'missing-device-id' });
      return;
    }
    const body = await this.readJsonBody(req);
    if (!body || typeof body !== 'object') {
      this.sendJson(res, 400, { error: 'invalid-body' });
      return;
    }
    const payload = body as StatusPayload;
    this.statusByDevice.set(deviceId, { payload, receivedAt: Date.now() });
    this.publishBluetoothNowPlaying(deviceId, payload);
    this.publishDecks(deviceId, payload);
    await this.noteSendspinIds(deviceId, payload);

    // The card lists only arrive when they changed, so an absent list means "as before" — keep the
    // one we have rather than replacing it with nothing.
    const registration = this.registrations.get(deviceId);
    if (!registration) {
      // This server knows what hardware a device has because the device told it, and it keeps that
      // in memory: it describes a box, not a setting, and it is rebuilt whenever the box registers.
      // A restart therefore leaves a device that is happily polling but whose sound cards this end
      // has never heard of — so it is asked to introduce itself again, and does on its next poll.
      this.sendJson(res, 409, { error: 'unknown-device', register: true });
      return;
    }
    {
      if (Array.isArray(payload.outputs)) {
        registration.outputs = payload.outputs;
      }
      if (Array.isArray(payload.inputs)) {
        registration.inputs = payload.inputs;
      }
      if (Array.isArray(payload.components)) {
        registration.components = payload.components;
      }
      if (payload.version) {
        registration.version = payload.version;
      }
    }

    this.log.spam('sonn client status', {
      deviceId,
      state: payload.state,
      players: Array.isArray(payload.players) ? payload.players.length : 0,
      sources: Array.isArray(payload.sources) ? payload.sources.length : 0,
    });
    this.sendJson(res, 200, this.buildDesiredState(deviceId, req, { takeCommands: true }));
  }

  /**
   * The server's desired state for one device.
   *
   * Everything is derived from config on the spot rather than cached: it is a handful of objects,
   * and a cache would be one more thing that can disagree with what the UI just saved.
   */
  private buildDesiredState(
    deviceId: string,
    req: IncomingMessage,
    options: { takeCommands?: boolean } = {},
  ): Record<string, unknown> {
    const device = this.findDeviceConfig(deviceId);
    const section = this.configPort.getConfig().sonnClients ?? {};
    const enabled = device?.enabled !== false;
    // What this box is called, falling back to the hostname it registered under. The client hands
    // this to every speaker that has no name of its own, and a speaker's name is what the output
    // picker on the Zones screen offers — so leaving it empty is how `sonn-beosound9000-a01ec20a`
    // ended up in a dropdown meant to say "the Pi in the study".
    const deviceName = device?.name?.trim() || device?.hostname?.trim() || undefined;

    return {
      device_name: deviceName,
      // Absent while the device is disabled: the client keeps polling and plays nothing, which is
      // exactly what "parked" should look like from the device's side.
      sendspin_url: enabled ? this.resolveSendspinUrl(req) : undefined,
      poll_interval_ms: this.resolvePollInterval(section.pollIntervalMs, device),
      players: enabled
        ? (device?.players ?? []).map((player) => this.mapPlayer(player, deviceName))
        : [],
      sources: enabled
        ? (device?.sources ?? []).map((source) => this.mapSource(source, deviceName))
        : [],
      beoremote: this.mapBeoremote(device),
      bluetooth: this.mapBluetooth(device),
      components: this.mapComponents(device, deviceId),
      commands: options.takeCommands ? this.takeCommands(deviceId) : [],
      // Transport for the gear on an input — start it, skip a track, pick a disc. Taken on the same
      // poll rather than pushed, because the device has no inbound channel for this: the protocol
      // has no source command at all, and that is what makes this a management concern.
      source_commands:
        enabled && options.takeCommands ? this.takeSourceCommands(device) : [],
    };
  }

  private mapPlayer(
    player: SonnClientPlayerConfig,
    deviceName: string | undefined,
  ): Record<string, unknown> {
    return {
      client_id: player.clientId,
      /**
       * The name this speaker announces itself under — the label the Zones output picker offers.
       *
       * Resolved here rather than left to the client's own fallback: the client only rebuilds a
       * speaker when something in its restart key changes, and the device name is not part of that
       * key. So a box that was renamed went on announcing whatever it announced when it started,
       * which for an unnamed one was the raw client id.
       */
      name: player.name ?? deviceName,
      output: player.output,
      enabled: player.enabled !== false,
      codecs: player.codecs,
      sample_rate: player.sampleRate,
      bit_depth: player.bitDepth,
      channels: player.channels,
      static_delay_ms: player.delayMs,
      volume: player.volume,
      muted: player.muted,
      buffer_ms: player.bufferMs,
      required_lead_time_ms: player.requiredLeadTimeMs,
      volume_hook: player.volumeHook,
      volume_control: player.volumeControl,
      mixer_element: player.mixerElement,
      mixer_mapped: player.mixerMapped,
    };
  }

  /**
   * One input, as the device should capture it.
   *
   * The format and the silence thresholds come from the line-in this source feeds, not from the
   * device entry. Both used to carry them, which meant the screen where you set them — the line-in,
   * where you are thinking about *this input* — wrote numbers nobody read, while the device quietly
   * ran on its own defaults. The same fact in two places is a bug waiting for someone to notice the
   * sample rate is not the one they typed.
   */
  private mapSource(
    source: SonnClientSourceConfig,
    deviceName: string | undefined,
  ): Record<string, unknown> {
    const lineIn = this.lineInFor(source.clientId);
    const input = lineIn?.source ?? null;
    const pick = <T>(fromInput: T | undefined, fromDevice: T | undefined): T | undefined =>
      fromInput ?? fromDevice;

    return {
      client_id: source.clientId,
      /**
       * The name this input announces itself under, which is what the line-in picker offers and
       * what a log line names.
       *
       * Nothing is typed per input any more: the line-in it feeds is already named by the person
       * who made it, and the box it sits in is named too, so asking for a third name was asking
       * the same question a third time. The client falls back to the bare client id, which is
       * nobody's idea of a turntable — hence the chain here.
       */
      name: source.name ?? lineIn?.name?.trim() ?? deviceName,
      input: source.input,
      enabled: source.enabled !== false,
      codec: pick(asString(input?.codec), source.codec),
      sample_rate: pick(asNumber(input?.sample_rate), source.sampleRate),
      bit_depth: pick(asNumber(input?.bit_depth), source.bitDepth),
      channels: pick(asNumber(input?.channels), source.channels),
      frame_ms: source.frameMs,
      threshold_db: pick(asNumber(input?.vad_threshold_db), source.thresholdDb),
      hold_ms: pick(asNumber(input?.vad_hold_ms), source.holdMs),
      controls: source.controls,
      control_hook: source.controlHook,
      always_on: source.alwaysOn,
    };
  }

  /**
   * Transport commands waiting for the inputs this device provides.
   *
   * Drained here, which is what acknowledges delivery: the queue exists because the alternative —
   * dropping a button press because the device was mid-poll — is the failure people notice.
   */
  private takeSourceCommands(
    device: SonnClientDeviceConfig | null,
  ): Array<Record<string, unknown>> {
    if (!this.lineInActivation || !device?.sources?.length) {
      return [];
    }
    const taken: Array<Record<string, unknown>> = [];
    for (const source of device.sources) {
      const input = this.lineInIdFor(source.clientId);
      if (!input) continue;
      for (const queued of this.lineInActivation.takeCommands(input)) {
        taken.push({
          client_id: source.clientId,
          command: queued.command,
          args: queued.args,
        });
      }
    }
    return taken;
  }

  /**
   * How long this device should wait before asking again.
   *
   * Faster while it provides an input a room is listening to, because that is when a button press
   * is waiting on the next poll: five seconds between "next" and the track changing is the
   * difference between a remote that works and one nobody uses. Back to the ordinary interval as
   * soon as the room moves on — there is nothing to be quick about then.
   */
  private pollIntervalFor(device: SonnClientDeviceConfig | null): number | null {
    if (!this.lineInActivation) return null;
    for (const source of device?.sources ?? []) {
      const input = this.lineInIdFor(source.clientId);
      if (input && this.lineInActivation.isActive(input)) {
        return ACTIVE_INPUT_POLL_INTERVAL_MS;
      }
    }
    return null;
  }

  /** The line-in id this Sendspin source provides audio for, if any. */
  private lineInIdFor(clientId: string): string | null {
    const inputs = this.configPort.getConfig().inputs?.lineIn?.inputs ?? [];
    for (const entry of inputs) {
      const source = (entry as { id?: string; source?: Record<string, unknown> }).source;
      const id = (entry as { id?: string }).id;
      if (!source || source.type !== 'sendspin' || typeof id !== 'string') continue;
      const client = (source.clientId ?? source.client_id) as string | undefined;
      if (typeof client === 'string' && client.trim() === clientId) {
        return id;
      }
    }
    return null;
  }

  /** The line-in whose audio this Sendspin source provides, if any. */
  private lineInFor(clientId: string): { name?: string; source: Record<string, unknown> } | null {
    const inputs = this.configPort.getConfig().inputs?.lineIn?.inputs ?? [];
    for (const entry of inputs) {
      const record = entry as { name?: string; source?: Record<string, unknown> };
      const source = record.source;
      if (!source || source.type !== 'sendspin') continue;
      const id = (source.clientId ?? source.client_id) as string | undefined;
      if (typeof id === 'string' && id.trim() === clientId) {
        return { name: record.name, source };
      }
    }
    return null;
  }

  /**
   * The remote this device runs, and the room it drives.
   *
   * The room comes from the zone that claimed this device's remote, not from the device entry:
   * which room a remote belongs to is a fact about the room. Pairing is a fact about the device and
   * stays on the device screen, which is the split the speakers already follow — one screen makes
   * the thing, the other puts it to work.
   */
  private mapBeoremote(device: SonnClientDeviceConfig | null): Record<string, unknown> | undefined {
    if (!device) return undefined;
    const config = this.configPort.getConfig();
    const zone = config.zones.find(
      (candidate) =>
        candidate.inputs?.beoremote?.enabled !== false &&
        this.deviceClaimedBy(candidate, candidate.inputs?.beoremote?.deviceId, device.deviceId),
    );
    const legacy = device.beoremote;

    // The device entry is still read for an installation configured before rooms could claim a
    // remote; nothing writes it any more.
    // A room that claimed this remote but switched it off is not driving anything.
    const claimed = zone?.inputs?.beoremote?.enabled === false ? undefined : zone?.id;
    const zoneId = claimed ?? (legacy?.enabled === true ? legacy.zoneId : undefined);
    if (typeof zoneId !== 'number') {
      return undefined;
    }
    // The room's name travels with it: the adapter carries one name, and everything a user sees --
    // the remote's product entry, the Bluetooth speaker, AirPlay, DLNA -- should be the room.
    const zoneName = zone?.name ?? config.zones.find((candidate) => candidate.id === zoneId)?.name;
    return {
      enabled: true,
      zone_id: zoneId,
      zone_name: zoneName,
      menu_poll_ms: legacy?.menuPollMs,
      volume_player: legacy?.volumePlayer,
      volume_step: zone?.inputs?.beoremote?.volumeStep ?? legacy?.volumeStep,
      // Which models the room listens to. Sent only when it is not all of them, so a device reading
      // an older room's settings hears nothing about it and keeps taking every remote.
      models: zone?.inputs?.beoremote?.models,
    };
  }

  /**
   * Bluetooth audio for the room that claimed this device's radio.
   *
   * Same split as the remote: the radio belongs to the device, the room decides whether it is used.
   * Nothing is received here — the client terminates A2DP and streams what it gets in as a source,
   * so what goes down is a switch, a name to be seen under, and how long to stay visible.
   */
  /** Only for the inputs this device has: a box cannot speak for the player of another. */
  private publishDecks(deviceId: string, payload: StatusPayload): void {
    if (!this.decks || !Array.isArray(payload.sources)) return;
    const own = new Set((this.findDeviceConfig(deviceId)?.sources ?? []).map(({ clientId }) => clientId));
    for (const entry of payload.sources) {
      const report = (entry ?? {}) as { client_id?: unknown; playing?: unknown };
      if (typeof report.client_id !== 'string' || !own.has(report.client_id)) continue;
      const input = this.lineInIdFor(report.client_id);
      if (input) this.decks.hear(input, toDeckNews(report.playing));
    }
  }

  private publishBluetoothNowPlaying(deviceId: string, payload: StatusPayload): void {
    if (!this.bluetoothInput) return;
    const bluetooth = payload.bluetooth;
    if (!bluetooth || typeof bluetooth !== 'object') return;
    const playing = (bluetooth as { now_playing?: unknown }).now_playing;
    if (playing !== null && typeof playing !== 'object') return;
    this.bluetoothInput.updateNowPlaying(deviceId, playing as BluetoothNowPlaying | null);
  }

  /**
   * The device a room falls back to for its radio and its remote.
   *
   * Nearly every room is one box: it plays through a Sonn Client, and the phone that pairs with it
   * and the remote that drives it are that same box's radio. Making someone name the device three
   * times — once as the speaker, once for Bluetooth, once for the remote — is asking them to repeat
   * an answer the room already gave. So a zone with no device named for those follows the one that
   * plays it, and naming one stays possible for the rooms that really are split across two boxes.
   */
  private deviceForZone(zone: ZoneConfig): string | undefined {
    const clientId =
      zone.output && typeof zone.output === 'object'
        ? ((zone.output as { id?: string; clientId?: string }).id === 'sendspin'
            ? (zone.output as { clientId?: string }).clientId
            : undefined)
        : undefined;
    if (!clientId) return undefined;
    const devices = this.configPort.getConfig().sonnClients?.devices ?? [];
    const owner = devices.find((device) =>
      (device.players ?? []).some((player) => player.clientId === clientId),
    );
    return owner?.deviceId;
  }

  /**
   * Whether this device is the one the room means.
   *
   * Three answers, in the order someone would give them. The room naming a device wins, because
   * that is somebody being explicit about a room split across two boxes. Otherwise a device that
   * says it *is* this room serves it. Otherwise the box that plays the room does, which covers a
   * device set up before any of this and needs no configuration at all.
   */
  private deviceClaimedBy(
    zone: ZoneConfig,
    named: string | undefined,
    deviceId: string,
  ): boolean {
    const trimmed = named?.trim();
    if (trimmed) return trimmed === deviceId;
    const devices = this.configPort.getConfig().sonnClients?.devices ?? [];
    const claimedBy = devices.find((device) => device.zoneId === zone.id)?.deviceId;
    if (claimedBy) return claimedBy === deviceId;
    return this.deviceForZone(zone) === deviceId;
  }

  private mapBluetooth(device: SonnClientDeviceConfig | null): Record<string, unknown> | undefined {
    if (!device) return undefined;
    const config = this.configPort.getConfig();
    const zone = config.zones.find(
      (candidate) =>
        candidate.inputs?.bluetooth?.enabled === true &&
        this.deviceClaimedBy(candidate, candidate.inputs?.bluetooth?.deviceId, device.deviceId),
    );
    const bluetooth = zone?.inputs?.bluetooth;
    if (!zone || bluetooth?.enabled !== true) {
      return undefined;
    }
    return {
      enabled: true,
      zone_id: zone.id,
      // The room's name is what someone looks for on their phone; the device's hostname means
      // nothing to them.
      name: bluetooth.publishName?.trim() || zone.name,
      // Named here so both ends spell it the same way: the device sends the decoded audio under
      // this id, and this end recognises it as the room's Bluetooth.
      client_id: bluetoothClientId(device.deviceId),
      discoverable_seconds: bluetooth.discoverableSeconds,
      pin: bluetooth.pin?.trim() || undefined,
      control: bluetooth.control !== false,
    };
  }

  /**
   * Components this device should have, with the artifact for *its* architecture resolved here.
   *
   * The client installs one file; picking which one is this end's job because only this end knows
   * what has been published. A component whose catalogue entry has no artifact for the device's
   * architecture is left out rather than sent without a URL — the client would refuse it anyway,
   * and refusing it here is where someone can see why.
   */
  private mapComponents(
    device: SonnClientDeviceConfig | null,
    deviceId: string,
  ): Array<Record<string, unknown>> {
    const catalogue = this.configPort.getConfig().sonnClients?.components ?? [];
    // The client itself goes to every device that has one, without being asked for: a park where
    // some speakers quietly stay behind on an old version is the thing a central version is for.
    const wanted = [...(device?.requiredComponents ?? [])];
    if (catalogue.some((entry) => entry.name === CLIENT_COMPONENT) && !wanted.includes(CLIENT_COMPONENT)) {
      wanted.push(CLIENT_COMPONENT);
    }
    if (!wanted.length) {
      return [];
    }
    const arch = this.resolveArch(deviceId);
    const resolved: Array<Record<string, unknown>> = [];

    for (const name of wanted) {
      const entry = catalogue.find((candidate) => candidate.name === name) as
        | SonnClientComponentConfig
        | undefined;
      if (!entry) {
        this.log.warn('sonn client wants a component that is not configured', { deviceId, name });
        continue;
      }
      const url = this.pickForArch(entry.urls, arch);
      const sha256 = this.pickForArch(entry.sha256, arch);
      if (!url || !sha256) {
        this.log.warn('no component artifact for this architecture', {
          deviceId,
          name,
          arch: arch ?? 'unknown',
        });
        continue;
      }
      resolved.push({ name, version: entry.version, url, sha256, enabled: true });
    }
    return resolved;
  }

  private pickForArch(
    map: Record<string, string> | undefined,
    arch: string | null,
  ): string | undefined {
    if (!map) {
      return undefined;
    }
    if (arch && map[arch]) {
      return map[arch];
    }
    return map.default;
  }

  /**
   * The device's architecture, for choosing a component artifact.
   *
   * Taken from what the client reports; older clients only sent an OS description with the
   * architecture at the end of it, so that is read as a fallback.
   */
  private resolveArch(deviceId: string): string | null {
    const registration = this.registrations.get(deviceId);
    const arch = registration?.arch?.trim();
    if (arch) {
      return arch;
    }
    const os = registration?.os?.trim();
    if (!os) {
      return null;
    }
    const known = ['aarch64', 'armv7l', 'armv7', 'arm', 'x86_64'];
    return known.find((candidate) => os.includes(candidate)) ?? null;
  }

  /**
   * WebSocket URL for the Sendspin gateway.
   *
   * Built from the request's own Host header, which is by definition an address the device just
   * reached us on — a reconstructed host:port is a guess, and on a machine with several interfaces
   * it is often the wrong one. Config and the local IP are the fallbacks, in that order.
   */
  private resolveSendspinUrl(req: IncomingMessage): string {
    const authority = (req.headers.host ?? '').trim();
    if (authority) {
      return `ws://${authority}${SENDSPIN_PATH}`;
    }
    const host = this.configPort.getConfig().system?.audioserver?.ip?.trim() || defaultLocalIp();
    return `ws://${host}:${this.httpPort}${SENDSPIN_PATH}`;
  }

  private resolvePollInterval(
    configured?: number,
    device?: SonnClientDeviceConfig | null,
  ): number {
    const active = this.pollIntervalFor(device ?? null);
    if (active !== null) {
      return active;
    }
    if (typeof configured !== 'number' || !Number.isFinite(configured)) {
      return DEFAULT_POLL_INTERVAL_MS;
    }
    return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(configured)));
  }

  // -------------------------------------------------------------- admin surface

  /** Everything the admin UI needs about every device it has ever seen or been configured with. */
  public listForAdmin(): SonnClientAdminView[] {
    const configured = this.configPort.getConfig().sonnClients?.devices ?? [];
    const ids = new Set<string>([
      ...configured.map((device) => device.deviceId),
      ...this.registrations.keys(),
    ]);
    return [...ids]
      .sort((a, b) => a.localeCompare(b))
      .map((deviceId) => this.viewForAdmin(deviceId));
  }

  public viewForAdmin(deviceId: string): SonnClientAdminView {
    const snapshot = this.statusByDevice.get(deviceId) ?? null;
    const receivedAt = snapshot?.receivedAt ?? 0;
    const config = this.findDeviceConfig(deviceId);
    const registration = this.registrations.get(deviceId) ?? null;
    // A device waiting to be claimed never posts a status — it has nothing to report and no
    // settings to poll for — so its repeated announcements are what says it is still there.
    const heardAt =
      config === null && registration ? Math.max(receivedAt, registration.registeredAt) : receivedAt;
    return {
      deviceId,
      online: heardAt > 0 && Date.now() - heardAt <= STATUS_STALE_MS,
      // Being in the config is what having been claimed means: nothing else about a device is
      // written down here, so there is no second place for the two answers to disagree.
      claimed: config !== null,
      config,
      registration,
      status: snapshot?.payload ?? null,
      statusReceivedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
      queuedCommands: [...(this.commandQueues.get(deviceId) ?? [])],
    };
  }

  /**
   * Take on a device that was waiting to be picked.
   *
   * Everything else follows from it: the device is written into the config, its next announcement
   * is answered with a desired state instead of a shrug, and it says goodbye to the servers it was
   * also talking to.
   */
  public async claim(deviceId: string): Promise<boolean> {
    const registration = this.registrations.get(deviceId);
    if (!registration || this.findDeviceConfig(deviceId)) {
      return false;
    }
    // Noted as well as written: the device may still believe another server runs it, and this is
    // what tells it otherwise on its next announcement.
    this.pendingClaims.add(deviceId);
    await this.rememberDevice(registration);
    this.log.info('sonn client claimed', { deviceId });
    return true;
  }

  public isKnown(deviceId: string): boolean {
    return this.registrations.has(deviceId) || this.findDeviceConfig(deviceId) !== null;
  }

  /**
   * The last log this device handed over, if it has.
   *
   * `null` when nothing has arrived yet, which is what the screen shows before the first ask and
   * after a restart — the difference between "nothing to show" and "asked and got nothing" is the
   * device's own timestamp, so it is reported rather than smoothed over.
   */
  public logsForAdmin(deviceId: string): { lines: string[]; receivedAt: string } | null {
    const stored = this.logsByDevice.get(deviceId);
    return stored
      ? { lines: stored.lines, receivedAt: new Date(stored.receivedAt).toISOString() }
      : null;
  }

  /** Queue a one-shot command for a device's next poll. */
  public queueCommand(deviceId: string, command: string, args: string[] = []): void {
    const trimmed = command.trim();
    if (!trimmed) {
      return;
    }
    const queue = this.commandQueues.get(deviceId) ?? [];
    queue.push({ command: trimmed, args });
    this.commandQueues.set(deviceId, queue);
    this.log.info('sonn client command queued', { deviceId, command: trimmed });
  }

  /** Forget a device: its config record, its registration and anything queued for it. */
  public async forget(deviceId: string): Promise<void> {
    for (const sendspinId of Object.values(this.findDeviceConfig(deviceId)?.sendspinIds ?? {})) {
      this.aliases.setClientAlias(sendspinId, null);
    }
    await this.configPort.updateConfig((config) => {
      const devices = config.sonnClients?.devices;
      if (!devices) {
        return;
      }
      config.sonnClients!.devices = devices.filter((device) => device.deviceId !== deviceId);
    });
    this.registrations.delete(deviceId);
    this.statusByDevice.delete(deviceId);
    this.commandQueues.delete(deviceId);
    this.pendingClaims.delete(deviceId);
    this.log.info('sonn client forgotten', { deviceId });
  }

  /** Client ids this device would claim, so a caller can check them against zone assignments. */
  public clientIdsFor(deviceId: string): string[] {
    const device = this.findDeviceConfig(deviceId);
    if (!device) {
      return [];
    }
    return [
      ...(device.players ?? []).map((player) => player.clientId),
      ...(device.sources ?? []).map((source) => source.clientId),
    ].filter((clientId) => typeof clientId === 'string' && clientId.trim().length > 0);
  }

  // -------------------------------------------------------------- internals

  /** Tell the Sendspin server every key this config already knows. */
  private restoreSendspinAliases(): void {
    for (const device of this.configPort.getConfig().sonnClients?.devices ?? []) {
      for (const [clientId, sendspinId] of Object.entries(device.sendspinIds ?? {})) {
        this.aliases.setClientAlias(sendspinId, clientId);
      }
    }
  }

  /**
   * Take in the Sendspin ids a device reports for its players, its sources and its Bluetooth.
   *
   * Only for client ids that are this device's own: a box cannot name its key after another box's
   * room. An id the status leaves out keeps what was known — a player whose card is missing reports
   * nothing, and that is not the device taking its key back — while one for a client this device no
   * longer has is dropped. Written only when something changed, which is once per key.
   */
  private async noteSendspinIds(deviceId: string, payload: StatusPayload): Promise<void> {
    const device = this.findDeviceConfig(deviceId);
    if (!device) {
      return;
    }
    const own = new Set([...this.clientIdsFor(deviceId), bluetoothClientId(deviceId)]);
    const stored = device.sendspinIds ?? {};
    const next: Record<string, string> = {};
    for (const [clientId, sendspinId] of Object.entries(stored)) {
      if (own.has(clientId)) next[clientId] = sendspinId;
    }
    const take = (clientId: unknown, sendspinId: unknown): void => {
      if (typeof clientId !== 'string' || typeof sendspinId !== 'string') return;
      if (!own.has(clientId) || !SENDSPIN_KEY_ID.test(sendspinId)) return;
      next[clientId] = sendspinId;
    };
    for (const entry of [...(payload.players ?? []), ...(payload.sources ?? [])]) {
      const report = (entry ?? {}) as { client_id?: unknown; sendspin_id?: unknown };
      take(report.client_id, report.sendspin_id);
    }
    take(
      bluetoothClientId(deviceId),
      (payload.bluetooth as { sendspin_id?: unknown } | null | undefined)?.sendspin_id,
    );

    const before = Object.entries(stored);
    const after = Object.entries(next);
    const unchanged =
      before.length === after.length && after.every(([clientId, id]) => stored[clientId] === id);
    if (unchanged) {
      return;
    }
    await this.configPort.updateConfig((config) => {
      const record = config.sonnClients?.devices?.find((entry) => entry.deviceId === deviceId);
      if (!record) return;
      if (after.length > 0) {
        record.sendspinIds = next;
      } else {
        delete record.sendspinIds;
      }
    });
    // A key that is no longer anyone's loses its name first, so a key that moved from one client
    // to another ends up with the new one.
    const kept = new Set(Object.values(next));
    for (const [, sendspinId] of before) {
      if (!kept.has(sendspinId)) this.aliases.setClientAlias(sendspinId, null);
    }
    for (const [clientId, sendspinId] of after) {
      this.aliases.setClientAlias(sendspinId, clientId);
    }
    this.log.info('sonn client sendspin ids updated', { deviceId, clients: after.length });
  }

  private takeCommands(deviceId: string): QueuedCommand[] {
    const queue = this.commandQueues.get(deviceId);
    if (!queue?.length) {
      return [];
    }
    this.commandQueues.delete(deviceId);
    return queue;
  }

  private findDeviceConfig(deviceId: string): SonnClientDeviceConfig | null {
    const devices = this.configPort.getConfig().sonnClients?.devices;
    if (!Array.isArray(devices)) {
      return null;
    }
    return devices.find((device) => device.deviceId === deviceId) ?? null;
  }

  /**
   * Write the device's identity into the config, so a device that is currently off still appears in
   * the UI with the name it had.
   *
   * Only when something actually changed. A device re-registers on every reconnect, and rewriting
   * the config file for an unchanged record would turn a flapping network into disk churn.
   */
  private async rememberDevice(registration: Registration): Promise<void> {
    const existing = this.findDeviceConfig(registration.deviceId);
    const identity = {
      hostname: registration.hostname,
      ip: registration.ip,
      mac: registration.mac,
      model: registration.model,
      version: registration.version,
    };
    const unchanged =
      existing &&
      existing.hostname === identity.hostname &&
      existing.ip === identity.ip &&
      existing.mac === identity.mac &&
      existing.model === identity.model &&
      existing.version === identity.version;
    if (unchanged) {
      return;
    }

    await this.configPort.updateConfig((config) => {
      config.sonnClients = config.sonnClients ?? {};
      config.sonnClients.devices = config.sonnClients.devices ?? [];
      const devices = config.sonnClients.devices;
      const index = devices.findIndex((device) => device.deviceId === registration.deviceId);
      const existingRecord = index >= 0 ? devices[index] : undefined;
      const record: SonnClientDeviceConfig = {
        ...existingRecord,
        deviceId: registration.deviceId,
        ...identity,
        lastSeen: new Date().toISOString(),
      };
      if (index >= 0) {
        devices[index] = record;
      } else {
        devices.push(record);
      }
    });
  }

  private normalizePath(pathname: string): string | null {
    const raw = (pathname.split('?')[0] ?? '').trim();
    if (!raw.startsWith('/api/sonnclients')) {
      return null;
    }
    return raw.replace(/\/+$/, '') || '/api/sonnclients';
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown | null> {
    const chunks: Buffer[] = [];
    return new Promise((resolve) => {
      req.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body, (_key, value) => (value === undefined ? undefined : value));
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }
}
