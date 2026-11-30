import assert from 'node:assert/strict';
import { test } from './testHarness';
import { deriveBluOsOwner, detectBluOsTakeover, type BluOsOwner } from '../src/application/zones/state/bluos/bluosOwnership';
import {
  routeBluOsZoneCommand,
  type BluOsZoneCommandDecision,
  type BluOsZoneCommandInput,
} from '../src/application/zones/state/bluos/bluosZoneCommands';
import { planBluOsCommand, type BluOsCommand } from '../src/shared/bluos/bluosCommands';
import { parseStatus, type BluOsStatus } from '../src/shared/bluos/bluosStatus';
import {
  CAPTURED_STATUS_AIRPLAY,
  CAPTURED_STATUS_AIRPLAY_MUTED,
  CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE,
  CAPTURED_STATUS_IDLE,
  CAPTURED_STATUS_RADIO_STREAM,
  DOC_STATUS_QUEUE_PAUSED,
  DOC_STATUS_RADIO_ACTIONS,
  SYNTHETIC_STATUS_FIXED_VOLUME,
  SYNTHETIC_STATUS_MUTED,
  withElement,
} from './bluosFixtures';

const AIRPLAY = parseStatus(CAPTURED_STATUS_AIRPLAY); // playing, 49 %, next/previous via actions
const AIRPLAY_PAUSED = parseStatus(withElement(CAPTURED_STATUS_AIRPLAY, 'state', 'pause'));
const AIRPLAY_MUTED = parseStatus(CAPTURED_STATUS_AIRPLAY_MUTED); // muted, restores 49 %
const TRACK_CHANGE = parseStatus(CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE);
const IDLE = parseStatus(CAPTURED_STATUS_IDLE);
const RADIO = parseStatus(CAPTURED_STATUS_RADIO_STREAM); // playing, 33 %, no actions
const SLACKER = parseStatus(DOC_STATUS_RADIO_ACTIONS); // stream with skip; reports no shuffle or repeat
const QUEUE_PAUSED = parseStatus(DOC_STATUS_QUEUE_PAUSED);
const QUEUE_PLAYING = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'play'));
const QUEUE_STOPPED = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'stop'));

/** Every player state there is a reading of, captured on the M10 or taken from the API document. */
const ALL_STATES: Record<string, BluOsStatus> = {
  AIRPLAY,
  AIRPLAY_PAUSED,
  AIRPLAY_MUTED,
  TRACK_CHANGE,
  IDLE,
  RADIO,
  QUEUE_PAUSED,
  QUEUE_PLAYING,
  QUEUE_STOPPED,
  SLACKER,
  FIXED: parseStatus(SYNTHETIC_STATUS_FIXED_VOLUME),
  MUTED: parseStatus(SYNTHETIC_STATUS_MUTED),
};

/** Every command the Loxone side sends a zone, with the payloads it uses (and a few it should not). */
const ZONE_COMMANDS: ReadonlyArray<[string, string | undefined]> = [
  ['play', undefined],
  ['resume', undefined],
  ['pause', undefined],
  ['stop', undefined],
  ['off', undefined],
  ['position', '30'],
  ['position', '-1'],
  ['volume', '+3'],
  ['volume', '-3'],
  ['volume', '52'],
  ['volume', '100'],
  ['volume', 'loud'],
  ['volume_set', '20'],
  ['mute', undefined],
  ['mute', '1'],
  ['mute', 'off'],
  ['queueplus', undefined],
  ['next', undefined],
  ['queueminus', undefined],
  ['previous', undefined],
  ['shuffle', undefined],
  ['shuffle', 'on'],
  ['repeat', undefined],
  ['repeat', '1'],
  ['repeat', '3'],
  ['repeat', '0'],
];

function route(command: string, payload: string | undefined, status: BluOsStatus | null, extra: Partial<BluOsZoneCommandInput> = {}) {
  return routeBluOsZoneCommand({ command, payload, owner: deriveBluOsOwner(status), status, ...extra });
}

function intents(decision: BluOsZoneCommandDecision): BluOsCommand[] {
  assert.equal(decision.action, 'forward', JSON.stringify(decision));
  return decision.action === 'forward' ? decision.intents : [];
}

/** What each forwarded intent would send, planned as the controller will: `/Path?query`, `noop` or `refused:<reason>`. */
function sends(decision: BluOsZoneCommandDecision, status: BluOsStatus, maxVolumePercent = 100): string[] {
  return intents(decision).map((intent) => {
    const plan = planBluOsCommand(intent, { status, maxVolumePercent });
    if (plan.outcome === 'noop') return 'noop';
    if (plan.outcome === 'refused') return `refused:${plan.refusal}`;
    const query = new URLSearchParams(plan.request.params).toString();
    return query ? `${plan.request.path}?${query}` : plan.request.path;
  });
}

