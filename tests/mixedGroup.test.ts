import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { Roles, sendspinCore, type SendspinSession } from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { AirplayStreamSession } from '../src/adapters/outputs/airplay/airplayStreamSession';
import { Ap2Sender } from '../src/adapters/outputs/airplay/ap2Sender';
import { InStepSource } from '../src/adapters/outputs/airplay/inStepSource';
import { PcmRing } from '../src/adapters/outputs/airplay/pcmRing';
import { RaopSender } from '../src/adapters/outputs/airplay/raopSender';
import { BeolinkPacer } from '../src/adapters/outputs/beolink/beolinkPacer';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import { RollingBuffer } from '../src/engine/rollingBuffer';
import { SubscriberFanout } from '../src/engine/subscriberFanout';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { MusicClock, setPlaceOf } from '../src/ports/types/musicClock';

const RATE = 44_100;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FORMAT = { profile: 'pcm', startedAt: 1, sampleRate: RATE, channels: 2, pcmBitDepth: 16, subscribers: 1 };

type Kind = 'airplay' | 'beolink' | 'sendspin';
type Lane = 'ptp' | 'ntp' | 'raop';

/** Music whose every frame says which one it is, a second ahead, with an output of each kind on it. */
async function house(lane: Lane = 'ptp') {
  const fanout = new SubscriberFanout({ pause: () => undefined, resume: () => undefined }, { debug: () => undefined }, 1e9);
  const recent = new RollingBuffer(262_144, false);
  let made = 0;
  const begin = performance.now();
  const make = (): void => {
    const frames = Math.floor(((performance.now() - begin + 1000) * RATE) / 1000) - made;
    if (frames <= 0) return;
    const pcm = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) pcm.writeInt32LE(made + i + 1, i * 4);
    made += frames;
    recent.push(pcm);
    fanout.write(pcm);
  };
  const maker = setInterval(make, 20);
  const engine = {
    createStream: (_key: unknown, _profile: string, { primeWithBuffer }: { primeWithBuffer: boolean }) =>
      fanout.attach({ zoneId: 1, profile: 'pcm', primeWithBuffer, primingChunks: recent.snapshot(), pcmFrameRate: { sampleRate: RATE, channels: 2, bitDepth: 16 }, sessionBufferedBytes: 0 }),
    getSessionStats: () => [FORMAT],
    start: () => undefined,
  };
  /** When the first frame of the music sounds, going by what each output sent last. */
  const heard: Record<Kind, number | null> = { airplay: null, beolink: null, sendspin: null };
  const note = (kind: Kind, pcm: Buffer, at: number): void => {
    const frame = pcm.readInt32LE(0);
    if (frame) heard[kind] = at - (frame * 1000) / RATE;
  };

  const session = { state: 'playing', source: 'test', playbackSource: { kind: 'url', url: 'http://example.invalid/a' }, metadata: {} };
  const ports = makeOutputPortsFake({} as ConfigPort);
  ports.engine = { ...ports.engine, ...engine } as never;
  ports.audioManager = { ...ports.audioManager, keyOfRoom: () => 1, getSession: () => session, getOutputSettings: () => null } as never;
  ports.sendspinGroup = { ...ports.sendspinGroup, broadcastFrame: (_zone, { data, timestampUs }) => note('sendspin', data, timestampUs / 1000) };
  const client = {
    getClientId: () => 'speaker',
    getRoles: () => [Roles.PLAYER],
    getPlayerSupportedCommands: () => [],
    getStreamFormat: () => ({ codec: 'pcm', sampleRate: RATE, channels: 2, bitDepth: 16 }),
    getLastGoodbyeReason: () => null,
    getPairingRequired: () => null,
    sendServerCommand: () => undefined,
  } as unknown as SendspinSession;
  const core = sendspinCore as unknown as Record<string, unknown>;
  const stubbed = Object.getOwnPropertyNames(Object.getPrototypeOf(core)).filter((name) => /^(get|send|set|end|clear)/.test(name) && !Object.hasOwn(core, name));
  for (const name of stubbed) core[name] = () => (name === 'getSessionByClientId' ? client : undefined);
  const zone = { id: 2, name: 'Sendspin', sourceMac: '', transports: [{ id: 'sendspin', clientId: 'speaker' }], volumes: { default: 30 }, inputs: {} };
  const sendspin = buildZoneOutputs(zone as never, ports).find(({ type }) => type === 'sendspin') as any;
  Object.defineProperty(sendspin, 'clientConnected', { value: true });
  Object.defineProperty(sendspin, 'activeSession', { value: client });
  sendspin.getDeclaredFormats = () => [{ codec: 'pcm', sample_rate: RATE, channels: 2, bit_depth: 16 }];

  const ring = new PcmRing();
  const pacer = new BeolinkPacer(ring, 500);
  const stream = new AirplayStreamSession(1, engine as never, () => 1 as never, () => true);
  const beolink = {
    play: async () => {
      ring.attach(stream.getStream()!);
      pacer.setPlace(stream.startsAt);
      await ring.waitForPrime(250);
      pacer.start((pcm, at) => note('beolink', pcm, performance.now() + Number(at - process.hrtime.bigint()) / 1e6));
    },
    pause: () => pacer.hold(),
    resume: () => pacer.go(),
    setDelay: (ms: number) => pacer.setDelay(ms),
  };

  // The sender of AirPlay as it is, with a speaker that plays each packet at the moment its lane sets for it.
  const air = { opened: 0, together: true, delay: 0 };
  const inStep = { isWanted: () => air.together, delayMs: () => air.delay };
  const about = { zoneId: 3, zoneName: 'AirPlay' };
  const sender = lane === 'raop' ? new RaopSender({ host: 'speaker', inStep }, about) : new Ap2Sender({ host: 'speaker', inStep }, about);
  const inside = sender as any;
  inside.openSession = async () => {
    air.opened++;
    inside.firstSoundsAt = performance.now() + (lane === 'raop' ? 750 : 500);
    const speaker = {
      packetsSent: 0,
      latencyMs: 750,
      flushPoint: { seq: 0, rtptime: 0 },
      markDiscontinuity: () => undefined,
      rejoinTimeline: () => 0,
      stop: () => undefined,
      sendPacket: (pcm: Buffer) => {
        const at = lane === 'ntp' ? inside.clock.nextSoundsAt - Date.now() + performance.now() : inside.firstSoundsAt + (speaker.packetsSent * 352_000) / RATE;
        speaker.packetsSent++;
        note('airplay', pcm, at);
      },
    };
    inside[lane === 'raop' ? 'streamer' : 'sender'] = speaker;
    if (lane !== 'raop') inside.timing = lane;
    inside.startSendLoop();
    return true;
  };
  const airStream = new AirplayStreamSession(3, engine as never, () => 1 as never, () => air.together);
  airStream.setOnResubscribe((next) => sender.rebind(next));
  const airplay = {
    play: () => sender.start(airStream.getStream()!, 30),
    pause: () => sender.pause(),
    resume: async () => void (sender.isRunning() ? sender.resume(airStream.getStream()!) : await sender.start(airStream.getStream()!, 30)),
    stop: () => sender.stop(),
  };
  return {
    air,
    airplay,
    heard,
    beolink,
    sendspin: { play: () => sendspin.play(session), pause: () => sendspin.pause(session), resume: () => sendspin.resume(session), stop: () => sendspin.stop(null) },
    inStep: (): void => assert.ok(Math.abs(heard.beolink! - heard.sendspin!) < 2, `BeoLink ${heard.beolink}, Sendspin ${heard.sendspin}`),
    close: async () => {
      clearInterval(maker);
      pacer.stop();
      sender.stop();
      airStream.dispose();
      stream.dispose();
      await sendspin.dispose();
      for (const name of stubbed) delete core[name];
    },
  };
}

