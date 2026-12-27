import assert from 'node:assert/strict';
import { test } from './testHarness';
import { BluOsStateController } from '../src/application/zones/state/BluOsStateController';
import { StateControllerManager } from '../src/application/zones/state/StateControllerManager';
import {
  isVolumeOwnedByStateController,
  resolveZoneStateControllerId,
  shouldUseStateControllerForCommand,
} from '../src/application/zones/state/authorityPolicies';
import { BLUOS_OFFLINE_TITLE } from '../src/application/zones/state/bluos/bluosZoneState';
import { BluOsOutput, BLUOS_ALERT_UNSUPPORTED, BLUOS_OUTPUT_DEFINITION } from '../src/adapters/outputs/bluos/bluosOutput';
import {
  BLUOS_NOT_FOLLOWED,
  bluOsStreamBaseUrl,
  bluOsStreamUrl,
  BluOsZonePlaybacks,
  isSonnStreamUrl,
  type BluOsZonePlayback,
} from '../src/shared/bluos/bluosOwnStream';
import { attachPlayerListeners } from '../src/application/zones/playback/playerListeners';
import { parseStatus } from '../src/shared/bluos/bluosStatus';
import { EventEmitter } from 'node:events';
import { buildZoneOutputs, OUTPUT_DEFINITIONS } from '../src/adapters/outputs/factory';
import type { OutputPorts } from '../src/adapters/outputs/outputPorts';
import { bluOsMaxVolumePercent, readBluOsOutputSettings } from '../src/domain/outputs/bluosOutputConfig';
import type { ZoneConfig } from '../src/domain/config/types';
import type { ZoneState } from '../src/domain/zones/zoneState';
import { AudioType } from '../src/domain/zones/enums';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import type { ZoneOutput } from '../src/ports/OutputsTypes';
import type { ExternalTakeover } from '../src/application/zones/state/StateController';
import {
  CAPTURED_PRESETS,
  CAPTURED_STATUS_AIRPLAY,
  CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE,
  CAPTURED_STATUS_HTTP_STREAM,
  CAPTURED_STATUS_HTTP_STREAM_URL,
  CAPTURED_STATUS_IDLE,
  CAPTURED_STATUS_RADIO_STREAM,
  CAPTURED_STATUS_SPOTIFY,
  CAPTURED_SYNCSTATUS_STANDALONE,
  DOC_STATUS_QUEUE_PAUSED,
  withElement,
  withEtag,
} from './bluosFixtures';

/** The register the controllers here make themselves known in, as bootstrap's one does. */
const PLAYBACKS = new BluOsZonePlaybacks();

// ---------------------------------------------------------------------------------------------
// A stand-in BluOS player behind the clients' fetch: it long-polls like the real one (a /Status
// with the current etag is held until something changes), answers commands the way the M10 did in
// the hardware tests, and records every request it receives.
// ---------------------------------------------------------------------------------------------

type FakePlayer = {
  fetchImpl: typeof fetch;
  /** Every request, as `path?query`. */
  requests: string[];
  /** The requests that are not /Status or /SyncStatus reads. */
  commands: () => string[];
  set: (xml: string) => void;
  current: () => string;
  /** While down, every request fails as an unreachable host does. */
  down: boolean;
  /** Answers `/Play?url=` and plays nothing (a URL it cannot fetch). */
  ignoresUrls: boolean;
  /** Answers `/Stop` and goes on playing. */
  ignoresStop: boolean;
  /** Answers `/Preset` and plays nothing. */
  ignoresPresets: boolean;
};

const READS = new Set(['/Status', '/SyncStatus', '/Presets']);
const QUEUE_STOPPED = withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'stop');

function fakePlayer(initialXml: string): FakePlayer {
  let generation = 0;
  let xml = withEtag(initialXml, 'g0');
  const waiters = new Set<() => void>();
  const requests: string[] = [];
  const player: FakePlayer = {
    requests,
    commands: () => requests.filter((request) => !READS.has(request.split('?')[0]!)),
    down: false,
    ignoresUrls: false,
    ignoresStop: false,
    ignoresPresets: false,
    current: () => xml,
    set: (next) => {
      generation += 1;
      xml = withEtag(next, `g${generation}`);
      for (const wake of waiters) wake();
      waiters.clear();
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const target = url.pathname + url.search;
      requests.push(target);
      if (player.down) {
        throw new TypeError('fetch failed');
      }
      const signal = init?.signal ?? undefined;
      if (url.pathname === '/Status') {
        const etag = url.searchParams.get('etag');
        if (etag && etag === `g${generation}`) {
          await new Promise<void>((resolve, reject) => {
            const wake = (): void => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            };
            const onAbort = (): void => {
              waiters.delete(wake);
              reject(new DOMException('aborted', 'AbortError'));
            };
            waiters.add(wake);
            signal?.addEventListener('abort', onAbort, { once: true });
          });
          if (player.down) throw new TypeError('fetch failed');
        }
        return reply(xml);
      }
      if (url.pathname === '/SyncStatus') {
        return reply(CAPTURED_SYNCSTATUS_STANDALONE);
      }
      if (url.pathname === '/Presets') {
        return reply(CAPTURED_PRESETS);
      }
      return reply(applyCommand(player, url));
    }) as typeof fetch,
  };
  return player;
}

/** `withElement`, or the element added when the reply has none (a muted player gains `muteVolume`). */
function setElement(xml: string, name: string, value: string): string {
  return new RegExp(`<${name}>`).test(xml)
    ? withElement(xml, name, value)
    : xml.replace('</status>', `<${name}>${value}</${name}></status>`);
}

function reply(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/xml' } });
}

