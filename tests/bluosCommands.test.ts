import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  actionRequest,
  planBluOsCommand,
  type BluOsCommand,
  type BluOsCommandPlan,
  type BluOsPlanContext,
} from '../src/shared/bluos/bluosCommands';
import { parseStatus, type BluOsStatus } from '../src/shared/bluos/bluosStatus';
import {
  CAPTURED_STATUS_AIRPLAY,
  CAPTURED_STATUS_AIRPLAY_MUTED,
  CAPTURED_STATUS_IDLE,
  CAPTURED_STATUS_RADIO_STREAM,
  CAPTURED_STATUS_SPOTIFY,
  CAPTURED_SPOTIFY_BACK_ACTION,
  DOC_STATUS_QUEUE_PAUSED,
  DOC_STATUS_RADIO_ACTIONS,
  SYNTHETIC_STATUS_FIXED_VOLUME,
  SYNTHETIC_STATUS_MUTED,
  withElement,
} from './bluosFixtures';

const RADIO = parseStatus(CAPTURED_STATUS_RADIO_STREAM); // stream, playing, 33 %, no actions
const QUEUE_PAUSED = parseStatus(DOC_STATUS_QUEUE_PAUSED); // queue, paused, seekable 263 s, 4 %
const QUEUE_PLAYING = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'play'));
const QUEUE_STOPPED = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'stop'));
const SLACKER = parseStatus(DOC_STATUS_RADIO_ACTIONS); // stream with skip, no back
const FIXED = parseStatus(SYNTHETIC_STATUS_FIXED_VOLUME);
const MUTED = parseStatus(SYNTHETIC_STATUS_MUTED); // muted, restores 27 %
const CAPTURED_MUTED = parseStatus(CAPTURED_STATUS_AIRPLAY_MUTED); // muted on hardware, restores 49 %
const IDLE = parseStatus(CAPTURED_STATUS_IDLE); // stopped, nothing loaded

function plan(command: BluOsCommand, status: BluOsStatus | null, extra: Partial<BluOsPlanContext> = {}): BluOsCommandPlan {
  return planBluOsCommand(command, { status, ...extra });
}

/** `/Path?query` the plan would send, or `noop:` / `refused:<reason>`. */
function sent(result: BluOsCommandPlan): string {
  if (result.outcome === 'noop') return 'noop';
  if (result.outcome === 'refused') return `refused:${result.refusal}`;
  const query = new URLSearchParams(result.request.params).toString();
  return query ? `${result.request.path}?${query}` : result.request.path;
}

test('bluos commands: nothing is planned before the player has been read', () => {
  for (const command of [{ kind: 'pause' }, { kind: 'volume', percent: 10 }, { kind: 'playUrl', url: 'http://x/a.flac' }] as const) {
    assert.equal(sent(plan(command, null, { allowSessionReplacement: true })), 'refused:no-status');
  }
});

test('bluos commands: pause, resume and stop follow the reported state', () => {
  assert.equal(sent(plan({ kind: 'pause' }, RADIO)), '/Pause');
  assert.equal(sent(plan({ kind: 'pause' }, QUEUE_PLAYING)), '/Pause');
  assert.equal(sent(plan({ kind: 'pause' }, QUEUE_PAUSED)), 'noop');
  assert.equal(sent(plan({ kind: 'pause' }, QUEUE_STOPPED)), 'noop');

  assert.equal(sent(plan({ kind: 'resume' }, QUEUE_PAUSED)), '/Play');
  assert.equal(sent(plan({ kind: 'resume' }, QUEUE_PLAYING)), 'noop');
  assert.equal(sent(plan({ kind: 'resume' }, QUEUE_STOPPED)), 'refused:cannot-resume-from-stop');

  assert.equal(sent(plan({ kind: 'stop' }, RADIO)), '/Stop');
  assert.equal(sent(plan({ kind: 'stop' }, QUEUE_STOPPED)), 'noop');

  const odd = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'weird'));
  for (const kind of ['pause', 'resume', 'stop'] as const) {
    assert.equal(sent(plan({ kind }, odd)), 'refused:unknown-state', kind);
  }
});

