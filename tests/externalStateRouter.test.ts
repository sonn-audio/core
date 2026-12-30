import { VolumeAfterInput } from '../src/application/zones/state/volumeAfterInput';
import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ExternalStateRouter } from '../src/application/zones/state/ExternalStateRouter';
import { ZoneRepository } from '../src/application/zones/ZoneRepository';
import { createLogger } from '../src/shared/logging/logger';
import type { ZoneContext } from '../src/application/zones/internal/zoneTypes';
import type { ZoneState } from '../src/domain/zones/zoneState';
import type { PlaybackSession } from '../src/ports/types/playback';
import { zoneSessionKey } from '../src/ports/types/SessionKey';

type RouterFakes = {
  zones: ZoneRepository;
  applied: Array<{ zoneId: number; patch: Partial<ZoneState>; force?: boolean }>;
  notifiedQueue: Array<{ zoneId: number; queueSize: number }>;
  sessions: Map<number, PlaybackSession>;
  activeLocal: Set<number>;
  notYetTaken: Set<number>;
  stopCalls: number[];
  setItems: Array<{ zoneId: number; items: unknown[]; index: number }>;
};

function buildRouter(opts: { controller?: string; forgetRadioStation?: (zoneId: number) => boolean } = {}): { router: ExternalStateRouter; fakes: RouterFakes } {
  const zones = new ZoneRepository();
  const fakes: RouterFakes = {
    zones,
    applied: [],
    notifiedQueue: [],
    sessions: new Map(),
    activeLocal: new Set(),
    notYetTaken: new Set(),
    stopCalls: [],
    setItems: [],
  };
  const ctx = {
    id: 1,
    config: { state: { controller: opts.controller } },
    queueController: {
      setItems: (items: unknown[], index: number) => {
        fakes.setItems.push({ zoneId: 1, items, index });
      },
    },
  } as unknown as ZoneContext;
  zones.set(1, ctx);
  const router = new ExternalStateRouter({
    zones,
    audioManager: {
      keyOfRoom: zoneSessionKey,
      hasActiveLocalSession: (zoneId) => fakes.activeLocal.has(zoneId),
      outputHasTakenStream: (zoneId) => !fakes.notYetTaken.has(zoneId),
      getSession: (zoneId) => fakes.sessions.get(zoneId) ?? null,
      stopPlayback: (zoneId) => {
        fakes.stopCalls.push(zoneId);
        fakes.sessions.delete(zoneId);
        return null;
      },
    },
    applyPatch: (zoneId, patch, force) => {
      fakes.applied.push({ zoneId, patch, force });
    },
    notifyQueueUpdated: (zoneId, queueSize) => {
      fakes.notifiedQueue.push({ zoneId, queueSize });
    },
    yieldToExternalSource: () => false,
    forgetRadioStation: opts.forgetRadioStation,
    log: createLogger('Test', 'ExternalStateRouter'),
  });
  return { router, fakes };
}

test("a speaker's stop before it has taken the new stream does not reach the zone (#512)", () => {
  // A Sonos ends the previous stream's session when handed the next one, and reported stop for a
  // moment between two tracks; Loxone showed playback as failed.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.activeLocal.add(1);
  fakes.notYetTaken.add(1);
  router.onStatePatch(1, { mode: 'stop', volume: 30 });
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ volume: 30 }]);

  fakes.applied.length = 0;
  fakes.notYetTaken.delete(1);
  router.onStatePatch(1, { mode: 'stop' });
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ mode: 'stop' }], 'once it has the stream, a stop is a stop');
});

test('ExternalStateRouter onStatePatch ignores unknown zones', () => {
  const { router, fakes } = buildRouter();
  router.onStatePatch(999, { volume: 50 });
  assert.equal(fakes.applied.length, 0);
});

test('ExternalStateRouter onStatePatch applies internal-controller patches unfiltered', () => {
  const { router, fakes } = buildRouter({ controller: 'internal' });
  router.onStatePatch(1, { volume: 50, mode: 'play' });
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 50, mode: 'play' });
});

test('ExternalStateRouter onStatePatch defaults to internal when controller is missing', () => {
  const { router, fakes } = buildRouter();
  router.onStatePatch(1, { volume: 33 });
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 33 });
});

test('ExternalStateRouter onStatePatch strips only time/duration while local session active (beolink)', () => {
  // Post-43fb740 behaviour: state controllers are the source of truth for what
  // the speaker is doing, so patches flow through during a local session — with
  // the single exception of time/duration (some controllers, notably MA, report
  // jittery position for our own HTTP-stream content; the local ticker stays
  // authoritative there).
  const { router, fakes } = buildRouter({ controller: 'beolink' });
  fakes.activeLocal.add(1);
  router.onStatePatch(1, { volume: 42, mode: 'play', title: 'Foreign', time: 9, duration: 180 });
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 42, mode: 'play', title: 'Foreign' });
});

