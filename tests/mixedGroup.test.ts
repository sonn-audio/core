import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Roles, sendspinCore, type SendspinSession } from '@sonn-audio/node-sendspin';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { AirplayStreamSession } from '../src/adapters/outputs/airplay/airplayStreamSession';
import { PcmRing } from '../src/adapters/outputs/airplay/pcmRing';
import { BeolinkPacer } from '../src/adapters/outputs/beolink/beolinkPacer';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import { RollingBuffer } from '../src/engine/rollingBuffer';
import { SubscriberFanout } from '../src/engine/subscriberFanout';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { MusicClock } from '../src/ports/types/musicClock';

const RATE = 44_100;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FORMAT = { profile: 'pcm', startedAt: 1, sampleRate: RATE, channels: 2, pcmBitDepth: 16, subscribers: 1 };

/** Music whose every frame says which one it is, a second ahead, with an output of each kind on it. */
async function house() {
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
  const heard: { beolink: number | null; sendspin: number | null } = { beolink: null, sendspin: null };
  const note = (kind: 'beolink' | 'sendspin', pcm: Buffer, at: number): void => {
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
  return {
    heard,
    beolink,
    sendspin: { play: () => sendspin.play(session), pause: () => sendspin.pause(session), resume: () => sendspin.resume(session), stop: () => sendspin.stop(null) },
    inStep: (): void => assert.ok(Math.abs(heard.beolink! - heard.sendspin!) < 2, `BeoLink ${heard.beolink}, Sendspin ${heard.sendspin}`),
    close: async () => {
      clearInterval(maker);
      pacer.stop();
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
