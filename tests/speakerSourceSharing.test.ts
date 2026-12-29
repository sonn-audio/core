import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { test } from './testHarness';
import { BeolinkPacer } from '../src/adapters/outputs/beolink/beolinkPacer';
import { listenAlong, listenForSignal, type ListeningRoom } from '../src/adapters/outputs/beolink/beolinkListener';
import { TimedPcm } from '../src/shared/audio/timedPcm';
import { SpeakerSourceSharing, type SpeakerSourceSharingDeps } from '../src/application/zones/SpeakerSourceSharing';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Ten milliseconds at 48 kHz. */
const piece = (value: number, frames = 480) => Buffer.alloc(frames * 4, value);

test('timed pcm: a frame keeps its place through gaps, repeats and clocks that drift apart', () => {
  const pcm = new TimedPcm(48_000);
  const heard = (): Buffer => pcm.stream.read() ?? Buffer.alloc(0);
  pcm.push(piece(1), 1000);
  pcm.push(piece(2), 1010);
  assert.equal(pcm.nextAt(), 1000);
  assert.equal(heard().length, 960 * 4);
  assert.equal(pcm.nextAt(), 1020);
  // Two pieces went missing, then one comes twice.
  pcm.push(piece(5), 1040);
  pcm.push(piece(5), 1040);
  const gap = heard();
  assert.deepEqual([gap.length, gap[0], gap[959 * 4], gap[960 * 4]], [1440 * 4, 0, 0, 5]);
  // A clock that runs 0.2 ms ahead is followed a frame at a time.
  pcm.push(piece(6), 1050.2);
  assert.equal(heard().length, 481 * 4);
  pcm.push(piece(7), 1059.8);
  assert.equal(heard().length, 479 * 4);
  pcm.fill(1100);
  assert.equal(heard().length, 1440 * 4);
  assert.equal(pcm.nextAt(), 1100);
});

test('listening along: it starts with the first audio, and ends when the product goes on in another format', async () => {
  const events: string[] = [];
  const emitter = new EventEmitter();
  const chunk = (sampleRate: number) => ({ pcm: piece(1), playAt: process.hrtime.bigint() + 2_000_000_000n, sampleRate });
  const room = Object.assign(emitter, {
    listen: async (jid: string, source: string) => {
      events.push(`${source} ${jid}`);
      setTimeout(() => emitter.emit('audio', chunk(48_000)), 5);
    },
    leave: async () => void events.push('leave'),
  }) as unknown as ListeningRoom;
  const { playbackSource } = await listenAlong(room, 'tv', 'beoradio', (...how) => void events.push(`end ${how.join()}`));
  assert.ok(playbackSource.kind === 'pipe');
  assert.equal(playbackSource.sampleRate, 48_000);
  const early = playbackSource.heardAlong!.nextAt() - performance.now();
  assert.ok(early > 1800 && early <= 2000, `${early}`);
  emitter.emit('audio', chunk(44_100));
  emitter.emit('audio', chunk(44_100));
  assert.deepEqual(events, ['beoradio tv', 'leave', 'end false,true']);
});

test('beolink pacer: a source that keeps to the clock is given on the moment, whatever was missed', () => {
  let now = process.hrtime.bigint();
  const begin = now;
  let next = 0;
  const pacer = new BeolinkPacer({ take: (size: number) => Buffer.alloc(size, ++next) }, 100, () => now);
  const out: Array<[number, number]> = [];
  pacer.setOrigin(performance.now() + 50);
  const write = (pcm: Buffer, at: bigint): void => void out.push([pcm[0]!, Math.round(Number(at - begin) / 1e6)]);
  pacer.start(write);
  now += 20_000_000n;
  pacer.pump(write);
  pacer.stop();
  // The first piece sounds at 50 ms; sending starts at 100 ms, with the sixth.
  assert.ok(out.length > 0);
  for (const [value, at] of out) assert.ok(Math.abs(50 + (value - 1) * 10 - at) <= 1, `piece ${value} at ${at}`);
});

function house() {
  const events: string[] = [];
  const room = (id: number, key = 10) => ({ id, music: { key, room: 10 }, outputs: [id], state: { mode: 'play', title: 'Back To Black', duration: 0 } }) as any;
  const [tv, kitchen] = [room(10), room(11)];
  const world = { source: 'radio' as string | null, rooms: [kitchen], own: false, session: null as any, end: (_dismissed: boolean, _isOtherFormat?: boolean): void => undefined, fail: false, listener: undefined as number | undefined };
  const deps: SpeakerSourceSharingDeps = {
    audioManager: {
      startExternalPlayback: (_key: unknown, _label: string, playbackSource: unknown, metadata: { title: string }) => {
        events.push(`start ${metadata.title}`);
        return (world.session = { playbackSource });
      },
      stopPlayback: () => (events.push('end session'), (world.session = null)),
      getSession: () => world.session,
      updateSessionMetadata: (_key: unknown, { title }: { title: string }) => (events.push(`show ${title}`), null),
      updateSessionTiming: () => undefined,
      hasOwnSession: () => world.own,
    } as never,
    outputRouter: {
      dispatchOutputs: ({ id }: { id: number }, _outputs: unknown, action: string) => void events.push(`${action} ${id}`),
      notifyOutputMetadata: () => undefined,
    } as never,
    getRoom: (id) => (id === 10 ? tv : kitchen),
    roomsPlayingOnOwnOutputs: () => world.rooms,
    ownSourceOf: () => world.source,
    hearOwnSource: async (_zone, _rooms, onEnd) => {
      if (world.fail) throw new Error('refused');
      events.push('listen');
      world.end = onEnd;
      return { listener: world.listener, playbackSource: { kind: 'pipe', path: 'x', heardAlong: { nextAt: () => 0, bySpeaker: true } }, stop: async () => void events.push('leave') };
    },
    leaveGroup: (id) => {
      events.push(`leave group ${id}`);
      world.rooms = world.rooms.filter((one) => one.id !== id);
    },
    alignOutputFormat: () => undefined,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined } as never,
  };
  const sharing = new SpeakerSourceSharing(deps);
  const after = async (step: () => void): Promise<string[]> => {
    events.length = 0;
    step();
    await wait(5);
    return [...events];
  };
  return { sharing, world, tv, kitchen, after };
}