/** What the player does with a command, as observed on a NAD M10 V3. */
function applyCommand(player: FakePlayer, url: URL): string {
  const xml = player.current();
  switch (url.pathname) {
    case '/Pause':
      player.set(withElement(xml, 'state', 'pause'));
      return '<state>pause</state>';
    case '/Play': {
      const streamUrl = url.searchParams.get('url');
      if (streamUrl !== null) {
        // The URL is played at once and reported as given, with the volume the player had.
        const volume = /<volume>(\d+)<\/volume>/.exec(xml)?.[1] ?? '31';
        if (!player.ignoresUrls)
          player.set(withElement(withElement(CAPTURED_STATUS_HTTP_STREAM, 'streamUrl', streamUrl), 'volume', volume));
        return '<state>stream</state>';
      }
      if (/<state>pause<\/state>/.test(xml)) player.set(withElement(xml, 'state', 'stream'));
      return /<state>stop<\/state>/.test(xml) ? '<state>stop</state>' : '<state>stream</state>';
    }
    case '/Preset': {
      // The player's own radio, connecting at once, with the volume it had.
      const volume = /<volume>(\d+)<\/volume>/.exec(xml)?.[1] ?? '31';
      if (!player.ignoresPresets) player.set(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', volume));
      return '<state>stream</state>';
    }
    case '/Stop':
      if (player.ignoresStop) return '<state>stream</state>';
      // A stopped URL stream leaves the player showing its play queue, stopped.
      player.set(/<service>http<\/service>/.test(xml) ? QUEUE_STOPPED : withElement(xml, 'state', 'stop'));
      return '<state>stop</state>';
    case '/Volume': {
      // Answered with the whole element, as the M10 does.
      const level = url.searchParams.get('level');
      if (level !== null) {
        player.set(withElement(xml, 'volume', level));
        return `<volume db="-50" offsetDb="16" mute="0" etag="v${level}" source="">${level}</volume>`;
      }
      const was = /<volume>(\d+)<\/volume>/.exec(xml)?.[1] ?? '0';
      if (url.searchParams.get('mute') === '1') {
        player.set(setElement(setElement(setElement(xml, 'mute', '1'), 'volume', '0'), 'muteVolume', was));
        return `<volume db="-100" offsetDb="16" mute="1" muteVolume="${was}" muteDb="-50" etag="m1" source="">0</volume>`;
      }
      const back = /<muteVolume>(\d+)<\/muteVolume>/.exec(xml)?.[1] ?? was;
      player.set(setElement(setElement(xml, 'mute', '0'), 'volume', back));
      return `<volume db="-50" offsetDb="16" mute="0" etag="m0" source="">${back}</volume>`;
    }
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------------------------

type Harness = {
  controller: BluOsStateController;
  player: FakePlayer;
  patches: Array<Partial<ZoneState>>;
  takeovers: ExternalTakeover[];
  /** The zone as the patches have left it. */
  shown: () => Partial<ZoneState>;
  tick: () => void;
};

type HarnessOptions = {
  output?: Record<string, unknown>;
  /** The monitor's pacing; by default readings follow every change at once. */
  minRequestIntervalMs?: number;
  volumes?: Partial<ZoneConfig['volumes']>;
  isOwnStream?: (status: { title1: string }) => boolean;
  /** sonn's own stream, as the manager wires it: the test zone's streams on sonn's test address. */
  ownStream?: boolean;
  hasOwnSession?: () => boolean;
  ownStreamTimings?: Partial<{ playConfirmMs: number; ownCommandGraceMs: number; orphanGraceMs: number }>;
  now?: () => number;
};

const SONN = 'http://192.0.2.20:7090';
const isTestZoneStream = (url: string): boolean => isSonnStreamUrl(url, { baseUrl: SONN, musicKey: 7 });

function zoneConfig(output: Record<string, unknown>, volumes: Partial<ZoneConfig['volumes']> = {}): ZoneConfig {
  return {
    id: 7,
    name: 'Living Room',
    sourceMac: '00:00:00:00:00:07',
    output: { id: 'bluos', host: '192.0.2.10', ...output },
    volumes: { default: 25, alarm: 50, fire: 50, bell: 50, buzzer: 50, tts: 50, volstep: 5, fading: 0, maxVolume: 100, ...volumes },
  } as unknown as ZoneConfig;
}

async function startController(initialXml: string, options: HarnessOptions = {}): Promise<Harness> {
  const player = fakePlayer(initialXml);
  const patches: Array<Partial<ZoneState>> = [];
  const takeovers: ExternalTakeover[] = [];
  const order: string[] = [];
  const controller = new BluOsStateController({
    playbacks: PLAYBACKS,
    zone: zoneConfig(options.output ?? { commands: 'live' }, options.volumes),
    onStatePatch: (_zoneId, patch) => {
      order.push('patch');
      patches.push({ ...patch });
    },
    onExternalTakeover: (_zoneId, takeover) => {
      order.push('takeover');
      takeovers.push(takeover);
    },
    ownership: options.isOwnStream ? { isOwnStream: options.isOwnStream } : undefined,
    ownStreamUrl: options.ownStream ? isTestZoneStream : undefined,
    hasOwnSession: options.hasOwnSession,
    ownStreamTimings: options.ownStreamTimings,
    fetchImpl: player.fetchImpl,
    monitor: { minRequestIntervalMs: options.minRequestIntervalMs ?? 0, backoff: { initialMs: 5, maxMs: 20, factor: 2, jitterMs: 0 } },
    // Ticks by hand: each test decides when time passes.
    tickIntervalMs: 3_600_000,
    firstReadingTimeoutMs: 1_000,
    now: options.now,
  });
  await controller.start();
  return {
    controller,
    player,
    patches,
    takeovers,
    shown: () => Object.assign({}, ...patches),
    tick: () => (controller as unknown as { tick: () => void }).tick(),
  };
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Lets queued commands go out and their replies come back. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

const AIRPLAY_PAUSED = withElement(CAPTURED_STATUS_AIRPLAY, 'state', 'pause');

// --- State ------------------------------------------------------------------------------------

test('bluos zone: shows what the player plays, and sends it nothing at start', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    const shown = h.shown();
    assert.equal(shown.mode, 'play');
    assert.equal(shown.title, "Some Artist - Some Title 'Edit'");
    assert.equal(shown.audiotype, AudioType.AirPlay);
    assert.equal(shown.sourceName, 'AirPlay');
    assert.equal(shown.volume, 49);
    assert.equal(shown.muted, false);
    assert.equal(shown.duration, 412);
    assert.equal(shown.coverurl, 'http://192.0.2.10:11000/var/data/airplay/images/p01_0000000000000000.jpg');
    assert.equal(shown.audiopath, '');
    // Start-up is reading only: no volume, no play, nothing replayed.
    assert.deepEqual(h.player.commands(), []);
    assert.ok(h.player.requests.every((request) => request.startsWith('/Status') || request.startsWith('/SyncStatus')));
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: idle, radio and a muted player are shown as sonn shows its own zones', async () => {
  const h = await startController(CAPTURED_STATUS_IDLE);
  try {
    assert.equal(h.shown().mode, 'stop');
    assert.equal(h.shown().title, '');
    assert.equal(h.shown().coverurl, '');
    assert.equal(h.shown().sourceName, '00:00:00:00:00:07');

    h.player.set(CAPTURED_STATUS_RADIO_STREAM);
    await until(() => h.shown().audiotype === AudioType.Radio);
    assert.equal(h.shown().mode, 'play');
    assert.equal(h.shown().title, 'RFM - Le Meilleur De La Musique');
    assert.equal(h.shown().sourceName, 'Radio');
    assert.equal(h.shown().duration, 0);

    h.player.set(withElement(withElement(CAPTURED_STATUS_RADIO_STREAM, 'mute', '1'), 'volume', '0'));
    await until(() => h.shown().muted === true);
    assert.equal(h.shown().volume, 0);
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: Spotify Connect (captured) is shown with its track, album, length and artwork', async () => {
  const h = await startController(CAPTURED_STATUS_SPOTIFY);
  try {
    const shown = h.shown();
    assert.equal(shown.mode, 'play');
    assert.equal(shown.audiotype, AudioType.Spotify);
    assert.equal(shown.title, 'Some Title');
    assert.equal(shown.artist, 'Some Artist');
    assert.equal(shown.album, 'Some Album');
    assert.equal(shown.duration, 142);
    assert.equal(shown.volume, 22);
    assert.equal(shown.coverurl, 'https://i.scdn.co/image/0000000000000000000000000000000000000000');
    assert.equal(shown.audiopath, '');
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: every tick puts the zone back to what the player reports', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    const before = h.patches.length;
    h.tick();
    h.tick();
    assert.equal(h.patches.length, before + 2);
    const last = h.patches[h.patches.length - 1]!;
    // Complete, so that a title written elsewhere (a refused favourite) does not stay.
    assert.equal(last.title, "Some Artist - Some Title 'Edit'");
    assert.equal(last.mode, 'play');
    assert.equal(last.volume, 49);
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

// The Loxone app 17.1.1 works out again whether a tile shows its zone playing only on an audio
// event that differs from the last. What the player counts no position of (a live
// programme over AirPlay, the first reading of a radio) the zone counts itself, so its events differ
// from one second to the next. The fixture is a radio, to cover a stream; the zone store sets a
// radio's time to 0 later on, whatever the controller sends.
test('bluos zone: a playback the player counts nothing of is counted from its start, every tick', async () => {
  let clock = 1_000_000;
  const radio = withElement(CAPTURED_STATUS_RADIO_STREAM, 'secs', '0');
  const h = await startController(radio, { now: () => clock });
  try {
    assert.equal(h.shown().mode, 'play');
    assert.equal(h.shown().time, 0);
    clock += 5_000;
    h.tick();
    assert.equal(h.shown().time, 5);
    clock += 1_000;
    h.tick();
    assert.equal(h.shown().time, 6, 'each tick sends a time of its own');

    // A volume step is no new start (the zone once counted from the last reading instead).
    h.player.set(withElement(radio, 'volume', '35'));
    await until(() => h.shown().volume === 35);
    assert.equal(h.shown().time, 6);
    clock += 3_000;
    h.tick();
    assert.equal(h.shown().time, 9);

    // Another station starts again from zero.
    const other = withElement(withElement(radio, 'title1', 'Other Station'), 'streamUrl', 'Airable:radio:other');
    h.player.set(other);
    await until(() => h.shown().title === 'Other Station');
    assert.equal(h.shown().time, 0);
    clock += 2_000;
    h.tick();
    assert.equal(h.shown().time, 2);

    // Paused, the zone shows what the player says; played again, it counts from the new start.
    h.player.set(withElement(other, 'state', 'pause'));
    await until(() => h.shown().mode === 'pause');
    assert.equal(h.shown().time, 0);
    clock += 10_000;
    h.player.set(other);
    await until(() => h.shown().mode === 'play');
    assert.equal(h.shown().time, 0);

    // Once the player counts, its own position is what the zone shows.
    h.player.set(withElement(other, 'secs', '120'));
    await until(() => h.shown().time === 120);
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: the gap between two AirPlay tracks is held back, then shown when it lasts', async () => {
  let clock = 1_000_000;
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { now: () => clock });
  try {
    h.player.set(CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE);
    await until(() => h.patches.length >= 2);
    await settle();
    // Still the track that was playing, not "paused" with a blank title.
    assert.equal(h.shown().mode, 'play');
    assert.equal(h.shown().title, "Some Artist - Some Title 'Edit'");

    clock += 14_000;
    h.tick();
    assert.equal(h.shown().mode, 'play');

    clock += 2_000;
    h.tick();
    assert.equal(h.shown().mode, 'pause');
    assert.equal(h.shown().title, '');
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone: sonn's play started over the player's own radio holds the zone for sonn until its hand-over", async () => {
  let clock = 1_000_000;
  let own = false;
  const h = await startController(CAPTURED_STATUS_RADIO_STREAM, { now: () => clock, hasOwnSession: () => own });
  try {
    const radioTitle = h.shown().title;
    assert.ok(radioTitle);
    // sonn is asked to play (Spotify, seen live): the player plays its radio until sonn's stream
    // reaches it. Its radio must not come back over what sonn starts.
    own = true;
    const before = h.patches.length;
    h.tick();
    clock += 1_000;
    h.tick();
    const held = h.patches.slice(before);
    assert.ok(held.length >= 2);
    assert.ok(held.every((patch) => !('title' in patch) && !('station' in patch) && !('mode' in patch)), 'only the room level');

    // No hand-over within the hold: the player's own source is shown again.
    clock += 10_000;
    h.tick();
    assert.equal(h.patches.at(-1)?.title, radioTitle);

    // That session ends and another one starts: held again.
    own = false;
    h.tick();
    assert.equal(h.patches.at(-1)?.title, radioTitle);
    own = true;
    const again = h.patches.length;
    h.tick();
    assert.ok(!('title' in (h.patches[again] ?? {})));
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone: a session of sonn's that starts while the player is on sonn's stream holds nothing later", async () => {
  let clock = 1_000_000;
  let onSonnStream = true;
  const h = await startController(CAPTURED_STATUS_RADIO_STREAM, {
    now: () => clock,
    hasOwnSession: () => true,
    isOwnStream: () => onSonnStream,
  });
  try {
    h.tick();
    assert.ok(!('title' in (h.patches.at(-1) ?? {})), "sonn's own stream: sonn's metadata");
    // The player then shows a radio of its own: shown at once, not held as a hand-over.
    onSonnStream = false;
    clock += 1_000;
    h.tick();
    assert.ok('title' in (h.patches.at(-1) ?? {}));
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: a player that stops answering is shown unavailable; commands are taken and never replayed', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    h.player.down = true;
    h.player.set(AIRPLAY_PAUSED); // wakes the held long poll, which then fails
    await until(() => h.shown().title === BLUOS_OFFLINE_TITLE);
    assert.equal(h.shown().mode, 'stop');
    assert.equal(h.shown().coverurl, '');

    assert.equal(h.controller.handleCommand('pause'), true);
    assert.equal(h.controller.handleCommand('volume', '+3'), true);
    assert.equal(h.controller.handleCommand('play'), true);
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: false, seek: false, shuffle: false, repeat: false });
    await settle();
    assert.deepEqual(h.player.commands(), []);

    h.player.down = false;
    await until(() => h.shown().title === "Some Artist - Some Title 'Edit'");
    assert.equal(h.shown().mode, 'pause');
    await settle();
    // Back without an etag, read again — and nothing that was asked meanwhile goes out now.
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

// --- Commands ---------------------------------------------------------------------------------

test('bluos zone: with commands disabled, nothing is sent and no control is offered', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { output: { commands: 'disabled' } });
  try {
    // Taken, so that nothing falls through to sonn's own playback, and not sent.
    assert.equal(h.controller.handleCommand('pause'), true);
    assert.equal(h.controller.handleCommand('volume', '+3'), true);
    assert.equal(h.controller.handleCommand('queueplus'), true);
    await settle();
    assert.deepEqual(h.player.commands(), []);
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: false, seek: false, shuffle: false, repeat: false });
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: dry run sends nothing either', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { output: { commands: 'dry-run' } });
  try {
    assert.equal(h.controller.handleCommand('pause'), true);
    assert.equal(h.controller.handleCommand('queueplus'), true);
    await settle();
    assert.deepEqual(h.player.commands(), []);
    // What a live zone would offer, so the dry run shows the real buttons.
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: true, seek: false, shuffle: false, repeat: false });
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): pause, then play, and the zone follows the player', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    assert.equal(h.controller.handleCommand('pause'), true);
    await until(() => h.shown().mode === 'pause');
    assert.equal(h.controller.handleCommand('play'), true);
    await until(() => h.shown().mode === 'play');
    assert.deepEqual(h.player.commands(), ['/Pause', '/Play']);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): stop and off pause the player, never /Stop', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    assert.equal(h.controller.handleCommand('stop'), true);
    await until(() => h.shown().mode === 'pause');
    assert.equal(h.controller.handleCommand('play'), true);
    await until(() => h.shown().mode === 'play');
    assert.equal(h.controller.handleCommand('off'), true);
    await until(() => h.shown().mode === 'pause');
    assert.deepEqual(h.player.commands(), ['/Pause', '/Play', '/Pause']);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): next goes through the sender; play on a stopped player is sonn's, and sends nothing", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    assert.equal(h.controller.handleCommand('queueplus'), true);
    await settle();
    assert.deepEqual(h.player.commands(), ['/Action?service=AirPlay&action=Next']);

    h.player.set(CAPTURED_STATUS_IDLE);
    await until(() => h.shown().mode === 'stop');
    // Nothing to resume on the player: sonn's queue plays there instead.
    assert.equal(h.controller.handleCommand('play'), false);
    assert.equal(h.controller.handleCommand('queueplus'), true);
    assert.equal(h.controller.handleCommand('position', '30'), true);
    await settle();
    assert.deepEqual(h.player.commands(), ['/Action?service=AirPlay&action=Next']);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): a volume step lands on the grid, stops at the maximum, and resumes a paused player', async () => {
  // Output maximum 50; zone step 5: 49 + 3 → 55 on the grid → capped to 50; then the resume.
  const h = await startController(AIRPLAY_PAUSED, { output: { commands: 'live', maxVolume: '50' } });
  try {
    assert.equal(h.controller.handleCommand('volume', '+3'), true);
    await until(() => h.player.commands().length >= 2);
    assert.deepEqual(h.player.commands(), ['/Volume?level=50', '/Play']);
    await until(() => h.shown().volume === 50 && h.shown().mode === 'play');

    // Absolute and grouped volume: capped as well, and never a resume.
    assert.equal(h.controller.handleCommand('volume_set', '90'), true);
    assert.equal(h.controller.handleCommand('volume', '100'), true);
    await settle();
    assert.deepEqual(h.player.commands(), ['/Volume?level=50', '/Play']);
    assert.equal(h.controller.handleCommand('volume', '-3'), true);
    await until(() => h.player.commands().length === 3);
    assert.equal(h.player.commands()[2], '/Volume?level=45');
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): quick volume presses chain from the player's answers, not from one reading", async () => {
  // Readings come at most once a second; here not again at all, so only the player's answers
  // to the commands can move the level the next press starts from.
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { volumes: { volstep: 1 }, minRequestIntervalMs: 3_600_000 });
  try {
    for (let press = 0; press < 3; press += 1) assert.equal(h.controller.handleCommand('volume', '+1'), true);
    await until(() => h.player.commands().length === 3);
    assert.deepEqual(h.player.commands(), ['/Volume?level=50', '/Volume?level=51', '/Volume?level=52']);

    // Down from the last answer; muted, a step starts from the level the room comes back to.
    h.controller.handleCommand('volume', '-1');
    h.controller.handleCommand('mute', 'on');
    h.controller.handleCommand('volume', '+1');
    await until(() => h.player.commands().length === 6);
    assert.deepEqual(h.player.commands().slice(3), ['/Volume?level=51', '/Volume?mute=1', '/Volume?level=52']);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): a reading newer than the last answer is what the next press starts from', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { volumes: { volstep: 1 } });
  try {
    h.controller.handleCommand('volume', '+1');
    await until(() => h.shown().volume === 50);
    // Turned down on the player itself afterwards.
    h.player.set(withElement(h.player.current(), 'volume', '30'));
    await until(() => h.shown().volume === 30);
    h.controller.handleCommand('volume', '+1');
    await until(() => h.player.commands().length === 2);
    assert.deepEqual(h.player.commands(), ['/Volume?level=50', '/Volume?level=31']);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): the zone's own maximum applies too", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { volumes: { maxVolume: 40 } });
  try {
    // The player sits at 49, set above the zone's maximum from elsewhere. A step up leaves it there
    // (up never lowers a level); a level asked for outright is capped, as sonn caps its own zones (`handleVolume`).
    assert.equal(h.controller.handleCommand('volume', '+3'), true);
    await settle();
    assert.deepEqual(h.player.commands(), []);
    assert.equal(h.controller.handleCommand('volume_set', '80'), true);
    await until(() => h.player.commands().length === 1);
    assert.deepEqual(h.player.commands(), ['/Volume?level=40']);
  } finally {
    await h.controller.stop();
  }
});

/** Every command the Loxone side and the public API send a zone, with the payloads they use. */
const ZONE_COMMANDS: ReadonlyArray<[string, string | undefined]> = [
  ['play', undefined],
  ['resume', undefined],
  ['pause', undefined],
  ['stop', undefined],
  ['off', undefined],
  ['on', undefined],
  ['position', '30'],
  ['volume', '+3'],
  ['volume', '-3'],
  ['volume', '45'],
  ['volume_set', '20'],
  ['mute', undefined],
  ['mute', 'on'],
  ['mute', 'off'],
  ['queueplus', undefined],
  ['queueminus', undefined],
  ['next', undefined],
  ['previous', undefined],
  ['shuffle', undefined],
  ['shuffle', '1'],
  ['repeat', undefined],
  ['repeat', '1'],
];

const SESSION_ENDING = [/^\/Stop/, /[?&]url=/, /inputTypeIndex/, /^\/Preset/, /^\/Clear/, /^\/Add/, /^\/Delete/, /^\/Save/];

test('bluos zone (live): no zone command ends or replaces what the player plays, end to end', async () => {
  for (const [name, xml] of [
    ['AirPlay playing', CAPTURED_STATUS_AIRPLAY],
    ['AirPlay paused', AIRPLAY_PAUSED],
    ['radio', CAPTURED_STATUS_RADIO_STREAM],
    ['queue paused', DOC_STATUS_QUEUE_PAUSED],
    ['idle', CAPTURED_STATUS_IDLE],
  ] as const) {
    for (const [command, payload] of ZONE_COMMANDS) {
      const h = await startController(xml);
      try {
        const handled = h.controller.handleCommand(command, payload);
        await settle();
        const sent = h.player.commands();
        for (const request of sent) {
          assert.ok(!SESSION_ENDING.some((pattern) => pattern.test(request)), `${name}: ${command} ${payload ?? ''} sent ${request}`);
        }
        // Nothing the player could act on falls through to sonn's own playback; 'on' is not a
        // transport command and is left to sonn, which does nothing with it. Play on an idle
        // player has nothing to resume there and is sonn's queue.
        const sonnsPlay = name === 'idle' && (command === 'play' || command === 'resume');
        assert.equal(handled, command !== 'on' && !sonnsPlay, `${name}: ${command} ${payload ?? ''}`);
      } finally {
        await h.controller.stop();
      }
    }
  }
});

test("bluos zone: sonn's own stream is handed back to sonn, and leaving it yields the zone", async () => {
  const OWN = withElement(CAPTURED_STATUS_RADIO_STREAM, 'title1', 'sonn stream');
  const h = await startController(OWN, { isOwnStream: (status) => status.title1 === 'sonn stream' });
  try {
    // sonn's playback owns its own stream's transport; volume still goes to the player.
    assert.equal(h.controller.handleCommand('pause'), false);
    assert.equal(h.controller.handleCommand('queueplus'), false);
    assert.equal(h.controller.handleCommand('volume', '+3'), true);

    const before = h.patches.length;
    h.player.set(CAPTURED_STATUS_AIRPLAY);
    await until(() => h.takeovers.length === 1);
    assert.deepEqual(h.takeovers[0], { mediaUrl: 'bluos:AirPlay', sourceName: 'AirPlay' });
    await until(() => h.patches.length > before);
    assert.equal(h.shown().title, "Some Artist - Some Title 'Edit'");

    // Only the move away from sonn's stream is a takeover.
    h.player.set(CAPTURED_STATUS_RADIO_STREAM);
    await until(() => h.shown().audiotype === AudioType.Radio);
    assert.equal(h.takeovers.length, 1);
  } finally {
    await h.controller.stop();
  }
});

const OWN_URL = CAPTURED_STATUS_HTTP_STREAM_URL;
const OWN_URL_2 = 'http://192.0.2.20:7090/streams/7/current.flac?prime=s2';
const playUrl = (url: string): string => `/Play?${new URLSearchParams({ url })}`;

function zonePlayback(): BluOsZonePlayback {
  const playback = PLAYBACKS.get(7);
  assert.ok(playback, "the controller registers the zone's playback");
  return playback;
}

test("bluos zone (live): sonn's stream is played with /Play?url=; the zone keeps sonn's metadata and the player's volume", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true, hasOwnSession: () => true });
  try {
    // Replaces what the player plays, and resolves once the player reports it.
    await zonePlayback().playStream(OWN_URL);
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL)]);
    assert.equal(h.takeovers.length, 0);

    // sonn says what plays; from the player only the level is taken.
    const before = h.patches.length;
    h.tick();
    assert.ok(h.patches.length > before);
    for (const patch of h.patches.slice(before)) {
      assert.deepEqual(Object.keys(patch).sort(), ['muted', 'volume'], JSON.stringify(patch));
    }
    assert.equal(h.shown().volume, 49);

    // Transport is sonn's playback; volume and mute go to the player, a step resumes nothing.
    assert.equal(h.controller.handleCommand('pause'), false);
    assert.equal(h.controller.handleCommand('queueplus'), false);
    assert.equal(h.controller.handleCommand('play'), false);
    assert.equal(h.controller.handleCommand('volume', '+5'), true);
    await until(() => h.player.commands().length === 2);
    assert.equal(h.player.commands()[1], '/Volume?level=55', 'on the zone grid (step 5)');

    // sonn's own transport, on its own stream; sonn's playback may stop twice, one /Stop goes out.
    await zonePlayback().pauseStream();
    await zonePlayback().resumeStream(OWN_URL);
    await Promise.all([zonePlayback().stopStream(), zonePlayback().stopStream()]);
    assert.deepEqual(h.player.commands().slice(2), ['/Pause', '/Play', '/Stop']);
    // The play queue the player shows after sonn's own stop is no takeover, and not what the zone
    // shows: the zone stays sonn's, at rest — its controls and transport are sonn's queue.
    await until(() => /<service>Deezer<\/service>/.test(h.player.current()));
    await settle();
    const atRest = h.patches.length;
    h.tick();
    for (const patch of h.patches.slice(atRest)) {
      assert.deepEqual(Object.keys(patch).sort(), ['muted', 'volume'], JSON.stringify(patch));
    }
    assert.equal(h.takeovers.length, 0);
    assert.equal(h.controller.getTransportCapabilities(), null);
    assert.equal(h.controller.handleCommand('queueplus'), false);
    assert.equal(h.controller.handleCommand('play'), false);

    // Until the player plays something of its own: the zone follows it again.
    const beforeAirPlay = h.patches.length;
    h.player.set(CAPTURED_STATUS_AIRPLAY);
    await until(() => h.patches.slice(beforeAirPlay).some((patch) => 'title' in patch));
    assert.equal(h.shown().title, "Some Artist - Some Title 'Edit'");
    assert.notEqual(h.controller.getTransportCapabilities(), null);
    assert.equal(h.controller.handleCommand('queueplus'), true);
    // ...and keeps following it when it stops: what is stopped now is the player's.
    const beforeStopped = h.patches.length;
    h.player.set(QUEUE_STOPPED);
    await until(() => h.patches.slice(beforeStopped).some((patch) => 'title' in patch));
    assert.equal(h.shown().title, 'Perfect');
  } finally {
    await h.controller.stop();
  }
  assert.equal(PLAYBACKS.get(7), null, 'unregistered on stop');
});