test('bluos commands: next and previous use the queue, or the stream actions that carry a URL', () => {
  assert.equal(sent(plan({ kind: 'next' }, QUEUE_PLAYING)), '/Skip');
  const back = plan({ kind: 'previous' }, QUEUE_PLAYING);
  assert.equal(sent(back), '/Back');
  assert.ok(back.outcome === 'send' && back.notes.some((note) => note.includes('4 seconds')));

  const skip = plan({ kind: 'next' }, SLACKER);
  assert.equal(sent(skip), '/Action?service=Slacker&skip=4799148');
  assert.ok(skip.outcome === 'send' && skip.request.origin === 'action');
  assert.equal(sent(plan({ kind: 'previous' }, SLACKER)), 'refused:unsupported-by-source', 'back has no URL');

  assert.equal(sent(plan({ kind: 'next' }, RADIO)), 'refused:unsupported-by-source');
  assert.equal(sent(plan({ kind: 'previous' }, RADIO)), 'refused:unsupported-by-source');
});

test('bluos commands: AirPlay (captured) steps tracks through the sender, and cannot seek', () => {
  const airplay = parseStatus(CAPTURED_STATUS_AIRPLAY);
  assert.equal(sent(plan({ kind: 'next' }, airplay)), '/Action?service=AirPlay&action=Next');
  assert.equal(sent(plan({ kind: 'previous' }, airplay)), '/Action?service=AirPlay&action=Previous');
  assert.equal(sent(plan({ kind: 'seek', seconds: 30 }, airplay)), 'refused:unsupported-by-source', 'a length is not enough');
  assert.equal(sent(plan({ kind: 'shuffle', enabled: true }, airplay)), 'refused:unsupported-by-source');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 2 }, airplay)), '/Volume?level=51');
});

test('bluos commands: Spotify Connect (captured) steps through its actions, back only once offered, and seeks', () => {
  const first = parseStatus(CAPTURED_STATUS_SPOTIFY);
  assert.equal(sent(plan({ kind: 'next' }, first)), '/Action?action=Next&service=Spotify');
  assert.equal(sent(plan({ kind: 'previous' }, first)), 'refused:unsupported-by-source', 'back has no URL on the first track');
  const later = parseStatus(CAPTURED_STATUS_SPOTIFY.replace('<action name="back"></action>', CAPTURED_SPOTIFY_BACK_ACTION));
  assert.equal(sent(plan({ kind: 'previous' }, later)), '/Action?action=Previous&service=Spotify');

  assert.equal(sent(plan({ kind: 'seek', seconds: 60 }, first)), '/Play?seek=60');
  assert.equal(sent(plan({ kind: 'seek', seconds: 600 }, first)), '/Play?seek=142', 'within the track');
  assert.equal(sent(plan({ kind: 'pause' }, first)), '/Pause');
  assert.equal(sent(plan({ kind: 'shuffle', enabled: true }, first)), 'refused:unsupported-by-source', 'Spotify keeps its own');

  // The "Add preset" item is an action too; its /SetPreset URL is never one a command may use.
  const preset = first.actions.find((action) => action.name === 'cmItem');
  assert.ok(preset?.url?.startsWith('/SetPreset?'));
  assert.equal(actionRequest(preset!.url!), null);
});

test('bluos commands: an idle player (captured) offers no track or queue control', () => {
  for (const command of [
    { kind: 'next' },
    { kind: 'previous' },
    { kind: 'shuffle', enabled: true },
    { kind: 'repeat', mode: 'track' },
  ] as const) {
    assert.equal(sent(plan(command, IDLE)), 'refused:unsupported-by-source', command.kind);
  }
  // Verified on hardware: /Play from stop answered <state>stop</state> and did nothing.
  assert.equal(sent(plan({ kind: 'resume' }, IDLE)), 'refused:cannot-resume-from-stop');
  assert.equal(sent(plan({ kind: 'pause' }, IDLE)), 'noop');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 1 }, IDLE)), '/Volume?level=50');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 2 }, CAPTURED_MUTED)), '/Volume?level=51');
});