test('ExternalStateRouter onStatePatch drops time-/duration-only patches while local session active', () => {
  // After stripping the only fields a local session owns, the patch is empty
  // and must not be applied at all (avoids no-op broadcasts).
  const { router, fakes } = buildRouter({ controller: 'beolink' });
  fakes.activeLocal.add(1);
  router.onStatePatch(1, { time: 9, duration: 180 });
  assert.equal(fakes.applied.length, 0);
});

test('ExternalStateRouter onStatePatch keeps our audiopath when the controller reports none (#439)', () => {
  // Sonos never names the path of what it plays and sends ''. While our stream plays that
  // blanked the zone's audiopath, and a favourite saved from the app came out empty.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.activeLocal.add(1);
  router.onStatePatch(1, { audiopath: '', title: 'Taro', mode: 'play' });
  assert.deepEqual(fakes.applied[0]?.patch, { mode: 'play' });

  fakes.applied.length = 0;
  router.onStatePatch(1, { audiopath: 'linein:5' });
  assert.deepEqual(fakes.applied[0]?.patch, { audiopath: 'linein:5' });
});

test("ExternalStateRouter keeps a sonos speaker's previous item off the zone while sonn's session plays (#478)", () => {
  // A station had just started when the speaker reported the song it played before, cover and all.
  // A speaker that goes to another source ends the session first, so this was never news.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.activeLocal.add(1);
  router.onStatePatch(1, {
    title: 'Human (Magic Garden Sessions)',
    artist: '',
    coverurl: 'https://img.radioparadise.com/covers/l/11253.jpg?cb=2',
    sourceName: 'Zone A',
    audiotype: 1,
    mode: 'stop',
    volume: 50,
  });
  assert.deepEqual(fakes.applied[0]?.patch, { mode: 'stop', volume: 50 });
});

test("ExternalStateRouter takes only a group member's level from its own speaker (#481)", () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  const synced: string[] = [];
  (router as any).deps.deviceGroupLeaderOf = (zoneId: number) => (zoneId === 1 ? 2 : null);
  (router as any).deps.syncMemberToLeader = (member: number, leader: number) => synced.push(`${member}<-${leader}`);
  router.onStatePatch(1, { mode: 'stop', title: 'Kitchen + 1', audiopath: '', volume: 30, muted: false });
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 30, muted: false });
  fakes.applied.length = 0;
  router.onStatePatch(1, { mode: 'stop', title: 'Kitchen + 1' });
  assert.equal(fakes.applied.length, 0);
  assert.deepEqual(synced, ['1<-2'], "put in step with its leader once, on joining");
});

test('ExternalStateRouter onStatePatch clears stale session before external authority takes over', () => {
  const { router, fakes } = buildRouter({ controller: 'beolink' });
  fakes.sessions.set(1, { state: 'stopped' } as PlaybackSession);
  router.onStatePatch(1, { volume: 70, mode: 'stop' });
  assert.deepEqual(fakes.stopCalls, [1]);
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 70, mode: 'stop' });
});

test('ExternalStateRouter onStatePatch keeps a paused session when the speaker reports it stopped', () => {
  // Issue #345: Sonos does not pause our length-less HTTP stream, it drops it and reports
  // STOPPED. Treating that echo as a stale session tore down the engine, which left the zone
  // with nothing to resume and deflected the follow-up play to the state controller.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'paused', playbackSource: { kind: 'file' } } as PlaybackSession);
  router.onStatePatch(1, { mode: 'stop', title: 'Our track', time: 0, duration: 296 });
  assert.deepEqual(fakes.stopCalls, [], 'the session is the resume point and must survive');
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(
    fakes.applied[0]?.patch,
    { title: 'Our track' },
    'local state stays authoritative for mode/time/duration of our own content',
  );
});

test('ExternalStateRouter onStatePatch drops a paused session once the speaker plays something else', () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'paused', playbackSource: { kind: 'file' } } as PlaybackSession);
  router.onStatePatch(1, { mode: 'play', title: 'Foreign' });
  assert.deepEqual(fakes.stopCalls, [1], 'a real external takeover still clears the session');
  assert.deepEqual(fakes.applied[0]?.patch, { mode: 'play', title: 'Foreign' });
});

test('ExternalStateRouter onStatePatch keeps a paused session while the speaker plays out our stream (#479)', () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'paused', playbackSource: { kind: 'pipe' } } as PlaybackSession);
  router.onStatePatch(1, { mode: 'play', time: 179, volume: 50 });
  assert.deepEqual(fakes.stopCalls, [], 'the paused track is the resume point');
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 50 }, 'the zone stays paused');
});