test("bluos zone (live): the player's presets are read and played by the player itself", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true });
  try {
    const playback = zonePlayback();
    assert.equal(playback.acceptsPlayback(), true);
    await until(() => playback.playerName() !== '');
    assert.equal(playback.playerName(), 'Living Room', "the player's own name, from /SyncStatus");
    const presets = await playback.presets();
    assert.deepEqual(
      presets.map((preset) => [preset.id, preset.name]),
      [
        [1, 'FIP'],
        [2, 'The Main Mix'],
        [5, 'RTS Couleur 3'],
      ],
    );
    assert.deepEqual(h.player.commands(), [], 'reading the presets sends nothing');

    // One request; the player plays the station itself and the zone follows it, as its own radio.
    await playback.playPreset(5);
    assert.deepEqual(h.player.commands(), ['/Preset?id=5']);
    await until(() => h.shown().title === 'RFM - Le Meilleur De La Musique');
    assert.equal(h.takeovers.length, 0, 'nothing of sonn played: nothing to give up');
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): a preset over sonn's stream takes the player without a stop", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true, hasOwnSession: () => true });
  try {
    await zonePlayback().playStream(OWN_URL);
    await zonePlayback().playPreset(1);
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL), '/Preset?id=1']);
    await until(() => h.takeovers.length === 1);
    // sonn's session ends on the takeover, and its stop must not reach the player now playing the
    // station; neither must a hand-over of sonn's stream still pending.
    await zonePlayback().stopStream();
    await zonePlayback().pauseStream();
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL), '/Preset?id=1']);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): a preset while sonn's stream is still being handed over: no stop follows", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, {
    ownStream: true,
    hasOwnSession: () => true,
    ownStreamTimings: { playConfirmMs: 300 },
  });
  try {
    // The player has not shown sonn's stream yet when the preset is chosen.
    h.player.ignoresUrls = true;
    const handing = zonePlayback()
      .playStream(OWN_URL)
      .then(() => 'started', () => 'not started');
    await until(() => h.player.commands().length === 1);
    await zonePlayback().playPreset(1);
    await zonePlayback().stopStream();
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL), '/Preset?id=1']);
    assert.equal(await handing, 'not started');
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: presets are not played unless commands are live, nor confirmed when the player does not start', async () => {
  for (const commands of ['dry-run', 'disabled']) {
    const h = await startController(CAPTURED_STATUS_AIRPLAY, { output: { commands } });
    try {
      assert.equal(zonePlayback().acceptsPlayback(), false, commands);
      await assert.rejects(zonePlayback().playPreset(2), new RegExp(commands === 'disabled' ? 'disabled' : 'dry-run'));
      assert.deepEqual(h.player.commands(), [], commands);
    } finally {
      await h.controller.stop();
    }
  }
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStreamTimings: { playConfirmMs: 50 } });
  try {
    h.player.ignoresPresets = true;
    await assert.rejects(zonePlayback().playPreset(2), /did not start its preset/);
    assert.deepEqual(h.player.commands(), ['/Preset?id=2']);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): the stream the player already has is not sent again, while starting or playing', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true, hasOwnSession: () => true });
  try {
    // Seen live: the same station picked three times while it started — sonn hands over the same
    // stream each time. One /Play?url=; every call resolves once the player shows it.
    await Promise.all([zonePlayback().playStream(OWN_URL), zonePlayback().playStream(OWN_URL), zonePlayback().playStream(OWN_URL)]);
    await zonePlayback().playStream(OWN_URL);
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL)]);
    // Another session's stream is played; so is the same one once paused or stopped.
    await zonePlayback().playStream(OWN_URL_2);
    await zonePlayback().pauseStream();
    await until(() => /<state>pause<\/state>/.test(h.player.current()));
    await settle();
    await zonePlayback().playStream(OWN_URL_2);
    assert.deepEqual(h.player.commands().slice(1), [playUrl(OWN_URL_2), '/Pause', playUrl(OWN_URL_2)]);

    // Nor while the player has yet to report it (the M10 takes about 0.1 s).
    const ownUrl3 = 'http://192.0.2.20:7090/streams/7/current.flac?prime=s3';
    h.player.ignoresUrls = true;
    const first = zonePlayback().playStream(ownUrl3);
    const second = zonePlayback().playStream(ownUrl3);
    await until(() => h.player.commands().includes(playUrl(ownUrl3)));
    await settle();
    h.player.set(withElement(CAPTURED_STATUS_HTTP_STREAM, 'streamUrl', ownUrl3));
    await Promise.all([first, second]);
    assert.equal(h.player.commands().filter((command) => command === playUrl(ownUrl3)).length, 1);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): one /Stop per stop of sonn, while the reading still shows its stream; a new play stops again', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true, hasOwnSession: () => true });
  try {
    await zonePlayback().playStream(OWN_URL);
    // The player's reading lags behind its /Stop (seen live: sonn's playback stops twice, 2 ms apart).
    h.player.ignoresStop = true;
    await zonePlayback().stopStream();
    await zonePlayback().stopStream();
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL), '/Stop']);
    // A new session of sonn's is played and stopped again.
    h.player.ignoresStop = false;
    await zonePlayback().playStream(OWN_URL_2);
    await zonePlayback().stopStream();
    assert.deepEqual(h.player.commands().slice(2), [playUrl(OWN_URL_2), '/Stop']);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone: sonn's stream is not played unless commands are live, nor any URL but sonn's", async () => {
  for (const commands of ['disabled', 'dry-run']) {
    const h = await startController(CAPTURED_STATUS_AIRPLAY, { output: { commands }, ownStream: true });
    try {
      await assert.rejects(zonePlayback().playStream(OWN_URL), new RegExp(commands === 'disabled' ? 'disabled' : 'dry-run'));
      assert.deepEqual(h.player.commands(), [], commands);
    } finally {
      await h.controller.stop();
    }
  }
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true });
  try {
    await assert.rejects(zonePlayback().playStream('http://192.0.2.99:8000/stream.mp3'), /only sonn's own stream/);
    await assert.rejects(zonePlayback().playStream('http://192.0.2.20:7090/streams/8/current.flac'), /only sonn's own stream/);
    assert.deepEqual(h.player.commands(), []);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): a player that does not take sonn's stream fails the play", async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true, ownStreamTimings: { playConfirmMs: 80 } });
  try {
    h.player.ignoresUrls = true;
    await assert.rejects(zonePlayback().playStream(OWN_URL), /did not start sonn's stream/);
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL)]);
  } finally {
    await h.controller.stop();
  }
  // Nor when the player cannot be read: nothing is sent blind.
  const down = await startController(CAPTURED_STATUS_AIRPLAY, { ownStream: true });
  try {
    down.player.down = true;
    await until(() => down.shown().title === BLUOS_OFFLINE_TITLE);
    await assert.rejects(zonePlayback().playStream(OWN_URL), /not asked to play/);
  } finally {
    await down.controller.stop();
  }
});

