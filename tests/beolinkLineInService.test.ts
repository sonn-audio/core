import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { BeolinkLineInService, type BeolinkLineInProduct } from '../src/adapters/inputs/linein/beolinkLineInService';
import { LineInIngestRegistry } from '../src/adapters/inputs/linein/lineInIngestRegistry';

const CORE = '3051.1293042.12345678@products.bang-olufsen.com';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeProduct extends EventEmitter {
  commands: string[] = [];
  running = false;
  start(): void {
    this.running = true;
  }
  stop(): void {
    this.running = false;
  }
  async command(command: string): Promise<void> {
    this.commands.push(command);
  }
  async choose(id: string): Promise<void> {
    this.commands.push(id);
  }
  async sources(): Promise<object[]> {
    const one = (key: string, name: string, type: string, shareable: boolean) => ({ id: `${key}:${CORE}`, jid: CORE, name, type, product: 'Beosound Core', shareable });
    return [one('linein', 'Line-In', 'LINE IN', true), one('beoradio', 'B&O Radio', 'BEO RADIO', true), one('spotify', 'Spotify', 'SPOTIFY', false)];
  }
}

function house() {
  const events: string[] = [];
  const signals: (boolean | null)[] = [];
  const shown: object[] = [];
  const products: FakeProduct[] = [];
  const registry = new LineInIngestRegistry();
  const radio = { id: 'radio', name: 'Radio', source: { type: 'beolink', jid: CORE, product: 'Beosound Core', source: 'beoradio', sourceName: 'B&O Radio', sourceType: 'BEO RADIO' } };
  const world = { known: [] as string[], searches: 0, playing: false, chosen: false, sound: (_on: boolean): void => undefined, signal: null as object | null, inputs: [radio, { id: 'jack', name: 'Jack', source: { type: 'ingest' } }] as object[], end: (_dismissed: boolean): void => undefined, stream: new PassThrough() };
  const service = new BeolinkLineInService({
    configPort: { getConfig: () => ({ zones: [{ id: 12, name: 'Core', output: { id: 'beolink', jid: CORE } }, { id: 9, name: 'Other' }], inputs: { lineIn: { inputs: world.inputs } } }) } as never,
    network: {
      products: () => world.known,
      open: () => (events.push('place'), { release: () => void events.push('no place') }),
      addressOf: () => '192.0.2.7',
      listenForSignal: async (_place, { jid, source }, signal, onSignal, onEnd) => {
        events.push(`listen ${source.id} ${jid === CORE}`);
        world.end = onEnd;
        world.signal = signal;
        world.sound = (on) => {
          if (on) world.stream = new PassThrough();
          onSignal(on ? { kind: 'pipe', path: 'x', sampleRate: 44_100, stream: world.stream, heardAlong: { nextAt: () => 42, bySpeaker: true } } : null);
        };
        if (!signal) world.sound(true);
        return async () => void events.push('leave');
      },
    },
    registry,
    onSignal: (_id, signal) => void signals.push(signal),
    restMs: 40,
    isPlaying: () => world.playing,
    isChosen: () => world.chosen,
    show: (_id, track) => void shown.push(track),
    findProducts: async () => ((world.searches += 1), [{ jid: CORE, host: '192.0.2.7', name: 'Core' }, { jid: '3051.1293042.90000001@products.bang-olufsen.com', host: '192.0.2.1', name: 'test2' }]),
    openProduct: () => {
      const product = new FakeProduct();
      products.push(product);
      return product as unknown as BeolinkLineInProduct;
    },
  });
  return { service, registry, world, events, signals, shown, products };
}

test('BeoLink line-in: a source of a product is heard for as long as a room plays it, with its moments', async () => {
  const { service, registry, world, events } = house();
  service.start();
  service.refresh();
  assert.deepEqual(events, ['place']);
  service.requestStart('jack');
  service.requestStart('radio');
  service.requestStart('radio');
  await wait(5);
  assert.deepEqual(events, ['place', 'listen beoradio true']);
  const session = registry.getSession('radio')!;
  assert.deepEqual([session.stream === world.stream, session.format?.sampleRate, session.nextAt?.()], [true, 44_100, 42]);
  // A room that starts it anew, and one that goes while another plays on.
  service.requestStop('radio');
  service.requestStart('radio');
  await wait(1600);
  world.playing = true;
  service.requestStop('radio');
  await wait(1600);
  assert.equal(events.length, 2);
  world.playing = false;
  service.requestStop('radio');
  await wait(1600);
  assert.deepEqual([events.at(-1), registry.getSession('radio')], ['leave', null]);
  world.inputs = [];
  service.refresh();
  assert.equal(events.at(-1), 'no place');
  service.stop();
});

test('BeoLink line-in: a radio shows its station and takes commands, and is not asked again when taken out there', async () => {
  const { service, registry, world, events, shown, products } = house();
  service.start();
  service.requestStart('radio');
  await wait(5);
  const [product] = products;
  product!.emit('news', { type: 'station', name: 'What was on before' });
  product!.emit('news', { type: 'source', source: { id: `beoradio:${CORE}` } });
  product!.emit('news', { type: 'station', name: 'Radio 1', text: 'Het nieuws' });
  assert.deepEqual(shown, [{ title: 'Radio 1', artist: 'Het nieuws', album: '', coverurl: '' }]);
  assert.deepEqual([service.command('radio', 'next'), service.command('radio', 'start'), service.command('jack', 'next')], [true, true, false]);
  assert.deepEqual(product!.commands, ['next']);
  world.end(true);
  await wait(5);
  assert.deepEqual([registry.getSession('radio'), product!.running, events.length], [null, false, 2]);
  service.stop();
});