test('bluos commands: an action URL is only used when it is a relative /Action request', () => {
  assert.deepEqual(actionRequest('/Action?service=RadioParadise&skip=1'), {
    path: '/Action',
    params: { service: 'RadioParadise', skip: '1' },
    origin: 'action',
  });
  for (const url of [
    'http://elsewhere/Action?service=X&skip=1',
    '//elsewhere/Action?service=X&skip=1',
    '/Clear',
    '/reboot?yes=1',
    '/Action?skip=1',
    '/Action?service=X&service=Y',
    'Action?service=X&skip=1',
    '/Action/../Clear?service=X',
  ]) {
    assert.equal(actionRequest(url), null, url);
  }
  const odd = parseStatus(DOC_STATUS_RADIO_ACTIONS.replace('/Action?service=Slacker&amp;skip=4799148', '/Clear'));
  assert.equal(sent(plan({ kind: 'next' }, odd)), 'refused:unsupported-by-source');
});

test('bluos commands: seek needs a scrubbable track, stays within it, and may start playback', () => {
  assert.equal(sent(plan({ kind: 'seek', seconds: 34.6 }, QUEUE_PLAYING)), '/Play?seek=35');
  assert.equal(sent(plan({ kind: 'seek', seconds: 9_999 }, QUEUE_PLAYING)), '/Play?seek=263');
  // A length the player reports with a fraction: the end is its whole second, which the player takes.
  const fractional = parseStatus(withElement(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'play'), 'totlen', '263.5'));
  assert.equal(sent(plan({ kind: 'seek', seconds: 9_999 }, fractional)), '/Play?seek=263');
  const whilePaused = plan({ kind: 'seek', seconds: 10 }, QUEUE_PAUSED);
  assert.ok(whilePaused.outcome === 'send' && whilePaused.notes.includes('/Play?seek also starts playback'));
  assert.equal(sent(plan({ kind: 'seek', seconds: 10 }, RADIO)), 'refused:unsupported-by-source');
  assert.equal(sent(plan({ kind: 'seek', seconds: -1 }, QUEUE_PLAYING)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'seek', seconds: Number.NaN }, QUEUE_PLAYING)), 'refused:invalid-argument');
});

test('bluos commands: shuffle and repeat only for the play queue, and only when they change', () => {
  assert.equal(sent(plan({ kind: 'shuffle', enabled: true }, QUEUE_PLAYING)), '/Shuffle?state=1');
  assert.equal(sent(plan({ kind: 'shuffle', enabled: false }, QUEUE_PLAYING)), 'noop');
  assert.equal(sent(plan({ kind: 'shuffle', enabled: true }, RADIO)), 'refused:unsupported-by-source');
  assert.equal(sent(plan({ kind: 'repeat', mode: 'queue' }, QUEUE_PLAYING)), '/Repeat?state=0');
  assert.equal(sent(plan({ kind: 'repeat', mode: 'track' }, QUEUE_PLAYING)), '/Repeat?state=1');
  assert.equal(sent(plan({ kind: 'repeat', mode: 'off' }, QUEUE_PLAYING)), 'noop');
  assert.equal(sent(plan({ kind: 'repeat', mode: 'track' }, RADIO)), 'refused:unsupported-by-source');
});

test('bluos commands: absolute volume is a whole percent, capped at the maximum', () => {
  assert.equal(sent(plan({ kind: 'volume', percent: 40 }, RADIO)), '/Volume?level=40');
  assert.equal(sent(plan({ kind: 'volume', percent: 40.4 }, RADIO)), '/Volume?level=40');
  assert.equal(sent(plan({ kind: 'volume', percent: 33 }, RADIO)), 'noop');
  assert.equal(sent(plan({ kind: 'volume', percent: 90 }, RADIO, { maxVolumePercent: 50 })), '/Volume?level=50');
  assert.equal(sent(plan({ kind: 'volume', percent: 150 }, RADIO)), '/Volume?level=100');
  assert.equal(sent(plan({ kind: 'volume', percent: -5 }, RADIO)), '/Volume?level=0');
  assert.equal(sent(plan({ kind: 'volume', percent: Number.NaN }, RADIO)), 'refused:invalid-argument');
});