test("bluos zone (live): sonn's pause, resume and stop never touch a session of the player's own", async () => {
  for (const xml of [CAPTURED_STATUS_AIRPLAY, AIRPLAY_PAUSED, CAPTURED_STATUS_SPOTIFY, CAPTURED_STATUS_RADIO_STREAM]) {
    const h = await startController(xml, { ownStream: true });
    try {
      await zonePlayback().pauseStream();
      await zonePlayback().resumeStream(OWN_URL);
      await zonePlayback().stopStream();
      assert.deepEqual(h.player.commands(), []);
    } finally {
      await h.controller.stop();
    }
  }
  // An idle player has nothing to resume: sonn's stream is played again.
  const h = await startController(CAPTURED_STATUS_IDLE, { ownStream: true });
  try {
    await zonePlayback().resumeStream(OWN_URL);
    assert.deepEqual(h.player.commands(), [playUrl(OWN_URL)]);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): just after sonn's own play a stale reading is no takeover; leaving sonn's stream later is", async () => {
  const h = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => true });
  try {
    // The next track: the player is slow to switch and still reports another source meanwhile.
    h.player.ignoresUrls = true;
    const playing = zonePlayback().playStream(OWN_URL_2);
    await until(() => h.player.commands().length === 1);
    h.player.set(CAPTURED_STATUS_AIRPLAY);
    await settle();
    assert.equal(h.takeovers.length, 0, 'follows from sonn own play');
    h.player.set(withElement(CAPTURED_STATUS_HTTP_STREAM, 'streamUrl', OWN_URL_2));
    await playing;

    // Later, a source of the player's own: sonn yields.
    h.player.set(CAPTURED_STATUS_AIRPLAY);
    await until(() => h.takeovers.length === 1);
    assert.deepEqual(h.takeovers[0], { mediaUrl: 'bluos:AirPlay', sourceName: 'AirPlay' });
    assert.equal(h.shown().title, "Some Artist - Some Title 'Edit'", 'and shows it');
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): a player left on sonn's stream with no sonn session is stopped, once", async () => {
  let clock = 1_000_000;
  const now = (): number => clock;
  let hasSession = false;
  const h = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => hasSession, now });
  try {
    h.tick();
    await settle();
    assert.deepEqual(h.player.commands(), [], 'not before the grace');
    clock += 5_000;
    h.tick();
    await until(() => h.player.commands().length === 1);
    assert.deepEqual(h.player.commands(), ['/Stop']);
    assert.equal(h.takeovers.length, 0);
  } finally {
    await h.controller.stop();
  }

  // Once, even when the player stays on the stream.
  const stays = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => false, now });
  try {
    stays.player.ignoresStop = true;
    stays.tick();
    clock += 6_000;
    stays.tick();
    await until(() => stays.player.commands().length === 1);
    for (let second = 0; second < 5; second += 1) {
      clock += 10_000;
      stays.tick();
      await settle();
    }
    assert.deepEqual(stays.player.commands(), ['/Stop'], 'once');
  } finally {
    await stays.controller.stop();
  }

  // With sonn's session behind it, or on a source of the player's own, or with commands off: nothing.
  for (const [xml, output, session] of [
    [CAPTURED_STATUS_HTTP_STREAM, { commands: 'live' }, true],
    [CAPTURED_STATUS_AIRPLAY, { commands: 'live' }, false],
    [CAPTURED_STATUS_HTTP_STREAM, { commands: 'disabled' }, false],
  ] as const) {
    hasSession = session;
    const other = await startController(xml, { output, ownStream: true, hasOwnSession: () => hasSession, now });
    try {
      clock += 60_000;
      other.tick();
      await settle();
      assert.deepEqual(other.player.commands(), [], JSON.stringify(output));
    } finally {
      await other.controller.stop();
    }
  }
});