test('BeoLink line-in: in the room of the product itself the product goes to its own source', () => {
  const { service, events, products } = house();
  service.start();
  assert.deepEqual([service.playOnSpeaker(9, 'radio'), service.playOnSpeaker(12, 'jack'), service.playOnSpeaker(12, 'radio')], [false, false, true]);
  assert.deepEqual([products.map(({ commands }) => commands), events], [[[`beoradio:${CORE}`]], ['place']]);
  service.stop();
});

test('BeoLink line-in: what can be made one are the sources a product lets others hear, not our own rooms', async () => {
  const { service, world } = house();
  const sources = [
    { jid: CORE, product: 'Beosound Core', source: 'linein', name: 'Line-In', type: 'LINE IN' },
    { jid: CORE, product: 'Beosound Core', source: 'beoradio', name: 'B&O Radio', type: 'BEO RADIO' },
  ];
  assert.deepEqual(await service.sources(), sources);
  assert.equal(world.searches, 1);
  world.known = [CORE];
  assert.deepEqual(await service.sources(), sources);
  assert.equal(world.searches, 1, 'no search for what the network knows already');
});

test('BeoLink line-in: without a sound there is no signal, and it is back with the sound while a room waits for it', async () => {
  const { service, registry, world, events } = house();
  const turntable = (settings: object) => [{ id: 'turntable', name: 'Turntable', source: { type: 'beolink', jid: CORE, source: 'linein', sourceType: 'LINE IN', ...settings } }];
  world.inputs = turntable({});
  world.chosen = true;
  service.start();
  service.requestStart('turntable');
  await wait(5);
  assert.deepEqual([registry.getSession('turntable'), world.signal], [null, { thresholdDb: -60, holdMs: 2000 }]);
  world.inputs = turntable({ vad_threshold_db: -50, vad_hold_ms: 8000 });
  service.refresh();
  assert.deepEqual(world.signal, { thresholdDb: -50, holdMs: 8000 });
  world.sound(true);
  assert.equal(registry.getSession('turntable')?.stream, world.stream);
  world.sound(false);
  service.requestStop('turntable');
  assert.equal(registry.getSession('turntable'), null);
  await wait(1600);
  world.sound(true);
  assert.ok(registry.getSession('turntable'));
  assert.deepEqual(events, ['place', 'listen linein true']);
  // Nobody waits any more.
  world.sound(false);
  world.chosen = false;
  service.requestStop('turntable');
  await wait(1600);
  assert.equal(events.at(-1), 'leave');
  service.stop();
});

test('BeoLink line-in: a turntable that is put on is noticed without a room, and left alone after a long silence', async () => {
  const { service, registry, world, events, signals, products } = house();
  world.inputs = [{ id: 'turntable', name: 'Turntable', source: { type: 'beolink', jid: CORE, source: 'linein', sourceType: 'LINE IN' } }];
  service.start();
  service.refresh();
  const [product] = products;
  const on = (source: string, state: string) => product!.emit('news', { type: 'source', source: { id: `${source}:${CORE}`, name: source }, state });
  // On something else it is not asked for its line input.
  on('spotify', 'play');
  await wait(5);
  assert.deepEqual([events, signals.at(-1)], [['place'], false]);
  on('linein', 'play');
  await wait(5);
  assert.deepEqual([events.at(-1), signals.at(-1)], ['listen linein true', false]);
  world.sound(true);
  await wait(60);
  assert.deepEqual([events.at(-1), signals.at(-1), registry.getSession('turntable')], ['listen linein true', true, null]);
  world.sound(false);
  assert.equal(signals.at(-1), false);
  await wait(60);
  assert.deepEqual([events.at(-1), signals.at(-1)], ['leave', null]);
  // That it is still on it is no reason to begin again; that it goes to it anew is.
  on('linein', 'play');
  await wait(5);
  assert.equal(events.at(-1), 'leave');
  on('linein', 'stop');
  assert.equal(signals.at(-1), false);
  on('linein', 'play');
  await wait(5);
  assert.equal(events.at(-1), 'listen linein true');
  service.stop();
  await wait(5);
  assert.deepEqual([events.includes('no place'), events.at(-1), product!.running], [true, 'leave', false]);
});

test('BeoLink line-in: a product that is switched off is let go, and heard again once it is back on its source', async () => {
  const { service, registry, world, events, signals, products } = house();
  world.inputs = [{ id: 'turntable', name: 'Turntable', source: { type: 'beolink', jid: CORE, source: 'linein', sourceType: 'LINE IN' } }];
  world.chosen = true;
  service.start();
  const [doorman] = products;
  const on = (id: string, state?: string) => doorman!.emit('news', { type: 'source', source: { id }, state });
  on('');
  service.requestStart('turntable');
  await wait(5);
  on(`linein:${CORE}`, 'play');
  await wait(5);
  assert.deepEqual(events, ['place', 'listen linein true'], 'listening is what brought it there');
  world.sound(true);
  on('');
  // As the room does when its sound ends.
  service.requestStop('turntable');
  assert.deepEqual([events.at(-1), signals.at(-1), registry.getSession('turntable')], ['leave', false, null]);
  await wait(1600);
  on(`linein:${CORE}`, 'play');
  await wait(5);
  assert.equal(events.at(-1), 'listen linein true');
  world.sound(true);
  assert.ok(registry.getSession('turntable'));
  // With no room on it any more it is only listened to for a signal.
  world.chosen = false;
  on('');
  service.requestStop('turntable');
  await wait(1600);
  const before = events.length;
  on(`linein:${CORE}`, 'play');
  await wait(5);
  world.sound(true);
  assert.deepEqual([events.slice(before), registry.getSession('turntable')], [['listen linein true'], null]);
  service.stop();
});