test('bluos ownership: derived from the reading alone', () => {
  assert.equal(deriveBluOsOwner(null), 'offline');
  assert.equal(deriveBluOsOwner(IDLE), 'idle');
  for (const status of [AIRPLAY, AIRPLAY_PAUSED, TRACK_CHANGE, RADIO, QUEUE_PAUSED, QUEUE_STOPPED]) {
    assert.equal(deriveBluOsOwner(status), 'external');
  }
  // Nothing is sonn's until sonn can say what its own stream looks like on the player.
  assert.equal(deriveBluOsOwner(AIRPLAY, {}), 'external');
  assert.equal(deriveBluOsOwner(RADIO, { isOwnStream: (s) => s.service === 'TuneIn' }), 'external');
  assert.equal(deriveBluOsOwner(RADIO, { isOwnStream: () => true }), 'sonn');
  assert.equal(deriveBluOsOwner(IDLE, { isOwnStream: () => true }), 'idle', 'idle plays nothing, not even ours');
});

test('bluos ownership: only leaving sonn for a source of the player is a takeover', () => {
  const owners: BluOsOwner[] = ['offline', 'idle', 'external', 'sonn'];
  for (const previous of owners) {
    for (const next of owners) {
      const takeover = detectBluOsTakeover(previous, next, AIRPLAY);
      assert.equal(takeover !== null, previous === 'sonn' && next === 'external', `${previous} → ${next}`);
    }
  }
  const takeover = detectBluOsTakeover('sonn', 'external', AIRPLAY);
  assert.deepEqual(takeover, { mediaUrl: 'bluos:AirPlay', sourceName: 'AirPlay' });
  // The player's stream URL is not handed on: the router logs the takeover.
  assert.ok(!JSON.stringify(detectBluOsTakeover('sonn', 'external', RADIO)).includes(RADIO.streamUrl ?? '\u0000'));
  assert.equal(detectBluOsTakeover('sonn', 'external', null), null);
});

test('bluos zone commands: no Loxone command replaces or ends what the player plays', () => {
  // The whole point of the integration: for every command, on every state the player has been
  // seen in, nothing that is sent replaces the session, and nothing falls through to sonn's queue
  // except *play* on a player that has nothing to resume: sonn's queue then plays there.
  const allowed = new Set(['resume', 'pause', 'seek', 'next', 'previous', 'shuffle', 'repeat', 'mute', 'volume', 'volumeStep']);
  for (const [name, status] of Object.entries(ALL_STATES)) {
    const nothingToResume = deriveBluOsOwner(status) === 'idle' || status.playback === 'stopped';
    for (const [command, payload] of ZONE_COMMANDS) {
      const label = `${name}: ${command} ${payload ?? ''}`;
      const decision = route(command, payload, status);
      if (decision.action === 'decline') {
        assert.ok((command === 'play' || command === 'resume') && nothingToResume, label);
        continue;
      }
      if (decision.action !== 'forward') continue;
      for (const intent of decision.intents) {
        assert.ok(allowed.has(intent.kind), `${label} → ${intent.kind}`);
        const plan = planBluOsCommand(intent, { status, maxVolumePercent: 100 });
        assert.ok(!(plan.outcome === 'refused' && plan.refusal === 'replaces-session'), label);
        if (plan.outcome === 'send') {
          assert.equal(plan.replacesSession, false, label);
          assert.notEqual(plan.request.path, '/Stop', `${label}: /Stop ends an AirPlay session`);
          assert.ok(!('url' in plan.request.params) && !('inputTypeIndex' in plan.request.params), label);
          assert.notEqual(plan.request.path, '/Preset', label);
        }
      }
    }
  }
});