test('bluos zone: transport capabilities follow the source', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: true, seek: false, shuffle: false, repeat: false });
    h.player.set(CAPTURED_STATUS_RADIO_STREAM);
    await until(() => h.shown().audiotype === AudioType.Radio);
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: false, seek: false, shuffle: false, repeat: false });
    h.player.set(DOC_STATUS_QUEUE_PAUSED);
    await until(() => h.shown().title === 'Perfect');
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: true, seek: true, shuffle: true, repeat: true });
    h.player.set(CAPTURED_STATUS_SPOTIFY);
    await until(() => h.shown().audiotype === AudioType.Spotify);
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: true, seek: true, shuffle: false, repeat: false });
    h.player.set(CAPTURED_STATUS_IDLE);
    await until(() => h.shown().title === '');
    assert.deepEqual(h.controller.getTransportCapabilities(), { skip: false, seek: false, shuffle: false, repeat: false });
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone: stop() ends the long poll and nothing is sent afterwards', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  await h.controller.stop();
  const count = h.player.requests.length;
  assert.equal(h.controller.handleCommand('pause'), false);
  await settle();
  assert.equal(h.player.requests.length, count);
});

// --- Configuration and registrations ------------------------------------------------------------

test('bluos output settings: defaults, safe fallbacks, and the lower of the two maximums', () => {
  const plain = readBluOsOutputSettings(zoneConfig({}));
  // Live unless said otherwise: a player chosen as the zone's output is played on, as any output is.
  assert.deepEqual(plain, { host: '192.0.2.10', maxVolumePercent: null, commandMode: 'live', problems: [] });

  const full = readBluOsOutputSettings(zoneConfig({ port: '11010', maxVolume: 60, commands: ' Live ' }));
  assert.deepEqual(full, { host: '192.0.2.10', port: 11010, maxVolumePercent: 60, commandMode: 'live', problems: [] });

  const bad = readBluOsOutputSettings(zoneConfig({ port: 'x', maxVolume: '150', commands: 'yes' }));
  assert.equal(bad?.commandMode, 'disabled');
  assert.equal(bad?.maxVolumePercent, null);
  assert.equal(bad?.port, undefined);
  assert.deepEqual(bad?.problems, ['port', 'maxVolume', 'commands']);

  // 0 reads as "not set", as the zone's own maximum does.
  assert.deepEqual(readBluOsOutputSettings(zoneConfig({ maxVolume: 0 }))?.maxVolumePercent, null);
  assert.deepEqual(readBluOsOutputSettings(zoneConfig({ maxVolume: '0' }))?.problems, []);

  assert.equal(readBluOsOutputSettings(zoneConfig({ host: '  ' })), null);
  assert.equal(readBluOsOutputSettings({ ...zoneConfig({}), output: { id: 'sonos', host: '192.0.2.10' } } as ZoneConfig), null);

  assert.equal(bluOsMaxVolumePercent(zoneConfig({}, { maxVolume: 70 }), { maxVolumePercent: 50 }), 50);
  assert.equal(bluOsMaxVolumePercent(zoneConfig({}, { maxVolume: 40 }), { maxVolumePercent: 50 }), 40);
  assert.equal(bluOsMaxVolumePercent(zoneConfig({}, { maxVolume: 0 }), { maxVolumePercent: null }), 100);
});