test('listening along: a session the room has already is used as it is, and being taken out is told', async () => {
  const emitter = new EventEmitter();
  const events: string[] = [];
  const room = Object.assign(emitter, {
    session: { leader: 'core', address: '', source: 'linein' },
    listen: async () => void events.push('listen'),
    leave: async () => void events.push('leave'),
  }) as unknown as ListeningRoom;
  setTimeout(() => emitter.emit('audio', { pcm: piece(1), playAt: process.hrtime.bigint() + 2_000_000_000n, sampleRate: 48_000 }), 5);
  await listenAlong(room, 'core', 'linein', (dismissed) => void events.push(`end ${dismissed}`));
  emitter.emit('end', { dismissed: true });
  assert.deepEqual(events, ['leave', 'end true']);
});

test('sharing a speaker\'s own source: a room taken out at the speaker leaves the group, the others listen on', async () => {
  const { sharing, world, kitchen, after } = house();
  world.rooms = [kitchen, { ...kitchen, id: 12 }];
  world.listener = 12;
  await after(() => sharing.update(10));
  assert.deepEqual(await after(() => {
    world.end(true);
    sharing.update(10);
  }), ['stop 11', 'stop 12', 'end session', 'leave', 'leave group 12', 'listen', 'start Back To Black', 'play 11']);
  // Without a name of its own it was all of them.
  world.listener = undefined;
  assert.deepEqual((await after(() => sharing.stopAll())).at(-1), 'leave');
  await after(() => sharing.update(10));
  assert.ok((await after(() => world.end(true))).includes('leave group 11'));
});

test('sharing a speaker\'s own source: the other rooms hear it for as long as it plays, the speaker is left alone', async () => {
  const { sharing, world, tv, kitchen, after } = house();
  const update = (patch = {}) => after(() => sharing.update(10, patch));
  assert.deepEqual(await update(), ['listen', 'start Back To Black', 'play 11']);
  tv.state.title = 'Stay';
  assert.deepEqual(await update({ title: 'Stay' }), ['show Stay']);
  tv.state.mode = 'pause';
  assert.deepEqual(await update(), ['stop 11', 'end session', 'leave']);
  tv.state.mode = 'play';
  assert.deepEqual(await update(), ['listen', 'start Stay', 'play 11']);
  // A room that left has music of its own, and is not stopped in that.
  world.rooms = [];
  kitchen.music = { key: 99, room: 11 };
  assert.deepEqual(await update(), ['end session', 'leave']);
  // Music of sonn's own, and a source that is not for others.
  world.rooms = [kitchen];
  world.own = true;
  assert.deepEqual(await update(), []);
  world.own = false;
  world.source = null;
  assert.deepEqual(await update(), []);
});

test('sharing a speaker\'s own source: one that refuses is not asked again and again', async () => {
  const { sharing, world, after } = house();
  world.fail = true;
  await after(() => sharing.update(10));
  world.fail = false;
  assert.deepEqual(await after(() => sharing.update(10)), []);
  world.source = 'another radio';
  assert.deepEqual(await after(() => sharing.update(10)), ['listen', 'start Back To Black', 'play 11']);
  assert.deepEqual(await after(() => world.end(false)), ['stop 11', 'end session', 'leave']);
  sharing.stopAll();
});

test('listening for a signal: the sound begins with the audio, ends when the room says so, and begins anew', async () => {
  const emitter = new EventEmitter();
  const room = Object.assign(emitter, { listen: async () => undefined, leave: async () => undefined }) as unknown as ListeningRoom;
  const heard: string[] = [];
  const say = (): unknown => emitter.emit('audio', { pcm: piece(1), playAt: process.hrtime.bigint(), sampleRate: 48_000 });
  setTimeout(() => emitter.emit('signal', false), 5);
  const signal = { thresholdDb: -45, holdMs: 200 };
  const stop = await listenForSignal(room, 'core', 'linein', signal, (sound) => void heard.push(sound ? 'sound' : 'quiet'), () => undefined);
  assert.equal(room.signal, signal);
  assert.deepEqual(heard, []);
  say();
  say();
  emitter.emit('signal', false);
  assert.deepEqual(heard, ['sound', 'quiet']);
  say();
  assert.deepEqual(heard, ['sound', 'quiet', 'sound']);
  await stop();
  assert.equal(room.signal, null);
});

test('speaker source sharing: another station in another format is heard at once, however soon it comes', async () => {
  const { sharing, world, after } = house();
  await after(() => sharing.update(10));
  for (let i = 0; i < 3; i++) {
    const events = await after(() => world.end(false, true));
    assert.deepEqual(events.filter((event) => event === 'listen' || event.startsWith('play')), ['listen', 'play 11']);
  }
});
