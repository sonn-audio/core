import assert from 'node:assert/strict';
import { test } from './testHarness';
import { PcmResampler } from '../src/shared/audio/pcmResampler';

/** A second of a sine on the left and silence on the right, in pieces that cut through frames. */
async function convert(sampleRate: number, pcmBitDepth: number, hertz: number) {
  const bytes = pcmBitDepth / 8;
  const input = Buffer.alloc(sampleRate * 2 * bytes);
  for (let i = 0; i < sampleRate; i++) input.writeIntLE(Math.round(Math.sin((2 * Math.PI * hertz * i) / sampleRate) * 0.5 * 2 ** (pcmBitDepth - 1)), i * 2 * bytes, bytes);
  const resampler = new PcmResampler({ sampleRate, channels: 2, pcmBitDepth }, 44_100);
  const out: Buffer[] = [];
  resampler.on('data', (chunk: Buffer) => out.push(chunk));
  for (let at = 0; at < input.length; at += 4099) resampler.write(input.subarray(at, at + 4099));
  resampler.end();
  await new Promise((resolve) => resampler.once('end', resolve));
  return Buffer.concat(out);
}

test('pcm resampler: music of another rate and depth keeps its length, pitch, level and moment', async () => {
  for (const [rate, depth] of [[48_000, 16], [48_000, 24], [96_000, 32], [88_200, 24], [44_100, 24]] as const) {
    const out = await convert(rate, depth, 1000);
    assert.ok(Math.abs(out.length / 4 - 44_100) <= 1, `${rate}: ${out.length / 4} frames`);
    let worst = 0;
    for (let i = 200; i < 43_900; i++) worst = Math.max(worst, Math.abs(out.readInt16LE(i * 4) - Math.sin((2 * Math.PI * 1000 * i) / 44_100) * 16_384));
    assert.ok(worst < 2, `${rate}/${depth}: ${worst} off`);
    assert.equal(out.readInt16LE(20_000 * 4 + 2), 0);
  }
});

test('pcm resampler: what the lower rate cannot hold is kept out, not folded back', async () => {
  const out = await convert(96_000, 24, 30_000);
  let loudest = 0;
  for (let i = 500; i < 43_600; i++) loudest = Math.max(loudest, Math.abs(out.readInt16LE(i * 4)));
  assert.ok(loudest <= 2, String(loudest));
});