test('bluos zone: an address typed with its port is not followed, and nothing is sent anywhere', async () => {
  const player = fakePlayer(CAPTURED_STATUS_AIRPLAY);
  const controller = new BluOsStateController({
    playbacks: PLAYBACKS,
    zone: zoneConfig({ host: '192.0.2.10:11000', commands: 'live' }),
    onStatePatch: () => undefined,
    fetchImpl: player.fetchImpl,
    firstReadingTimeoutMs: 100,
  });
  await controller.start();
  try {
    assert.equal(controller.handleCommand('pause'), false, "sonn's playback answers, as for a zone with no working output");
    assert.equal(PLAYBACKS.get(7), null);
    await settle();
    assert.deepEqual(player.requests, []);
  } finally {
    await controller.stop();
  }
});

test('bluos registrations: controller from the output, owns the volume, volume only during a local session', () => {
  const zone = zoneConfig({});
  assert.equal(resolveZoneStateControllerId(zone), 'bluos');
  // Whatever the zone's state setting says: a client that sends another controller is overridden.
  assert.equal(resolveZoneStateControllerId({ ...zone, state: { controller: 'internal' } } as ZoneConfig), 'bluos');
  assert.equal(resolveZoneStateControllerId({ id: 1, state: { controller: 'BluOS' } } as unknown as ZoneConfig), 'bluos');
  // sonn pushes no default volume to the zone at start or on a configuration change.
  assert.equal(isVolumeOwnedByStateController('bluos'), true);
  assert.equal(shouldUseStateControllerForCommand('bluos', false, 'pause'), true);
  assert.equal(shouldUseStateControllerForCommand('bluos', true, 'volume'), true);
  assert.equal(shouldUseStateControllerForCommand('bluos', true, 'volume_set'), true);
  assert.equal(shouldUseStateControllerForCommand('bluos', true, 'pause'), false);

  const manager = new StateControllerManager({
    onStatePatch: () => undefined,
    configPort: {} as ConfigPort,
  }) as unknown as { createController: (zone: ZoneConfig, id: string) => unknown };
  assert.ok(manager.createController(zone, 'bluos') instanceof BluOsStateController);
});

