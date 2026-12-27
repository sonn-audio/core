import assert from 'node:assert/strict';
import { test } from './testHarness';
import { GroupVolumeBalance, groupVolume } from '../src/application/groups/groupVolumeBalance';

// Rooms: the living room (1) at 50, the bedroom (2) at 10, the kitchen (3) at 70; the group is at 43.
const start = (): Map<number, number> => new Map([[1, 50], [2, 10], [3, 70]]);

/** Moves the group and returns where the rooms end up, as the group manager does. */
function move(balance: GroupVolumeBalance, volumes: Map<number, number>, target: number): Map<number, number> {
  const next = balance.plan('grp-a', target, volumes);
  balance.applied('grp-a', next);
  return next;
}

test('group volume: the average of its rooms', () => {
  assert.equal(groupVolume([...start().values()]), 43);
  assert.equal(groupVolume([]), 0);
});

test('group volume: rooms move together while nothing hits an end', () => {
  const balance = new GroupVolumeBalance();
  const volumes = move(balance, start(), 53);
  assert.deepEqual([...volumes], [[1, 60], [2, 20], [3, 80]]);
  assert.equal(groupVolume([...volumes.values()]), 53);
});

test('group volume: what a room at the end cannot take goes to the others, so the group lands where it was set', () => {
  const balance = new GroupVolumeBalance();
  const volumes = move(balance, new Map([[1, 90], [2, 50]]), 90);
  assert.deepEqual([...volumes], [[1, 100], [2, 80]]);
  assert.equal(groupVolume([...volumes.values()]), 90);
});

test('group volume: down to nothing silences every room, and back up restores how they stood', () => {
  const balance = new GroupVolumeBalance();
  let volumes = move(balance, start(), 0);
  assert.deepEqual([...volumes], [[1, 0], [2, 0], [3, 0]]);
  volumes = move(balance, volumes, 43);
  assert.deepEqual([...volumes], [[1, 50], [2, 10], [3, 70]]);
});

test('group volume: up against the top and back keeps the quiet room quiet', () => {
  const balance = new GroupVolumeBalance();
  let volumes = move(balance, start(), 100);
  assert.deepEqual([...volumes], [[1, 100], [2, 100], [3, 100]]);
  volumes = move(balance, volumes, 43);
  assert.deepEqual([...volumes], [[1, 50], [2, 10], [3, 70]]);
});

test('group volume: a room changed on its own becomes the new starting point', () => {
  const balance = new GroupVolumeBalance();
  const volumes = move(balance, start(), 0);
  // Somebody turns the bedroom up by hand while the group is at zero.
  volumes.set(2, 30);
  assert.deepEqual([...move(balance, volumes, 10)], [[1, 0], [2, 30], [3, 0]]);
});

test('group volume: a room joining or leaving starts over from what the rooms are', () => {
  const balance = new GroupVolumeBalance();
  const volumes = move(balance, start(), 0);
  volumes.delete(3);
  assert.deepEqual([...move(balance, volumes, 20)], [[1, 20], [2, 20]]);
});