test('mixed group: who joins keeps to who plays already, and stays in step after a pause', async () => {
  for (const first of ['sendspin', 'beolink'] as const) {
    const { heard, beolink, sendspin, inStep, close } = await house();
    const [one, other] = first === 'sendspin' ? [sendspin, beolink] : [beolink, sendspin];
    try {
      await one.play();
      await wait(700);
      const before = heard[first]!;
      await other.play();
      await wait(900);
      inStep();
      assert.ok(Math.abs(heard[first]! - before) < 2, `${first} plays on as it did`);
      beolink.pause();
      await sendspin.pause();
      await wait(400);
      await sendspin.resume();
      beolink.resume();
      await wait(900);
      inStep();
      // What the products add to the sound themselves is made up for, whichever of the two leads.
      beolink.setDelay(40);
      await wait(900);
      const early = heard.sendspin! - heard.beolink!;
      assert.ok(Math.abs(early - 40) < 2, `BeoLink ${early} ms earlier`);
      // Whoever is left goes on where it was.
      const then = heard.beolink!;
      await sendspin.stop();
      await wait(300);
      assert.ok(Math.abs(heard.beolink! - then) < 2);
    } finally {
      await close();
    }
  }
});

test('mixed group: an AirPlay speaker keeps in step on every lane', async () => {
  for (const [lane, first] of [['ptp', 'sendspin'], ['ptp', 'airplay'], ['ntp', 'airplay'], ['raop', 'sendspin']] as const) {
    const { air, airplay, sendspin, heard, close } = await house(lane);
    const [one, other] = first === 'sendspin' ? [sendspin, airplay] : [airplay, sendspin];
    const apart = (ms: number, when: string): void => {
      const early = heard.sendspin! - heard.airplay!;
      assert.ok(Math.abs(early - ms) < 5, `${lane}, ${first} first, ${when}: AirPlay ${early} ms earlier, not ${ms}`);
    };
    try {
      await one.play();
      await wait(700);
      await other.play();
      await wait(1500);
      apart(0, 'joined');
      airplay.pause();
      await sendspin.pause();
      await wait(400);
      await sendspin.resume();
      await airplay.resume();
      await wait(1500);
      apart(0, 'after a pause');
      air.delay = 40;
      await wait(1200);
      apart(40, 'with a delay');
      const then = heard.airplay!;
      await sendspin.stop();
      await wait(300);
      assert.ok(Math.abs(heard.airplay! - then) < 5, `${lane}: plays on where it was`);
    } finally {
      await close();
    }
  }
});