test('ExternalStateRouter onStatePatch still clears a paused output-only session', () => {
  // No playbackSource means no engine and no resume point, so there is nothing to protect.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'paused', playbackSource: null } as PlaybackSession);
  router.onStatePatch(1, { mode: 'stop' });
  assert.deepEqual(fakes.stopCalls, [1]);
});

test('ExternalStateRouter onStatePatch drops mode-only echoes for a paused session', () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'paused', playbackSource: { kind: 'file' } } as PlaybackSession);
  router.onStatePatch(1, { mode: 'stop' });
  assert.equal(fakes.applied.length, 0, 'nothing is left to apply, so no broadcast');
});

test('ExternalStateRouter keeps a playing session through a position report while the speaker reconnects (#479)', () => {
  // The Sonos dropped our stream before a song change and asked for it again eight seconds later,
  // playing out its buffer in between. Its position tick in that gap cleared the session, and it
  // came back to no stream.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'playing', playbackSource: { kind: 'url' } } as PlaybackSession);
  router.onStatePatch(1, { time: 305 });
  router.onStatePatch(1, { volume: 50 });
  assert.deepEqual(fakes.stopCalls, []);
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ volume: 50 }]);
});

test('ExternalStateRouter still clears a playing session the speaker says has stopped', () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  fakes.sessions.set(1, { state: 'playing', playbackSource: { kind: 'url' } } as PlaybackSession);
  router.onStatePatch(1, { mode: 'stop', time: 0 });
  assert.deepEqual(fakes.stopCalls, [1]);
});

test('ExternalStateRouter onStatePatch applies fully when no local session and no stale session', () => {
  const { router, fakes } = buildRouter({ controller: 'beolink' });
  router.onStatePatch(1, { volume: 70, mode: 'play' });
  assert.deepEqual(fakes.stopCalls, []);
  assert.equal(fakes.applied.length, 1);
});

test('ExternalStateRouter onStatePatch lets MA metadata propagate during local session', () => {
  // Same rule for MA: title/album/cover changes from the external speaker
  // (e.g. an AirPlay takeover that MA mirrors back) must surface in Loxone.
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  fakes.activeLocal.add(1);
  router.onStatePatch(1, { volume: 25, mode: 'pause', title: 'External', time: 12 });
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, { volume: 25, mode: 'pause', title: 'External' });
});

test('ExternalStateRouter onQueueMirror skips unknown zones', () => {
  const { router, fakes } = buildRouter();
  router.onQueueMirror(999, [], 0);
  assert.equal(fakes.setItems.length, 0);
  assert.equal(fakes.notifiedQueue.length, 0);
});

test('ExternalStateRouter onQueueMirror skips when local session is active', () => {
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  fakes.activeLocal.add(1);
  router.onQueueMirror(1, [{ audiopath: 'x', unique_id: 'a' } as never], 0);
  assert.equal(fakes.setItems.length, 0);
  assert.equal(fakes.notifiedQueue.length, 0);
});

test('ExternalStateRouter onQueueMirror writes items, patches zone, notifies queue size', () => {
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  const items = [
    { audiopath: 'a', unique_id: 'u1' },
    { audiopath: 'b', unique_id: 'u2' },
  ];
  router.onQueueMirror(1, items as never, 1);
  assert.equal(fakes.setItems.length, 1);
  assert.equal(fakes.setItems[0]?.index, 1);
  assert.equal(fakes.applied.length, 1);
  assert.deepEqual(fakes.applied[0]?.patch, {
    audiopath: 'b',
    audiotype: 2,
    qindex: 1,
    qid: 'u2',
    queueAuthority: 'local',
  });
  assert.deepEqual(fakes.notifiedQueue, [{ zoneId: 1, queueSize: 2 }]);
});

test('ExternalStateRouter onQueueMirror clamps out-of-range index to last item', () => {
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  const items = [{ audiopath: 'only', unique_id: 'u' }];
  router.onQueueMirror(1, items as never, 99);
  assert.equal(fakes.setItems[0]?.index, 0);
  assert.equal(fakes.applied[0]?.patch.qindex, 0);
});

test('ExternalStateRouter onQueueMirror clamps negative index to zero', () => {
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  const items = [{ audiopath: 'a', unique_id: 'u' }];
  router.onQueueMirror(1, items as never, -5);
  assert.equal(fakes.setItems[0]?.index, 0);
});

test('ExternalStateRouter onQueueMirror notifies size 0 without applying state-patch when empty', () => {
  const { router, fakes } = buildRouter({ controller: 'musicassistant' });
  router.onQueueMirror(1, [], 0);
  assert.equal(fakes.applied.length, 0);
  assert.deepEqual(fakes.notifiedQueue, [{ zoneId: 1, queueSize: 0 }]);
});