test('bluos commands: a volume step starts from the observed level, and up never lowers', () => {
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 3 }, RADIO)), '/Volume?level=36');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -3 }, RADIO)), '/Volume?level=30');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -50 }, RADIO)), '/Volume?level=0');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 10 }, RADIO, { maxVolumePercent: 35 })), '/Volume?level=35');
  // Set to 33 % from the BluOS app with a maximum of 30 in sonn: "+" leaves it, "-" lowers it.
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 3 }, RADIO, { maxVolumePercent: 30 })), 'noop');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -3 }, RADIO, { maxVolumePercent: 30 })), '/Volume?level=30');
  // Well above the maximum: "-" lands on the maximum, never on a level above it.
  const loud = parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', '80'));
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -5 }, loud, { maxVolumePercent: 50 })), '/Volume?level=50');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -60 }, loud, { maxVolumePercent: 50 })), '/Volume?level=20');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 0 }, RADIO)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 0.2 }, RADIO)), 'refused:invalid-argument');
  const unknown = parseStatus(withElement(CAPTURED_STATUS_RADIO_STREAM, 'volume', 'n/a'));
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 3 }, unknown)), 'refused:volume-unknown');
});

test('bluos commands: a muted player steps from the level it will come back to, not from zero', () => {
  const up = plan({ kind: 'volumeStep', deltaPercent: 3 }, MUTED);
  assert.equal(sent(up), '/Volume?level=30');
  assert.ok(up.outcome === 'send' && up.notes.some((note) => note.includes('muted')));
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: -3 }, MUTED)), '/Volume?level=24');
});

test('bluos commands: a fixed volume is never changed', () => {
  assert.equal(sent(plan({ kind: 'volume', percent: 20 }, FIXED)), 'refused:fixed-volume');
  assert.equal(sent(plan({ kind: 'volumeStep', deltaPercent: 1 }, FIXED)), 'refused:fixed-volume');
  assert.equal(sent(plan({ kind: 'mute', muted: true }, FIXED)), 'refused:fixed-volume');
});

test('bluos commands: mute follows API 3.4/3.5, as verified on hardware: 1 mutes, 0 unmutes', () => {
  // Verified on the M10 V3: mute=1 muted it (volume 0, -100 dB, muteVolume kept), mute=0 restored it.
  assert.equal(sent(plan({ kind: 'mute', muted: true }, RADIO)), '/Volume?mute=1');
  assert.equal(sent(plan({ kind: 'mute', muted: false }, MUTED)), '/Volume?mute=0');
  assert.equal(sent(plan({ kind: 'mute', muted: false }, CAPTURED_MUTED)), '/Volume?mute=0');
  assert.equal(sent(plan({ kind: 'mute', muted: false }, RADIO)), 'noop');
  assert.equal(sent(plan({ kind: 'mute', muted: true }, MUTED)), 'noop');
});

test('bluos commands: presets and URLs replace the session only when asked to', () => {
  const replace = { allowSessionReplacement: true };
  const cases: Array<[BluOsCommand, string]> = [
    [{ kind: 'preset', id: 5 }, '/Preset?id=5'],
    [
      { kind: 'playUrl', url: 'http://192.0.2.20:7090/zone/1/stream.flac' },
      '/Play?url=http%3A%2F%2F192.0.2.20%3A7090%2Fzone%2F1%2Fstream.flac',
    ],
  ];
  for (const [command, expected] of cases) {
    assert.equal(sent(plan(command, RADIO)), 'refused:replaces-session', JSON.stringify(command));
    const allowed = plan(command, RADIO, replace);
    assert.equal(sent(allowed), expected);
    assert.ok(allowed.outcome === 'send' && allowed.replacesSession);
  }
  assert.equal(sent(plan({ kind: 'preset', id: 0 }, RADIO, replace)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'preset', id: 1.5 }, RADIO, replace)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'preset', id: 10_000 }, RADIO, replace)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'playUrl', url: 'file:///etc/passwd' }, RADIO, replace)), 'refused:invalid-argument');
  assert.equal(sent(plan({ kind: 'playUrl', url: 'Capture:hw:1' }, RADIO, replace)), 'refused:invalid-argument');
});