test('mixed group: an AirPlay session that went on after a pause keeps to another room without opening anew', async () => {
  const { air, airplay, sendspin, heard, close } = await house('ptp');
  try {
    air.together = false;
    await airplay.play();
    await wait(300);
    airplay.pause();
    await wait(300);
    await airplay.resume();
    await wait(300);
    assert.equal(air.opened, 1, 'alone the session stays');
    air.together = true;
    await sendspin.play();
    await wait(1500);
    assert.equal(air.opened, 1, 'the resumed session is back on its timeline');
    assert.ok(Math.abs(heard.airplay! - heard.sendspin!) < 5, `AirPlay ${heard.airplay}, Sendspin ${heard.sendspin}`);
  } finally {
    await close();
  }
});

test('in step: music that comes too late is asked for later, and the one that leads makes room once', async () => {
  let now = 0;
  const clock = new MusicClock(() => now);
  const stream = new PassThrough();
  setPlaceOf(stream, { clock, start: 0 });
  const ring = new PcmRing();
  ring.attach(stream);
  const source = new InStepSource(ring, { isWanted: () => true, delayMs: () => 0 }, () => now);
  const leader = {};
  // The leader has the music sound 300 ms from when it is made; this speaker wants it 500 ms ahead.
  const size = 352 * 4;
  const step = (352 * 1000) / RATE;
  let made = 0;
  const run = async (ms: number): Promise<number> => {
    let sounded = 0;
    for (const end = now + ms; now < end; now += step) {
      stream.write(Buffer.alloc(size, 1));
      if (made++ % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
      clock.lead(leader, now / 1000, now + 300 + shifted);
      if (source.take(size, now + 500)!.some((byte) => byte !== 0)) sounded++;
    }
    return sounded;
  };
  let shifted = 0;
  assert.equal(await run(2500), 0);
  shifted = clock.takeLater(leader);
  assert.ok(shifted >= 200 && shifted < 700, `${shifted} ms later`);
  assert.equal(clock.takeLater(leader), 0);
  await run(500);
  assert.ok((await run(1000)) > 100, 'heard from then on');
  assert.equal(clock.takeLater(leader), 0);
});

test('music clock: one leads, and another only once that one left or fell silent', () => {
  let now = 0;
  const clock = new MusicClock(() => now);
  const [a, b] = [{}, {}];
  assert.equal(clock.momentOf(b, 0), null);
  clock.lead(a, 10, 5000);
  clock.lead(b, 10, 9000);
  assert.deepEqual([clock.momentOf(a, 12), clock.momentOf(b, 12), clock.isFollowed], [null, 7000, true]);
  clock.leave(b);
  assert.equal(clock.momentOf(b, 10), 5000);
  clock.leave(a);
  assert.equal(clock.momentOf(b, 10), null);
  clock.lead(b, 10, 9000);
  now = 4000;
  assert.deepEqual([clock.momentOf(a, 10), clock.isFollowed], [null, false]);
});
