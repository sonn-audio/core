import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { LineInIngestRegistry } from '../src/adapters/inputs/linein/lineInIngestRegistry';
import { PlatterSpeedService } from '../src/adapters/inputs/linein/platterSpeedService';
import { PlatterSpeedMeter } from '../src/application/audio/platterSpeed';

const FORMAT = { sampleRate: 8000, channels: 2, bitDepth: 16 };

/** Music with a beat over the noise of a groove; `rpm` adds what comes back with every turn, as a warp and rumble do. */
function sound(seconds: number, rpm: number | null): Buffer {
  let seed = 1;
  const noise = (): number => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647 - 0.5) * 2;
  const pcm = Buffer.alloc(seconds * FORMAT.sampleRate * 4);
  for (let i = 0; i < seconds * FORMAT.sampleRate; i += 1) {
    const t = i / FORMAT.sampleRate;
    const music = 0.2 * Math.sin(2 * Math.PI * 220 * t) * (1 + Math.sin(2 * Math.PI * 1.9 * t)) + 0.05 * noise();
    let turn = 0;
    if (rpm) for (let n = 1; n <= 20; n += 1) turn += (0.0006 + 0.0004 * Math.sin(n * 5)) * Math.sin(2 * Math.PI * n * (rpm / 60) * t + n * n);
    pcm.writeInt16LE(Math.round((music + turn) * 32_767), i * 4);
    pcm.writeInt16LE(Math.round((music + turn / 2) * 32_767), i * 4 + 2);
  }
  return pcm;
}

function measured(pcm: Buffer) {
  const meter = new PlatterSpeedMeter(FORMAT);
  // Pieces that do not end on a frame, as a network makes them.
  for (let at = 0; at < pcm.length; at += 4099) meter.feed(pcm.subarray(at, at + 4099));
  return meter.measure();
}

test('the speed of a record is heard from what comes back with every turn', () => {
  for (const [rpm, nominal, deviation] of [[33.33, 33.33, 0], [33.8, 33.33, 1.4], [44.55, 45, -1], [78.26, 78, 0]] as const) {
    const speed = measured(sound(65, rpm));
    assert.equal(speed?.nominal, nominal, `at ${rpm}`);
    assert.ok(Math.abs(speed.rpm - rpm) < 0.05, `${speed.rpm} for ${rpm}`);
    assert.ok(Math.abs(speed.deviation - deviation) < 0.15, `${speed.deviation}% for ${deviation}%`);
  }
});

test('a sound without turns in it has no speed, nor one that was heard only shortly', () => {
  assert.equal(measured(sound(65, null)), null);
  assert.equal(measured(sound(30, 33.33)), null);
});

test('a turntable is listened along to for as long as it plays, without setting its sound going', async () => {
  const registry = new LineInIngestRegistry();
  const service = new PlatterSpeedService(registry, { isTurntable: (id) => id === 'table', formatOf: () => FORMAT, everyMs: 5 });
  service.start();
  const play = (id: string): PassThrough => {
    const source = new PassThrough({ highWaterMark: 1 << 24 });
    registry.start(id, source, { format: { ...FORMAT, pcmFormat: 's16le' }, nextAt: () => 0 });
    return source;
  };
  const [table, tape] = [play('table'), play('tape')];
  assert.equal(table.readableFlowing, null, 'a room that comes later misses nothing');
  const pcm = sound(45, 45);
  for (const source of [table, tape]) {
    source.resume();
    source.write(pcm);
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(service.speedOf('table')?.nominal, 45);
  assert.equal(service.speedOf('tape'), null, 'no turntable');

  registry.stop('table');
  assert.equal(service.speedOf('table'), null);
  assert.equal(table.listenerCount('data'), 0);
  service.stop();
});
