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
  const shown: object[] = [];
  const products: FakeProduct[] = [];
  const registry = new LineInIngestRegistry();
  const radio = { id: 'radio', name: 'Radio', source: { type: 'beolink', jid: CORE, product: 'Beosound Core', source: 'beoradio', sourceName: 'B&O Radio' } };
  const world = { known: [] as string[], searches: 0, playing: false, inputs: [radio, { id: 'jack', name: 'Jack', source: { type: 'ingest' } }] as object[], end: (_dismissed: boolean): void => undefined, stream: new PassThrough() };
  const service = new BeolinkLineInService({
    configPort: { getConfig: () => ({ zones: [{ id: 12, name: 'Core', output: { id: 'beolink', jid: CORE } }, { id: 9, name: 'Other' }], inputs: { lineIn: { inputs: world.inputs } } }) } as never,
    network: {
      products: () => world.known,
      open: () => (events.push('place'), { release: () => void events.push('no place') }),
      addressOf: () => '192.0.2.7',
      listenAlong: async (_place, { jid, source }, rooms, onEnd) => {
        events.push(`listen ${source.id} ${jid === CORE} ${rooms.length}`);
        world.end = onEnd;
        world.stream = new PassThrough();
        return { playbackSource: { kind: 'pipe', path: 'x', sampleRate: 44_100, stream: world.stream, heardAlong: { nextAt: () => 42, bySpeaker: true } }, stop: async () => void events.push('leave') };
      },
    },
    registry,
    isPlaying: () => world.playing,
    show: (_id, track) => void shown.push(track),
    findProducts: async () => ((world.searches += 1), [{ jid: CORE, host: '192.0.2.7', name: 'Core' }, { jid: '3051.1293042.90000001@products.bang-olufsen.com', host: '192.0.2.1', name: 'test2' }]),
    openProduct: () => {
      const product = new FakeProduct();
      products.push(product);
      return product as unknown as BeolinkLineInProduct;
    },
  });
  return { service, registry, world, events, shown, products };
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
  assert.deepEqual(events, ['place', 'listen beoradio true 0']);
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
