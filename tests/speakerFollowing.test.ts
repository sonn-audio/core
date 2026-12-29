import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SpeakerFollowing } from '../src/application/zones/SpeakerFollowing';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Core, 12, with a turntable, the Shape, 9, and a room that is no B&O product, 11. */
function house() {
  const events: string[] = [];
  const room = (id: number) => ({ id, music: { key: id, room: id }, state: { mode: 'play' } }) as any;
  const rooms = new Map([9, 11, 12].map((id) => [id, room(id)]));
  const world = { source: 'linein' as string | null, group: [11, 12], follows: false, own: false, silent: true };
  const following = new SpeakerFollowing({
    getRoom: (id) => rooms.get(id),
    roomsPlayingOnOwnOutputs: ({ id }) => world.group.filter((one) => one !== id).map((one) => rooms.get(one)!),
    hasOwnSession: () => world.own,
    sourceOf: (id) => (id === 12 ? world.source : null),
    canFollow: (id) => id !== 11,
    leaderOf: (id) => (id === 9 && world.follows ? 12 : null),
    playsNothing: () => world.silent,
    follow: async (id, leader) => void events.push(`${id} follows ${leader}`),
    isGrouped: (a, b) => world.group.includes(a) && world.group.includes(b),
    join: (id, leader) => {
      events.push(`${id} joins ${leader}`);
      world.group.push(id);
      following.update(leader);
    },
    leave: (id) => {
      events.push(`${id} leaves`);
      world.group = world.group.filter((one) => one !== id);
    },
    showStopped: (id) => void events.push(`${id} stopped`),
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined } as never,
  });
  const after = async (step: () => void, ms = 5): Promise<string[]> => {
    events.length = 0;
    step();
    await wait(ms);
    return [...events];
  };
  const turn = (follows: boolean) => () => {
    world.follows = follows;
    following.changed(9);
  };
  return { following, world, rooms, after, turn };
}

test('speakers that follow each other: a group in sonn has them play along, asked once', async () => {
  const { following, world, rooms, after, turn } = house();
  assert.deepEqual(await after(() => following.update(12)), []);
  world.group.push(9);
  assert.deepEqual(following.roomsFor(rooms.get(12)!).map(({ id }) => id), [9]);
  assert.deepEqual(await after(() => (following.update(12), following.update(12))), ['9 follows 12']);
  assert.deepEqual(await after(turn(true)), []);
  assert.deepEqual(await after(() => following.update(12)), []);
  // Music of sonn's own goes to all of them from sonn.
  world.own = true;
  assert.deepEqual(following.roomsFor(rooms.get(12)!), []);
});

test('speakers that follow each other: what is grouped in their own app is a group here, until it is taken out', async () => {
  const { world, after, turn } = house();
  assert.deepEqual(await after(turn(true)), ['9 joins 12']);
  // Told twice: by the one it followed, and by itself.
  assert.deepEqual(await after(() => (turn(false)(), turn(false)()), 1600), ['9 leaves', '9 stopped']);
  await after(turn(true));
  world.silent = false;
  assert.deepEqual(await after(turn(false), 1600), ['9 leaves']);
});

test('speakers that follow each other: they stay a group when the source ends, and play along with the next', async () => {
  const { following, world, rooms, after, turn } = house();
  await after(turn(true));
  assert.deepEqual(await after(() => {
    turn(false)();
    rooms.get(12)!.state.mode = 'stop';
    world.source = null;
  }, 1600), []);
  rooms.get(12)!.state.mode = 'play';
  world.source = 'radio';
  assert.deepEqual(await after(() => following.update(12)), ['9 follows 12']);
  following.stopAll();
});