const SYSTEM_CONFIG = { getSystemConfig: () => ({ audioserver: { ip: '192.0.2.20' } }) } as unknown as ConfigPort;

function session(id: string, metadata: Partial<PlaybackSession['metadata']> = {}): PlaybackSession {
  return {
    zoneId: 7,
    stream: { id, url: `/streams/7/7-${id}.flac` },
    metadata: { title: 't', artist: '', album: '', ...metadata },
  } as unknown as PlaybackSession;
}

test("bluos registrations: mute goes to the player during sonn's own session; the start leaves the player's level", () => {
  assert.equal(shouldUseStateControllerForCommand('bluos', true, 'mute'), true);
  assert.equal(shouldUseStateControllerForCommand('bluos', true, 'pause'), false);
  // Other controllers keep their rules.
  assert.equal(shouldUseStateControllerForCommand('beolink', true, 'mute'), false);

  const started = (config: ZoneConfig) => {
    const dispatched: number[] = [];
    const patches: Array<Partial<ZoneState>> = [];
    const ctx = {
      id: 7,
      name: 'Living Room',
      config,
      state: { mode: 'stop', volume: 41, title: '', artist: '', album: '', coverurl: '', audiopath: '', duration: 0 },
      metadata: {},
      queue: { authority: 'local' },
      queueController: { current: () => null },
    };
    const player = new EventEmitter();
    attachPlayerListeners({
      coordinator: {
        getZone: () => ctx as never,
        applyPatch: (_zoneId: number, patch: Partial<ZoneState>) => void patches.push(patch),
        dispatchOutputs: () => undefined,
        dispatchVolume: (_ctx: unknown, _outputs: unknown, volume: number) => void dispatched.push(volume),
        buildAbsoluteCoverUrl: (path: string) => path,
        audioHelpers: { getStateFileType: () => 0 } as never,
        stopAlert: async () => undefined,
        handleEndOfTrack: async () => undefined,
        handlePlaybackError: () => undefined,
      },
      player: player as never,
      outputs: [],
      zoneId: 7,
      zoneName: 'Living Room',
      sourceMac: '00:00:00:00:00:07',
    });
    player.emit('started', session('s1'));
    return { dispatched, volume: Object.assign({}, ...patches).volume as number };
  };
  // A cold start on a BluOS zone: the zone default (25) is neither pushed nor shown.
  assert.deepEqual(started(zoneConfig({})), { dispatched: [], volume: 41 });
  // Any other zone starts at its default, as before.
  const local = { ...zoneConfig({}), output: { id: 'dlna', host: '192.0.2.30' } } as unknown as ZoneConfig;
  assert.deepEqual(started(local), { dispatched: [25], volume: 25 });
});

test("bluos registrations: the manager recognises the zone's streams on sonn's configured address", () => {
  const manager = new StateControllerManager({
    onStatePatch: () => undefined,
    configPort: SYSTEM_CONFIG,
    hasOwnSession: () => true,
  }) as unknown as { createController: (zone: ZoneConfig, id: string) => unknown };
  const controller = manager.createController(zoneConfig({}), 'bluos') as unknown as {
    ownership: { isOwnStream?: (status: unknown) => boolean };
    options: { hasOwnSession?: () => boolean };
  };
  const read = (xml: string) => parseStatus(xml);
  assert.equal(controller.ownership.isOwnStream?.(read(CAPTURED_STATUS_HTTP_STREAM)), true);
  const otherZone = withElement(CAPTURED_STATUS_HTTP_STREAM, 'streamUrl', 'http://192.0.2.20:7090/streams/8/current.flac');
  assert.equal(controller.ownership.isOwnStream?.(read(otherZone)), false);
  assert.equal(controller.ownership.isOwnStream?.(read(CAPTURED_STATUS_SPOTIFY)), false);
  assert.equal(controller.options.hasOwnSession?.(), true);
});