test("ExternalStateRouter drops sonn's radio name when a BluOS player says what it plays itself", () => {
  const forgotten: number[] = [];
  let cleared = true;
  const { router, fakes } = buildRouter({
    controller: 'bluos',
    forgetRadioStation: (zoneId) => {
      forgotten.push(zoneId);
      return cleared;
    },
  });
  router.onStatePatch(1, { title: 'FIP', artist: 'Toutes les musiques, une seule radio', station: '' });
  assert.deepEqual(forgotten, [1]);
  // The station line was cleared: announced even if nothing else changes.
  assert.equal(fakes.applied.at(-1)?.force, true);
  cleared = false;
  router.onStatePatch(1, { title: 'FIP', station: '' });
  assert.equal(fakes.applied.at(-1)?.force, undefined);
  // The room's level alone, while sonn hands its stream over: sonn's radio name is kept.
  router.onStatePatch(1, { volume: 27 });
  assert.deepEqual(forgotten, [1, 1]);
  // sonn's own session on the player: its radio name is its own.
  fakes.activeLocal.add(1);
  router.onStatePatch(1, { title: 'x', station: '' });
  assert.deepEqual(forgotten, [1, 1]);
});

test("ExternalStateRouter keeps sonn's radio name for controllers that do not name their own sources", () => {
  const forgotten: number[] = [];
  const { router } = buildRouter({ controller: 'sonos', forgetRadioStation: (zoneId) => (forgotten.push(zoneId), true) });
  router.onStatePatch(1, { title: 'TV', station: '' });
  assert.deepEqual(forgotten, []);
});

test("a paused source of the speaker's own is reported as stop once the zone is switched off (#518)", () => {
  // Spotify paused in the Spotify app kept the zone at pause for Loxone, so a T5 single click was
  // volume up instead of play, also after sonn's power manager had switched the zone off.
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  const ctx = fakes.zones.get(1) as unknown as { state: Partial<ZoneState> };
  ctx.state = { mode: 'pause', sourceName: 'Spotify' };

  router.onPowerOff(1);
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ mode: 'stop' }]);

  // The speaker repeating its pause does not put the zone back at pause; the rest still counts.
  fakes.applied.length = 0;
  router.onStatePatch(1, { mode: 'pause', volume: 40 });
  router.onStatePatch(1, { mode: 'pause' });
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ volume: 40 }]);

  // Playing again ends it: the next pause is a pause.
  fakes.applied.length = 0;
  router.onStatePatch(1, { mode: 'play' });
  router.onStatePatch(1, { mode: 'pause' });
  assert.deepEqual(fakes.applied.map((entry) => entry.patch), [{ mode: 'play' }, { mode: 'pause' }]);
});

test('a pause of sonn\'s own, or a zone that is not paused, is left alone at power off (#518)', () => {
  const { router, fakes } = buildRouter({ controller: 'sonos' });
  const ctx = fakes.zones.get(1) as unknown as { state: Partial<ZoneState> };
  ctx.state = { mode: 'pause' };
  fakes.sessions.set(1, { state: 'paused', playbackSource: {} } as unknown as PlaybackSession);
  router.onPowerOff(1);
  assert.deepEqual(fakes.applied, [], "sonn's paused session is the resume point");

  fakes.sessions.clear();
  ctx.state = { mode: 'stop' };
  router.onPowerOff(1);
  assert.deepEqual(fakes.applied, []);

  const internal = buildRouter({ controller: 'internal' });
  (internal.fakes.zones.get(1) as unknown as { state: Partial<ZoneState> }).state = { mode: 'pause' };
  internal.router.onPowerOff(1);
  assert.deepEqual(internal.fakes.applied, [], 'a zone without a controller has no source of its own');
});

test("a level a soundbar sets itself as it leaves the TV is not the room's, for a moment (#545)", () => {
  let now = 1_000;
  const keeper = new VolumeAfterInput(() => now);
  const report = (volume: number, audiotype = 0) => keeper.onReport(5, { mode: 'play', audiotype, volume }, 10);
  assert.equal(report(25).patch.volume, 25, 'a room nothing is expected of');

  keeper.expect(5);
  now += 4_000; // joining can take a while
  assert.deepEqual(report(14, 3), { patch: { mode: 'play', audiotype: 3 }, setAgain: false });
  assert.equal(report(10).setAgain, false);
  now += 200;
  // The jump is reported more than once.
  assert.deepEqual(report(25), { patch: { mode: 'play', audiotype: 0 }, setAgain: true });
  assert.equal(report(25).setAgain, true);
  // Somebody turning it up later is heard.
  now += 2_000;
  assert.deepEqual(report(18), { patch: { mode: 'play', audiotype: 0, volume: 18 }, setAgain: false });

  // A speaker that stays on the TV is let go of.
  keeper.expect(5);
  now += 10_001;
  assert.equal(report(30, 3).patch.volume, 30);
});
