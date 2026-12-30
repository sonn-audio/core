import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { LineInIngestRegistry } from '../src/adapters/inputs/linein/lineInIngestRegistry';
import { RecordSoundService, type Lying } from '../src/adapters/inputs/linein/recordSoundService';
import { PassageMeter, balanceOf, loudnessRange } from '../src/application/audio/passageMeter';

const FORMAT = { sampleRate: 8000, channels: 2, bitDepth: 16 };

/** A tone of 1 kHz, for so many seconds at each of these levels in dB, the right side `lean` dB louder. */
function tone(levels: Array<[db: number, seconds: number]>, lean = 0): Buffer {
  const parts = levels.map(([db, seconds]) => {
    const pcm = Buffer.alloc(seconds * FORMAT.sampleRate * 4);
    for (let i = 0; i < seconds * FORMAT.sampleRate; i += 1) {
      const sample = 32_767 * 10 ** (db / 20) * Math.sin((2 * Math.PI * 1000 * i) / FORMAT.sampleRate);
      pcm.writeInt16LE(Math.round(sample), i * 4);
      pcm.writeInt16LE(Math.round(sample * 10 ** (lean / 20)), i * 4 + 2);
    }
    return pcm;
  });
  return Buffer.concat(parts);
}

function heard(pcm: Buffer) {
  const meter = new PassageMeter(FORMAT);
  for (let at = 0; at < pcm.length; at += 4099) meter.feed(pcm.subarray(at, at + 4099));
  return meter.take();
}

test('the loudness range is that between the quiet and the loud passages', () => {
  // The first signals of EBU Tech 3342, which have to give 10 and 5 LU.
  assert.ok(Math.abs(loudnessRange(heard(tone([[-20, 20], [-30, 20]])))! - 10) <= 1);
  assert.ok(Math.abs(loudnessRange(heard(tone([[-20, 20], [-15, 20]])))! - 5) <= 1);
  // But for the seconds that have a bit of both.
  assert.ok(loudnessRange(heard(tone([[-20, 40], [-60, 40]])))! < 1, 'what is far below the rest is no passage');
  assert.equal(loudnessRange(heard(Buffer.alloc(FORMAT.sampleRate * 40))), null);
});

test('the balance is how much louder the right side is', () => {
  assert.ok(Math.abs(balanceOf(heard(tone([[-20, 5]], 1.5)))! - 1.5) < 0.02);
  assert.equal(balanceOf(heard(Buffer.alloc(FORMAT.sampleRate * 8))), null);
});

async function player() {
  const file = join(await mkdtemp(join(tmpdir(), 'sonn-sound-')), 'sound.json');
  const registry = new LineInIngestRegistry();
  const clock = { at: 1_000_000 };
  let on: Lying | null = null;
  const make = () =>
    new RecordSoundService(registry, { file, collects: (id) => id === 'table', lying: () => on, formatOf: () => FORMAT, everyMs: 5, now: () => clock.at });
  const service = make();
  service.start();
  const wait = () => new Promise((resolve) => setTimeout(resolve, 25));
  let source: PassThrough;
  return {
    service,
    make,
    clock,
    start: () => {
      source = new PassThrough({ highWaterMark: 1 << 28 });
      registry.start('table', source, { format: { ...FORMAT, pcmFormat: 's16le' }, nextAt: () => 0 });
      source.resume();
    },
    sounds: async (pcm: Buffer) => {
      source.write(pcm);
      await wait();
    },
    lies: async (lying: Lying | null) => {
      on = lying;
      await wait();
    },
    stop: () => registry.stop('table'),
  };
}

test('what was heard before a record was known is of that record, and is kept', async () => {
  const { service, make, start, sounds, lies, stop } = await player();
  start();
  await sounds(tone([[-20, 310], [-30, 310]]));
  assert.equal(service.rangeOf('table', 'a'), null);
  await lies({ id: 'a', at: 1 });
  assert.ok(Math.abs(service.rangeOf('table', 'a')! - 10) <= 1);
  stop();
  await service.stop();
  const again = make();
  await again.load();
  assert.equal(again.rangeOf('table', 'a'), service.rangeOf('table', 'a'));
});

test('what was heard while another record turned out to lie there is of neither', async () => {
  const { service, start, sounds, lies } = await player();
  await lies({ id: 'a', at: 1 });
  start();
  await sounds(tone([[-20, 620]]));
  await lies({ id: 'b', at: 2 });
  await lies({ id: 'b', at: 3 });
  assert.equal(service.rangeOf('table', 'a'), null);
  assert.equal(service.rangeOf('table', 'b'), null);
  await service.stop();
});

test('the balance of a player takes three records, and one that leans over does not count', async () => {
  const { service, clock, start, sounds, lies } = await player();
  start();
  let at = 0;
  const play = async (id: string, lean: number): Promise<void> => {
    await lies(null);
    await sounds(tone([[-20, 301]], lean));
    await lies({ id, at: (at += 1) });
  };
  await play('a', 1);
  await play('b', 6);
  assert.equal(service.balanceOf('table'), null);
  await play('c', 1.2);
  assert.deepEqual(service.balanceOf('table'), { difference: 1.2, records: 3 });
  // Set right: what was heard of it another day takes the place of what was.
  clock.at += 2 * 3_600_000;
  await play('a', 0);
  await play('c', 0);
  assert.deepEqual(service.balanceOf('table'), { difference: 0, records: 3 });
  await service.stop();
});