test("bluos output: hands the player the zone's lossless stream, through the zone's controller only", async () => {
  assert.ok(OUTPUT_DEFINITIONS.some((definition) => definition.id === 'bluos'));
  assert.deepEqual(
    BLUOS_OUTPUT_DEFINITION.fields.map((field) => field.id),
    ['host', 'commands', 'maxVolume', 'port'],
  );
  const commands = BLUOS_OUTPUT_DEFINITION.fields.find((field) => field.id === 'commands');
  assert.equal(commands?.type, 'select', 'offered as a list, not a box to type a word into');
  assert.deepEqual(commands?.options?.map((option) => option.value), ['live', 'dry-run', 'disabled']);
  const outputs = buildZoneOutputs(zoneConfig({}), { config: SYSTEM_CONFIG, bluOsPlaybacks: PLAYBACKS } as OutputPorts);
  assert.equal(outputs.length, 1);
  const output = outputs[0]!;
  assert.ok(output instanceof BluOsOutput);
  assert.equal(output.type, 'bluos');
  assert.equal(buildZoneOutputs(zoneConfig({ host: '' }), { config: SYSTEM_CONFIG, bluOsPlaybacks: PLAYBACKS } as OutputPorts).length, 0);

  // No controller following the player: nothing can reach it.
  await assert.rejects(output.play(session('s1')), new RegExp(BLUOS_NOT_FOLLOWED));

  const calls: string[] = [];
  const playback: BluOsZonePlayback = {
    playerName: () => 'Living Room',
    acceptsPlayback: () => true,
    presets: async () => [],
    playPreset: async (id) => void calls.push(`preset ${id}`),
    playStream: async (url) => void calls.push(`play ${url}`),
    pauseStream: async () => void calls.push('pause'),
    resumeStream: async (url) => void calls.push(`resume ${url}`),
    stopStream: async () => void calls.push('stop'),
  };
  const unregister = PLAYBACKS.register(7, playback);
  try {
    await output.play(session('s1'));
    await output.pause(session('s1'));
    await output.resume(session('s1'));
    await output.resume(null);
    await output.stop(null);
    assert.deepEqual(calls, [
      'play http://192.0.2.20:7090/streams/7/current.flac?prime=s1',
      'pause',
      'resume http://192.0.2.20:7090/streams/7/current.flac?prime=s1',
      'resume null',
      'stop',
    ]);
    // Alerts stay off the player.
    await assert.rejects(output.play(session('a1', { isAlert: true })), new RegExp(BLUOS_ALERT_UNSUPPORTED));
    assert.equal(calls.length, 5);
  } finally {
    unregister();
  }
  assert.equal(PLAYBACKS.get(7), null);

  // FLAC at the source's rate and depth, up to what the player was seen to play; ICY for its display.
  assert.deepEqual(output.getPreferredOutput?.(), {
    profile: 'flac',
    sampleRate: 44100,
    sampleRates: [44100, 48000, 88200, 96000, 176400, 192000],
    bitDepth: 16,
    bitDepths: [16, 24],
    channels: 2,
  });
  assert.deepEqual(output.getHttpPreferences?.(), { icyEnabled: true, icyArtwork: true, icyStationName: true });
  // The room keeps its level and the stream is live: no volume, no position from sonn's playback.
  const asOutput: ZoneOutput = output;
  assert.equal(asOutput.setVolume, undefined);
  assert.equal(asOutput.setPosition, undefined);
});

test("bluos own stream: the zone's stream URL, and what is recognised as one", () => {
  assert.equal(bluOsStreamBaseUrl('192.0.2.20'), SONN);
  assert.equal(bluOsStreamBaseUrl(' '), 'http://127.0.0.1:7090');
  assert.equal(bluOsStreamUrl(SONN, 7, 'abc'), 'http://192.0.2.20:7090/streams/7/current.flac?prime=abc');
  const own = { baseUrl: SONN, musicKey: 7 };
  assert.equal(isSonnStreamUrl(CAPTURED_STATUS_HTTP_STREAM_URL, own), true);
  assert.equal(isSonnStreamUrl('http://192.0.2.20:7090/streams/7/7-5d1e.mp3', own), true, 'any session, any format');
  for (const other of [
    'http://192.0.2.20:7090/streams/8/current.flac?prime=s1',
    'http://192.0.2.20:7091/streams/7/current.flac',
    'http://192.0.2.21:7090/streams/7/current.flac',
    'https://192.0.2.20:7090/streams/7/current.flac',
    'http://192.0.2.20:7090/streams/77/current.flac',
    'http://192.0.2.20:7090/other/7/current.flac',
    'Spotify:spotify_pcm01:pcm/44100/16/2/1',
    '',
    null,
  ]) {
    assert.equal(isSonnStreamUrl(other, own), false, String(other));
  }
});

/** Until the controller has seen the player stop answering. */
async function untilUnavailable(h: Harness): Promise<void> {
  await until(() => (h.controller as unknown as { available: boolean | null }).available === false);
}

test("bluos zone (live): while the player cannot be read, sonn's own session stays on the zone", async () => {
  let session = true;
  const h = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => session });
  try {
    h.player.down = true;
    h.player.set(withElement(CAPTURED_STATUS_HTTP_STREAM, 'volume', '30')); // wakes the held long poll, which then fails
    await untilUnavailable(h);
    h.tick();
    assert.ok(!h.patches.some((patch) => patch.title === BLUOS_OFFLINE_TITLE), "nothing covers sonn's session");
    // Without a session of sonn's, the zone shows the player unavailable.
    session = false;
    h.tick();
    assert.equal(h.shown().title, BLUOS_OFFLINE_TITLE);
  } finally {
    await h.controller.stop();
  }
});

test("bluos zone (live): leaving sonn's stream is a takeover even across a reboot or a stop", async () => {
  // sonn's stream, the player away for a while, and back on AirPlay.
  const away = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => true });
  try {
    away.player.down = true;
    away.player.set(withElement(CAPTURED_STATUS_HTTP_STREAM, 'volume', '30'));
    await untilUnavailable(away);
    away.player.set(CAPTURED_STATUS_AIRPLAY);
    away.player.down = false;
    await until(() => away.takeovers.length === 1);
    assert.deepEqual(away.takeovers[0], { mediaUrl: 'bluos:AirPlay', sourceName: 'AirPlay' });
  } finally {
    await away.controller.stop();
  }

  // sonn's stream, nothing loaded on the player, then AirPlay.
  const idle = await startController(CAPTURED_STATUS_HTTP_STREAM, { ownStream: true, hasOwnSession: () => true });
  try {
    idle.player.set(CAPTURED_STATUS_IDLE);
    await settle();
    assert.equal(idle.takeovers.length, 0, 'nothing on the player is no takeover');
    idle.player.set(CAPTURED_STATUS_AIRPLAY);
    await until(() => idle.takeovers.length === 1);
    // And once only: AirPlay to AirPlay is not leaving sonn again.
    idle.player.set(withElement(CAPTURED_STATUS_AIRPLAY, 'volume', '40'));
    await settle();
    assert.equal(idle.takeovers.length, 1);
  } finally {
    await idle.controller.stop();
  }
});

test('bluos zone (live): a quick second press is routed from what the first one left', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY); // volume 49, zone step 5
  try {
    // Both given before the first is answered.
    assert.equal(h.controller.handleCommand('volume', '+5'), true);
    assert.equal(h.controller.handleCommand('volume', '+5'), true);
    await until(() => h.player.commands().length === 2);
    assert.deepEqual(h.player.commands(), ['/Volume?level=55', '/Volume?level=60'], 'on the grid, both times');

    // A remote's mute key twice: muted, then back.
    assert.equal(h.controller.handleCommand('mute'), true);
    assert.equal(h.controller.handleCommand('mute'), true);
    await until(() => h.player.commands().length === 4);
    assert.deepEqual(h.player.commands().slice(2), ['/Volume?mute=1', '/Volume?mute=0']);
  } finally {
    await h.controller.stop();
  }
});

test('bluos zone (live): a command that finds the player gone drops those behind it, and the player is read at once', async () => {
  const h = await startController(CAPTURED_STATUS_AIRPLAY);
  try {
    // Gone, with the long poll still held: the controller has not seen it yet.
    h.player.down = true;
    assert.equal(h.controller.handleCommand('volume', '+5'), true);
    assert.equal(h.controller.handleCommand('pause'), true);
    await until(() => h.player.requests.filter((request) => request === '/Status').length >= 2);
    await settle();
    assert.deepEqual(h.player.commands(), ['/Volume?level=55'], 'tried once; the pause behind it is dropped');

    h.player.down = false;
    await until(() => h.shown().title === "Some Artist - Some Title 'Edit'" && h.controller.getTransportCapabilities()?.skip === true);
    assert.equal(h.controller.handleCommand('pause'), true);
    await until(() => h.player.commands().length === 2);
    assert.equal(h.player.commands()[1], '/Pause', 'commands go out again once the player is read');
  } finally {
    await h.controller.stop();
  }
});
