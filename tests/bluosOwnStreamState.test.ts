import assert from 'node:assert/strict';
import { test } from './testHarness';
import { BLUOS_OWN_STREAM_TIMINGS, BluOsOwnStreamState } from '../src/application/zones/state/bluos/bluosOwnStreamState';
import type { BluOsStatus } from '../src/shared/bluos/bluosStatus';

// What the BluOS controller keeps about sonn's own stream, apart from the controller: each answer is
// given for a moment, so the timings can be walked through without a player or a clock.

const OWN = 'http://192.0.2.20:7090/streams/7/current.flac?prime=s1';
const reading = (playback: BluOsStatus['playback'], streamUrl: string | null = null) =>
  ({ playback, streamUrl }) as BluOsStatus;
const state = () => new BluOsOwnStreamState(BLUOS_OWN_STREAM_TIMINGS);
const GRACE = BLUOS_OWN_STREAM_TIMINGS.ownCommandGraceMs;

test("sonn's play is followed until a reading shows it, or the grace runs out", () => {
  const own = state();
  own.markPlay(OWN, 0);
  assert.equal(own.isPlaying(OWN), true);
  assert.equal(own.followsOwnCommand(GRACE - 1), true);
  own.onReading(reading('playing', 'http://elsewhere/'), 'external', 1000);
  assert.equal(own.isPlaying(OWN), true, 'another source still shown: the play is not settled yet');
  own.onReading(reading('playing', OWN), 'sonn', 2000);
  assert.equal(own.isPlaying(OWN), false);

  const late = state();
  late.markPlay(OWN, 0);
  late.onReading(reading('playing', null), 'external', GRACE);
  assert.equal(late.followsOwnPlay(GRACE), false, 'past the grace the play is given up');
});

test('a play or a stop that did not go out leaves no mark', () => {
  const own = state();
  const play = own.markPlay(OWN, 0);
  own.playNotSent(play);
  assert.equal(own.isPlaying(OWN), false);
  const stopAt = own.markStop(10);
  own.stopNotSent(stopAt);
  assert.equal(own.isStopped(), false);
  assert.equal(own.followsOwnCommand(11), false);
});

test("after sonn's stop the zone rests until the player plays something of its own", () => {
  const own = state();
  own.markStop(0);
  assert.equal(own.isStopped(), true, 'a second stop has nothing to do');
  assert.equal(own.isAtRest(reading('stopped')), true);
  own.onReading(reading('stopped'), 'idle', 1000);
  assert.equal(own.isAtRest(reading('stopped')), true);
  own.onReading(reading('playing', 'http://radio/'), 'external', 2000);
  assert.equal(own.isAtRest(reading('stopped')), false);
});

test('an orphaned stream is stopped once, after the grace', () => {
  const own = state();
  const grace = BLUOS_OWN_STREAM_TIMINGS.orphanGraceMs;
  assert.equal(own.orphanStopDue(true, false, 0), false);
  assert.equal(own.orphanStopDue(true, false, grace - 1), false);
  assert.equal(own.orphanStopDue(true, false, grace), true);
  assert.equal(own.orphanStopDue(true, false, grace + 1000), false, 'once');
  assert.equal(own.orphanStopDue(true, true, grace + 2000), false, 'a session of sonn is no orphan');
  assert.equal(own.orphanStopDue(true, false, grace + 3000), false, 'and the count starts again');
});

test('a hand-over lasts until sonn is on the player, or the hold runs out', () => {
  const own = state();
  const hold = BLUOS_OWN_STREAM_TIMINGS.handOverHoldMs;
  assert.equal(own.handingOver(false, false, 0), false);
  assert.equal(own.handingOver(true, false, 100), true);
  assert.equal(own.handingOver(true, true, 200), false, 'on sonn stream: over');
  assert.equal(own.handingOver(true, false, 300), false, 'and not again for the same session');

  const slow = state();
  slow.handingOver(true, false, 0);
  assert.equal(slow.handingOver(true, false, hold), false, 'the hold is over');
});