test('bluos zone commands: stop and off pause the player, so play can resume it', () => {
  for (const command of ['stop', 'off', 'STOP ']) {
    const decision = route(command, undefined, AIRPLAY);
    assert.deepEqual(sends(decision, AIRPLAY), ['/Pause']);
    assert.ok(decision.action === 'forward' && decision.notes.some((note) => note.includes('pause')));
  }
  assert.deepEqual(sends(route('stop', undefined, AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['noop']);
  assert.deepEqual(sends(route('stop', undefined, IDLE), IDLE), ['noop']);
  // ... and play picks the session up again.
  assert.deepEqual(sends(route('play', undefined, AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['/Play']);
});

test("bluos zone commands: play on a player with nothing to resume is sonn's queue", () => {
  // Idle or stopped, the player has nothing for /Play to resume: sonn's queue plays there.
  for (const status of [IDLE, QUEUE_STOPPED]) {
    for (const command of ['play', 'resume']) {
      assert.equal(route(command, undefined, status).action, 'decline', command);
    }
  }
  // Something paused or playing is still the player's.
  assert.deepEqual(sends(route('play', undefined, AIRPLAY), AIRPLAY), ['noop']);
  assert.deepEqual(sends(route('play', undefined, AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['/Play']);
  assert.deepEqual(sends(route('play', undefined, QUEUE_PAUSED), QUEUE_PAUSED), ['/Play']);
});

test('bluos zone commands: without a reading nothing is sent, and nothing is kept for later', () => {
  for (const [command, payload] of ZONE_COMMANDS) {
    const decision = routeBluOsZoneCommand({ command, payload, owner: 'offline', status: null });
    assert.deepEqual(decision, { action: 'consume', reason: 'offline', detail: 'the player has not been read' }, command);
  }
});

test('bluos zone commands: only sonn business is handed back to sonn', () => {
  // An item of sonn's queue picked to play is a request for sonn's music, not a control.
  assert.equal(route('queueplaycurrent', undefined, AIRPLAY).action, 'decline');
  assert.equal(routeBluOsZoneCommand({ command: 'queueplaycurrent', owner: 'offline', status: null }).action, 'decline');
  // Not a transport or volume command: not this controller's to take.
  assert.equal(route('tts', 'hello', AIRPLAY).action, 'decline');
  // A command it knows with a payload it does not: taken, so sonn does not act on it either.
  assert.deepEqual(route('volume', 'loud', AIRPLAY), {
    action: 'consume',
    reason: 'invalid-payload',
    detail: "'volume' with payload 'loud'",
  });
  assert.equal(route('position', '-1', AIRPLAY).action, 'consume');
});

test('bluos zone commands: on sonn own stream the transport is sonn, the volume the player', () => {
  const owner: BluOsOwner = 'sonn';
  for (const command of ['play', 'pause', 'stop', 'next', 'previous', 'position', 'shuffle', 'repeat']) {
    assert.equal(routeBluOsZoneCommand({ command, payload: '1', owner, status: RADIO }).action, 'decline', command);
  }
  assert.deepEqual(intents(routeBluOsZoneCommand({ command: 'volume', payload: '+2', owner, status: RADIO })), [
    { kind: 'volumeStep', deltaPercent: 2 },
  ]);
  assert.deepEqual(intents(routeBluOsZoneCommand({ command: 'mute', owner, status: RADIO })), [{ kind: 'mute', muted: true }]);
  // sonn's paused stream is resumed by sonn's playback, never by a volume step behind its back.
  const ownPaused = parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'state', 'pause'));
  assert.deepEqual(intents(routeBluOsZoneCommand({ command: 'volume', payload: '+1', owner, status: ownPaused })), [
    { kind: 'volumeStep', deltaPercent: 1 },
  ]);
});

test('bluos zone commands: volume steps land on the zone grid, from the level the player reports', () => {
  // 49 %, step 5: +3 is 52, rounded up to 55; -3 is 46, rounded down to 45 — what handleVolume
  // does for sonn's own outputs.
  assert.deepEqual(sends(route('volume', '+3', AIRPLAY, { volumeStepPercent: 5 }), AIRPLAY), ['/Volume?level=55']);
  assert.deepEqual(sends(route('volume', '-3', AIRPLAY, { volumeStepPercent: 5 }), AIRPLAY), ['/Volume?level=45']);
  const at50 = parseStatus(withElement(CAPTURED_STATUS_AIRPLAY, 'volume', '50'));
  assert.deepEqual(sends(route('volume', '+1', at50, { volumeStepPercent: 5 }), at50), ['/Volume?level=55']);
  assert.deepEqual(sends(route('volume', '+3', AIRPLAY), AIRPLAY), ['/Volume?level=52']);
  assert.deepEqual(sends(route('volume', '52', AIRPLAY, { volumeStepPercent: 5 }), AIRPLAY), ['/Volume?level=50']);
  // The maximum is the planner's; up never lowers a level set higher in the BluOS app.
  assert.deepEqual(sends(route('volume', '+5', AIRPLAY), AIRPLAY, 50), ['/Volume?level=50']);
  assert.deepEqual(sends(route('volume', '+5', AIRPLAY), AIRPLAY, 40), ['noop']);
  assert.deepEqual(sends(route('volume', '100', AIRPLAY), AIRPLAY, 60), ['/Volume?level=60']);
  // Muted: the player reports 0 and comes back to 49; the step starts there, on the grid.
  assert.deepEqual(sends(route('volume', '+3', AIRPLAY_MUTED, { volumeStepPercent: 5 }), AIRPLAY_MUTED), ['/Volume?level=55']);
  assert.deepEqual(sends(route('volume', '+3', AIRPLAY_MUTED, { volumeStepPercent: 5 }), AIRPLAY_MUTED, 50), ['/Volume?level=50']);
  // Fixed volume: refused by the planner, consumed here.
  const fixed = ALL_STATES.FIXED!;
  assert.deepEqual(sends(route('volume', '+3', fixed), fixed), ['refused:fixed-volume']);
});

test('bluos zone commands: a volume step resumes a paused player, as on a Loxone Audioserver', () => {
  assert.deepEqual(sends(route('volume', '+1', AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['/Volume?level=50', '/Play']);
  assert.deepEqual(sends(route('volume', '+1', AIRPLAY), AIRPLAY), ['/Volume?level=50'], 'already playing');
  assert.deepEqual(sends(route('volume', '+1', IDLE), IDLE), ['/Volume?level=50'], 'nothing to resume');
  assert.deepEqual(sends(route('volume', '30', AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['/Volume?level=30'], 'a level is not a button');
  assert.deepEqual(sends(route('volume_set', '+1', AIRPLAY_PAUSED), AIRPLAY_PAUSED), ['/Volume?level=50'], 'fades never resume');
});

test('bluos zone commands: toggles are resolved against the latest reading, never sent as toggles', () => {
  assert.deepEqual(sends(route('mute', undefined, AIRPLAY), AIRPLAY), ['/Volume?mute=1']);
  assert.deepEqual(sends(route('mute', undefined, AIRPLAY_MUTED), AIRPLAY_MUTED), ['/Volume?mute=0']);
  assert.deepEqual(sends(route('mute', 'on', AIRPLAY_MUTED), AIRPLAY_MUTED), ['noop']);

  assert.deepEqual(intents(route('shuffle', undefined, QUEUE_PLAYING)), [{ kind: 'shuffle', enabled: !QUEUE_PLAYING.shuffle }]);
  assert.equal(SLACKER.shuffle, null);
  assert.deepEqual(route('shuffle', undefined, SLACKER), {
    action: 'consume',
    reason: 'unknown-state',
    detail: 'shuffle toggle, shuffle not reported',
  });

  // sonn's repeat values 0/1/3 are off/queue/track; a toggle cycles off → queue → track → off.
  assert.deepEqual(intents(route('repeat', '0', QUEUE_PLAYING)), [{ kind: 'repeat', mode: 'off' }]);
  assert.deepEqual(intents(route('repeat', '1', QUEUE_PLAYING)), [{ kind: 'repeat', mode: 'queue' }]);
  assert.deepEqual(intents(route('repeat', '3', QUEUE_PLAYING)), [{ kind: 'repeat', mode: 'track' }]);
  const cycle = (from: string) => intents(route('repeat', undefined, parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'repeat', from))));
  assert.deepEqual(cycle('2'), [{ kind: 'repeat', mode: 'queue' }], 'off → queue');
  assert.deepEqual(cycle('0'), [{ kind: 'repeat', mode: 'track' }], 'queue → track');
  assert.deepEqual(cycle('1'), [{ kind: 'repeat', mode: 'off' }], 'track → off');
  // On a stream the planner refuses them: nothing reaches the player, nothing reaches sonn.
  assert.deepEqual(sends(route('repeat', '1', AIRPLAY), AIRPLAY), ['refused:unsupported-by-source']);
});

test('bluos zone commands: next, previous and position go to the player, per its source', () => {
  assert.deepEqual(sends(route('next', undefined, AIRPLAY), AIRPLAY), ['/Action?service=AirPlay&action=Next']);
  assert.deepEqual(sends(route('queueminus', undefined, AIRPLAY), AIRPLAY), ['/Action?service=AirPlay&action=Previous']);
  assert.deepEqual(sends(route('queueplus', undefined, QUEUE_PLAYING), QUEUE_PLAYING), ['/Skip']);
  assert.deepEqual(sends(route('next', undefined, IDLE), IDLE), ['refused:unsupported-by-source']);
  assert.deepEqual(sends(route('position', '30', QUEUE_PLAYING), QUEUE_PLAYING), ['/Play?seek=30']);
  assert.deepEqual(sends(route('position', '30', AIRPLAY), AIRPLAY), ['refused:unsupported-by-source']);
});
