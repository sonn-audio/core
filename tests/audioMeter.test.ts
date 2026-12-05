import assert from 'node:assert/strict';
import { Jimp } from 'jimp';
import { test } from './testHarness';
import { AudioMeter, windowSizeFor } from '../src/application/audio/audioMeter';
import { derivePalette, type Rgb } from '../src/application/artwork/artworkPalette';

const SAMPLE_RATE = 48_000;
const WINDOW = 2048;

/** Build an interleaved mono 16-bit PCM buffer holding a pure sine. */
function sineMono16(freqHz: number, amp: number, samples: number): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const s = amp * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
  }
  return buf;
}

function baseOpts(extra: Partial<ConstructorParameters<typeof AudioMeter>[0]> = {}) {
  return {
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bitDepth: 16,
    rateMax: 30,
    emitLoudness: false,
    emitFpeak: false,
    emitPeak: false,
    emitPitch: false,
    ...extra,
  };
}

// --- loudness ---------------------------------------------------------------

test('visualizer: loudness rises with amplitude and is zero on silence', () => {
  const seen: number[] = [];
  const make = (amp: number): number => {
    seen.length = 0;
    const dsp = new AudioMeter(baseOpts({ emitLoudness: true, onLoudness: (v) => seen.push(v) }));
    dsp.push(sineMono16(1000, amp, WINDOW), 0);
    assert.equal(seen.length, 1, 'one full window emits exactly once');
    return seen[0]!;
  };

  const silence = (): number => {
    seen.length = 0;
    const dsp = new AudioMeter(baseOpts({ emitLoudness: true, onLoudness: (v) => seen.push(v) }));
    dsp.push(Buffer.alloc(WINDOW * 2), 0);
    return seen[0]!;
  };

  assert.equal(silence(), 0, 'silence maps to 0');
  const quiet = make(0.1);
  const loud = make(0.7);
  assert.ok(loud > quiet, `louder signal must read higher (${loud} > ${quiet})`);
  assert.ok(quiet > 0, 'audible signal must be non-zero');
});

test('visualizer: the wire value is a dB position, not an amplitude', () => {
  /*
   * The encoding consumers get wrong, in both directions. The u16 is where the level sits in the
   * [-60, 0] dBFS window, linear in dB — not a linear amplitude. A client that takes 20·log10 of it
   * reads a true -20 dBFS as -3.5 and paints it at 94% of the height, so everything looks clipped
   * and a solo voice draws the same flat wall as a full mix. (That is exactly what the player did.)
   *
   * Pinned by measuring known levels: halving the amplitude is -6 dB, which must move the value by
   * a tenth of full scale (6 of the 60 dB window) — a linear-amplitude encoding would halve it.
   */
  const levelOf = (amp: number): number => {
    let seen = -1;
    const dsp = new AudioMeter(baseOpts({ emitLoudness: true, onLoudness: (v) => { seen = v; } }));
    dsp.push(sineMono16(1000, amp, WINDOW), 0);
    return seen;
  };
  const toDb = (value: number): number => -60 + (value / 65535) * 60;

  // A full-scale sine is -3.01 dBFS RMS. Nothing may ever read above it.
  const full = toDb(levelOf(1));
  assert.ok(Math.abs(full - -3.01) < 0.6, `full-scale sine reads ${full.toFixed(2)} dBFS (expect ~-3)`);

  const half = toDb(levelOf(0.5));
  assert.ok(Math.abs(half - (full - 6.02)) < 0.3, `halving amplitude is -6 dB (${full.toFixed(2)} -> ${half.toFixed(2)})`);

  // And the encoding is linear in dB: equal dB steps are equal steps in the value.
  const steps = [1, 0.5, 0.25, 0.125].map(levelOf);
  const deltas = steps.slice(1).map((v, i) => steps[i]! - v);
  for (const delta of deltas) {
    assert.ok(
      Math.abs(delta - (6.02 / 60) * 65535) < 400,
      `each -6 dB step moves ~${((6.02 / 60) * 65535).toFixed(0)} counts, got ${delta.toFixed(0)}`,
    );
  }
});

test('visualizer rc2: loudness is K-weighted, as BS.1770 hears it', () => {
  // The shelf lifts the treble by about 4 dB and the RLB high-pass cuts the rumble; 1 kHz is the
  // reference the -0.691 dB offset cancels against.
  const levelAt = (freq: number): number => {
    let seen = -1;
    const dsp = new AudioMeter(baseOpts({ emitLoudness: true, onLoudness: (v) => { seen = v; } }));
    dsp.push(sineMono16(freq, 0.5, WINDOW * 4), 0);
    return -60 + (seen / 65535) * 60;
  };
  const reference = levelAt(1000);
  assert.ok(Math.abs(reference - -9.03) < 0.2, `a -6 dBFS 1 kHz sine reads ${reference.toFixed(2)} dB (expect -9.03)`);
  const treble = levelAt(10_000) - reference;
  assert.ok(Math.abs(treble - 3.3) < 0.3, `10 kHz reads ${treble.toFixed(2)} dB above 1 kHz (expect ~+3.3)`);
  const rumble = levelAt(20) - reference;
  assert.ok(rumble < -10, `20 Hz reads ${rumble.toFixed(2)} dB below 1 kHz (expect < -10)`);
});

test('visualizer rc2: loudness is measured over a whole frame interval when rate_max is low', () => {
  // At 5 frames a second the reading covers 200 ms: a 100 ms burst in it reads 3 dB under its level.
  let seen = -1;
  const dsp = new AudioMeter(baseOpts({ rateMax: 5, emitLoudness: true, onLoudness: (v) => { seen = v; } }));
  dsp.push(Buffer.alloc(SAMPLE_RATE / 10 * 2), 0);
  dsp.push(sineMono16(1000, 0.5, SAMPLE_RATE / 10), 200_000);
  const level = -60 + (seen / 65535) * 60;
  assert.ok(Math.abs(level - (-9.03 - 3.01)) < 0.3, `reads ${level.toFixed(2)} dB (expect ~-12)`);
});

// --- f_peak -----------------------------------------------------------------

test('visualizer: f_peak locates the dominant tone', () => {
  for (const freq of [440, 1000, 4000]) {
    let peakHz = -1;
    const dsp = new AudioMeter(baseOpts({ emitFpeak: true, onFpeak: (hz) => { peakHz = hz; } }));
    dsp.push(sineMono16(freq, 0.6, WINDOW), 0);
    assert.ok(Math.abs(peakHz - freq) < 25, `f_peak ${peakHz}Hz should be within a bin of ${freq}Hz`);
  }
});

test('visualizer rc2: f_peak is A-weighted, so loud bass gives way to the mid-range', () => {
  // 100 Hz at twice the amplitude of 2 kHz: 6 dB more energy, but A-weighting takes ~19 dB off it.
  const buf = Buffer.alloc(WINDOW * 2);
  for (let i = 0; i < WINDOW; i += 1) {
    const t = i / SAMPLE_RATE;
    const v = 0.5 * Math.sin(2 * Math.PI * 100 * t) + 0.25 * Math.sin(2 * Math.PI * 2000 * t);
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  let peak: [number, number] = [-1, -1];
  const dsp = new AudioMeter(baseOpts({ emitFpeak: true, onFpeak: (hz, amp) => { peak = [hz, amp]; } }));
  dsp.push(buf, 0);
  assert.ok(Math.abs(peak[0] - 2000) < 25, `f_peak ${peak[0]} Hz (expect 2000)`);

  // A-weighting is 0 dB at 1 kHz, so a full-scale sine there reads -3 dB.
  const full = new AudioMeter(baseOpts({ emitFpeak: true, onFpeak: (hz, amp) => { peak = [hz, amp]; } }));
  full.push(sineMono16(1000, 1, WINDOW), 0);
  const level = -60 + (peak[1] / 65535) * 60;
  assert.ok(Math.abs(level - -3.01) < 0.5, `a full-scale 1 kHz sine's f_peak reads ${level.toFixed(2)} dB`);
});

test('visualizer rc2: f_peak on silence is no peak, frequency and amplitude 0', () => {
  let peak: [number, number] = [-1, -1];
  const dsp = new AudioMeter(baseOpts({ emitFpeak: true, onFpeak: (hz, amp) => { peak = [hz, amp]; } }));
  dsp.push(Buffer.alloc(WINDOW * 2), 0);
  assert.deepEqual(peak, [0, 0]);
});

// --- spectrum ---------------------------------------------------------------

test('visualizer: spectrum concentrates energy in the tone band', () => {
  const nBins = 32;
  const fMin = 20;
  const fMax = 20_000;
  let bins: Uint16Array | null = null;
  const dsp = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: nBins, scale: 'lin', f_min: fMin, f_max: fMax },
    onSpectrum: (b) => { bins = Uint16Array.from(b); },
  }));
  dsp.push(sineMono16(1000, 0.6, WINDOW), 0);
  assert.ok(bins, 'spectrum frame emitted');
  const out: Uint16Array = bins;

  let argmax = 0;
  for (let i = 1; i < out.length; i += 1) if (out[i]! > out[argmax]!) argmax = i;
  assert.ok(out[argmax]! > 0, 'peak bin is non-zero');
  // Linear bin centers across [fMin,fMax]; the winning bin must straddle ~1000 Hz.
  const center = fMin + ((argmax + 0.5) / nBins) * (fMax - fMin);
  assert.ok(Math.abs(center - 1000) < (fMax - fMin) / nBins, `peak bin center ${center}Hz near 1000Hz`);
});

test('visualizer: every display bin can carry a value, however narrow its band', () => {
  /*
   * The regression this locks down: the FFT->display mapping left low display bins empty
   * because a log scale makes them narrower than the FFT's 23 Hz resolution. Measured on a
   * playing zone, 5 of 48 bars could never light up — at 40 Hz the first band is 5.3 Hz wide.
   *
   * White noise excites every band, so any bin still reading zero is unreachable by
   * construction rather than merely silent — held over several windows, because one
   * realization of noise has nulls a single-bin band can fall into.
   */
  const nBins = 48;
  const held = new Uint16Array(nBins);
  const dsp = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: nBins, scale: 'log', f_min: 40, f_max: 16_000 },
    onSpectrum: (b) => {
      for (let i = 0; i < nBins; i += 1) if (b[i]! > held[i]!) held[i] = b[i]!;
    },
  }));
  // Deterministic pseudo-noise: a fixed LCG, so a failure is reproducible.
  let seed = 12345;
  for (let w = 0; w < 8; w += 1) {
    const noise = Buffer.alloc(WINDOW * 2);
    for (let i = 0; i < WINDOW; i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise.writeInt16LE(Math.round(((seed / 0x7fffffff) * 2 - 1) * 12000), i * 2);
    }
    dsp.push(noise, w * 200_000);
  }
  const dead = [...held].map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(dead, [], 'no display bin is structurally unreachable');
});

test('visualizer: a tone lands in the display bin whose band contains it', () => {
  // Bands are log-spaced, so the check is the band's own edges rather than a linear centre.
  const nBins = 48;
  const fMin = 40;
  const fMax = 16_000;
  for (const freq of [110, 440, 2000, 8000]) {
    let bins: Uint16Array | null = null;
    const dsp = new AudioMeter(baseOpts({
      spectrum: { n_disp_bins: nBins, scale: 'log', f_min: fMin, f_max: fMax },
      onSpectrum: (b) => { bins = Uint16Array.from(b); },
    }));
    dsp.push(sineMono16(freq, 0.6, WINDOW), 0);
    const out = bins!;
    let argmax = 0;
    for (let i = 1; i < out.length; i += 1) if (out[i]! > out[argmax]!) argmax = i;
    const edge = (i: number): number => fMin * (fMax / fMin) ** (i / nBins);
    // Within one band either way: a Hann window spreads a tone over its neighbours.
    assert.ok(
      freq >= edge(argmax - 1) && freq <= edge(argmax + 2),
      `${freq}Hz peaked at bin ${argmax} (${edge(argmax).toFixed(0)}-${edge(argmax + 1).toFixed(0)}Hz)`,
    );
  }
});

test('visualizer: frequency resolution holds at high sample rates', () => {
  /*
   * The window is a duration, not a sample count. A fixed 2048 points resolves 21 Hz at 44.1 kHz
   * but only 94 Hz at 192 kHz — the whole bass register inside one FFT bin, on exactly the files
   * this server exists to pass through untouched. Scaling the window with the rate keeps the
   * resolution (and so the look of the display) the same everywhere.
   */
  for (const rate of [44_100, 48_000, 96_000, 192_000]) {
    const window = windowSizeFor(rate);
    assert.ok(Number.isInteger(Math.log2(window)), `${window} is a power of two (radix-2 FFT)`);
    const hzPerBin = rate / window;
    assert.ok(hzPerBin >= 18 && hzPerBin <= 26, `${rate} Hz resolves ${hzPerBin.toFixed(1)} Hz per bin`);
  }

  // And it holds in practice: a bass tone at 192 kHz still lands in its own band.
  const nBins = 48;
  const fMin = 40;
  const fMax = 16_000;
  const rate = 192_000;
  const window = windowSizeFor(rate);
  let bins: Uint16Array | null = null;
  const dsp = new AudioMeter({
    ...baseOpts({
      spectrum: { n_disp_bins: nBins, scale: 'log', f_min: fMin, f_max: fMax },
      onSpectrum: (b) => { bins = Uint16Array.from(b); },
    }),
    sampleRate: rate,
  });
  const tone = Buffer.alloc(window * 2);
  for (let i = 0; i < window; i += 1) {
    tone.writeInt16LE(Math.round(0.6 * Math.sin((2 * Math.PI * 110 * i) / rate) * 32767), i * 2);
  }
  dsp.push(tone, 0);
  const out = bins!;
  let argmax = 0;
  for (let i = 1; i < out.length; i += 1) if (out[i]! > out[argmax]!) argmax = i;
  const edge = (i: number): number => fMin * (fMax / fMin) ** (i / nBins);
  assert.ok(
    110 >= edge(argmax - 1) && 110 <= edge(argmax + 2),
    `110Hz at ${rate}Hz peaked at bin ${argmax} (${edge(argmax).toFixed(0)}-${edge(argmax + 1).toFixed(0)}Hz)`,
  );
});

test('visualizer: level survives channels in opposite phase', () => {
  /*
   * L and R inverted is what a hard-panned or deliberately wide stereo mix looks like at
   * some frequencies. The mid mix cancels it to nothing; the level must not, or the meter
   * reads silence over music.
   */
  const samples = WINDOW;
  const buf = Buffer.alloc(samples * 2 * 2);
  for (let i = 0; i < samples; i += 1) {
    const s = Math.round(0.5 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE) * 32767);
    buf.writeInt16LE(s, i * 4);
    buf.writeInt16LE(-s, i * 4 + 2);
  }
  let loudness = -1;
  const dsp = new AudioMeter(baseOpts({
    channels: 2,
    emitLoudness: true,
    onLoudness: (v) => { loudness = v; },
  }));
  dsp.push(buf, 0);
  assert.ok(loudness > 0, `anti-phase stereo must still read a level (got ${loudness})`);
});

test('visualizer rc2: the spectrum is not smoothed across windows', () => {
  // roles/visualizer/v1.md: a server SHOULD NOT smooth a value with other windows' values.
  const frames: Uint16Array[] = [];
  const dsp = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: 16, scale: 'log', f_min: 40, f_max: 16_000 },
    onSpectrum: (b) => frames.push(Uint16Array.from(b)),
  }));
  dsp.push(sineMono16(1000, 0.6, WINDOW), 0);
  dsp.push(Buffer.alloc(WINDOW * 2), 100_000);
  assert.ok(Math.max(...frames[0]!) > 0);
  assert.deepEqual([...frames[1]!], new Array(16).fill(0), 'a silent window reads silent');
});

test('visualizer rc2: a display bin sums the power in its band', () => {
  // A full-scale sine is -3 dB, and one wide band holding all of it reads that.
  let bins: Uint16Array | null = null;
  const dsp = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: 4, scale: 'lin', f_min: 0, f_max: 24_000 },
    onSpectrum: (b) => { bins = Uint16Array.from(b); },
  }));
  dsp.push(sineMono16(1000, 1, WINDOW), 0);
  const level = -60 + (bins![0]! / 65535) * 60;
  assert.ok(Math.abs(level - -3.01) < 0.2, `the band holding a full-scale sine reads ${level.toFixed(2)} dB`);
});

test('visualizer rc2: bins past Nyquist read 0, and a log f_min below 1 Hz counts as 1 Hz', () => {
  let bins: Uint16Array | null = null;
  const past = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: 4, scale: 'lin', f_min: 0, f_max: 40_000 },
    onSpectrum: (b) => { bins = Uint16Array.from(b); },
  }));
  past.push(sineMono16(1000, 0.6, WINDOW), 0);
  assert.ok(bins![0]! > 0);
  assert.equal(bins![3], 0, '30-40 kHz lies entirely past 24 kHz');

  // Edges at 1, 100 and 10000 Hz: a 1 kHz tone is in the upper bin, and nothing is NaN.
  const log = new AudioMeter(baseOpts({
    spectrum: { n_disp_bins: 2, scale: 'log', f_min: 0, f_max: 10_000 },
    onSpectrum: (b) => { bins = Uint16Array.from(b); },
  }));
  log.push(sineMono16(1000, 0.6, WINDOW), 0);
  assert.ok(bins![1]! > bins![0]!, `the tone reads in 100-10000 Hz (${[...bins!]})`);
});

test('visualizer rc2: the spectrum averages the channels\' power, so opposite phase still shows', () => {
  const buf = Buffer.alloc(WINDOW * 4);
  for (let i = 0; i < WINDOW; i += 1) {
    const s = Math.round(0.5 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE) * 32767);
    buf.writeInt16LE(s, i * 4);
    buf.writeInt16LE(-s, i * 4 + 2);
  }
  let bins: Uint16Array | null = null;
  const dsp = new AudioMeter(baseOpts({
    channels: 2,
    spectrum: { n_disp_bins: 8, scale: 'log', f_min: 40, f_max: 16_000 },
    onSpectrum: (b) => { bins = Uint16Array.from(b); },
  }));
  dsp.push(buf, 0);
  const level = -60 + (Math.max(...bins!) / 65535) * 60;
  assert.ok(Math.abs(level - -9.03) < 0.5, `anti-phase tone reads ${level.toFixed(2)} dB (expect ~-9)`);
});

// --- pitch ------------------------------------------------------------------

test('visualizer: pitch tracks a tone to the right MIDI note', () => {
  // 220 Hz == A3 == MIDI 57; the wire value is MIDI in 8.8 fixed point.
  let midiQ88 = -1;
  let confidence = -1;
  const dsp = new AudioMeter(baseOpts({ emitPitch: true, onPitch: (m, c) => { midiQ88 = m; confidence = c; } }));
  dsp.push(sineMono16(220, 0.6, WINDOW), 0);
  assert.ok(midiQ88 > 0, 'pitch emitted for a voiced tone');
  const midi = midiQ88 / 256;
  assert.ok(Math.abs(midi - 57) < 1, `detected MIDI ${midi.toFixed(2)} within a semitone of 57 (A3)`);
  assert.ok(confidence > 0, 'confidence reported');
});

test('visualizer: pitch is gated out on silence', () => {
  let emitted = false;
  const dsp = new AudioMeter(baseOpts({ emitPitch: true, onPitch: () => { emitted = true; } }));
  dsp.push(Buffer.alloc(WINDOW * 2), 0);
  assert.equal(emitted, false, 'unvoiced/silent input emits no pitch');
});

// --- peak (onset) -----------------------------------------------------------

/** `ms` of a 1 kHz mono sine at `amp`, starting at sample `from` so consecutive pieces join up. */
function sineAt(amp: number, ms: number, from: number): Buffer {
  const samples = Math.round((SAMPLE_RATE * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const s = amp * Math.sin((2 * Math.PI * 1000 * (from + i)) / SAMPLE_RATE);
    buf.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return buf;
}

test('visualizer rc2: peak fires on a 2 dB rise over the last 300 ms, not on steady level', () => {
  const peaks: Array<[number, number]> = [];
  const dsp = new AudioMeter(baseOpts({ emitPeak: true, onPeak: (s, ts) => peaks.push([s, ts]) }));
  // 400 ms steady: a baseline, and no onset.
  dsp.push(sineAt(0.1, 400, 0), 0);
  assert.equal(peaks.length, 0, 'steady level produces no onset');
  // Four times the amplitude, 16 times the energy, from 400 ms on.
  dsp.push(sineAt(0.4, 200, SAMPLE_RATE * 0.4), 400_000);
  // Each centred in the 40 ms that tripped it, 80 ms apart, until the 300 ms average has caught up
  // with the new level: at 560 ms the baseline is half loud and the rise is down to 3 dB.
  assert.deepEqual(peaks.map(([, at]) => at), [400_000, 480_000, 560_000]);
  // The first check after the rise sees 20 ms loud of its 40: energy 8.5 times the baseline.
  assert.equal(peaks[0]![0], 255);
  assert.ok(peaks[2]![0] < peaks[1]![0] && peaks[1]![0] < peaks[0]![0], 'weaker as the baseline rises');
});

test('visualizer rc2: peak strength grows linearly from 1 at a ratio of 1.6 to 255 at 7.6', () => {
  const strengthFor = (amp: number): number => {
    const peaks: number[] = [];
    const dsp = new AudioMeter(baseOpts({ emitPeak: true, onPeak: (s) => peaks.push(s) }));
    dsp.push(sineAt(0.1, 400, 0), 0);
    dsp.push(sineAt(amp, 100, SAMPLE_RATE * 0.4), 400_000);
    return peaks[0] ?? 0;
  };
  // Half the 40 ms loud: the ratio is (1 + g²) / 2 for a gain g. g² = 4.2 gives 2.6, g² = 9.2 gives 5.1.
  assert.equal(strengthFor(0.1 * Math.sqrt(4.2)), Math.round(1 + ((2.6 - 1.6) * 254) / 6));
  assert.equal(strengthFor(0.1 * Math.sqrt(9.2)), Math.round(1 + ((5.1 - 1.6) * 254) / 6));
  // Under 2 dB, nothing: g² = 1.5 never takes the ratio past 1.5.
  assert.equal(strengthFor(0.1 * Math.sqrt(1.5)), 0);
});

test('visualizer rc2: a reading carries the time of the middle of its window', () => {
  const times: Record<string, number> = {};
  const dsp = new AudioMeter(baseOpts({
    rateMax: 5,
    emitLoudness: true,
    onLoudness: (_v, ts) => { times.loudness = ts; },
    spectrum: { n_disp_bins: 8, scale: 'log', f_min: 40, f_max: 16_000 },
    onSpectrum: (_b, ts) => { times.spectrum = ts; },
  }));
  // 200 ms of audio from t = 0: the spectrum's 2048-sample window ends at 200 ms, the loudness's
  // window at 5 frames a second is all 200 ms of it.
  dsp.push(sineMono16(1000, 0.5, SAMPLE_RATE / 5), 0);
  assert.equal(times.spectrum, 200_000 - Math.round((2048 / SAMPLE_RATE) * 500_000));
  assert.equal(times.loudness, 100_000);
});

test('visualizer rc2: frames and peaks go out in timestamp order', () => {
  const sent: Array<[string, number]> = [];
  const dsp = new AudioMeter(baseOpts({
    rateMax: 5,
    emitLoudness: true,
    emitPeak: true,
    onLoudness: (_v, ts) => sent.push(['loudness', ts]),
    onPeak: (_s, ts) => sent.push(['peak', ts]),
    spectrum: { n_disp_bins: 8, scale: 'log', f_min: 40, f_max: 16_000 },
    onSpectrum: (_b, ts) => sent.push(['spectrum', ts]),
  }));
  // Bursts every 250 ms, fed as 20 ms chunks.
  const chunk = SAMPLE_RATE / 50;
  for (let n = 0; n < 100; n += 1) {
    const loud = n % 12 < 2;
    dsp.push(sineAt(loud ? 0.6 : 0.05, 20, n * chunk), n * 20_000);
  }
  assert.ok(sent.some(([type]) => type === 'peak'), 'the bursts are found');
  const times = sent.map(([, ts]) => ts);
  const backwards = times.findIndex((ts, i) => i > 0 && ts < times[i - 1]!);
  assert.equal(backwards, -1, `went back at ${backwards}: ${JSON.stringify(sent.slice(Math.max(0, backwards - 2), backwards + 1))}`);
});

// --- pacing -----------------------------------------------------------------

test('visualizer: emits are paced to rate_max', () => {
  let count = 0;
  const dsp = new AudioMeter(baseOpts({ rateMax: 30, emitLoudness: true, onLoudness: () => { count += 1; } }));
  const interval = Math.floor(1_000_000 / 30);
  dsp.push(sineMono16(1000, 0.3, WINDOW), 0);
  // Too soon: below the emit interval, must be suppressed.
  dsp.push(sineMono16(1000, 0.3, WINDOW), interval - 1);
  assert.equal(count, 1, 'sub-interval push is rate-limited');
  // At/after the interval: allowed.
  dsp.push(sineMono16(1000, 0.3, WINDOW), interval);
  assert.equal(count, 2, 'push at the interval boundary emits');
});

test('visualizer: no emit until a full window is buffered', () => {
  let count = 0;
  const dsp = new AudioMeter(baseOpts({ emitLoudness: true, onLoudness: () => { count += 1; } }));
  dsp.push(sineMono16(1000, 0.3, WINDOW - 1), 0);
  assert.equal(count, 0, 'a partial window emits nothing');
  dsp.push(sineMono16(1000, 0.3, 1), 1_000_000);
  assert.equal(count, 1, 'completing the window emits once');
});

// --- palette (color@v1) -----------------------------------------------------

function channelLum(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLum(r) + 0.7152 * channelLum(g) + 0.0722 * channelLum(b);
}
function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// A constructed Jimp and the one Jimp.read() resolves to differ in their format
// generics; every caller here wants the read() shape, so convert once.
type JimpImage = Awaited<ReturnType<typeof Jimp.read>>;

async function solid(colorRgbaHex: number): Promise<JimpImage> {
  return new Jimp({ width: 16, height: 16, color: colorRgbaHex }) as unknown as JimpImage;
}

test('palette: on/background pairs satisfy the WCAG 4.5:1 contrast invariant', async () => {
  // Saturated red, near-black, near-white, and mid-grey artwork.
  for (const hex of [0xff0000ff, 0x101010ff, 0xf0f0f0ff, 0x808080ff]) {
    const pal = derivePalette(await solid(hex));
    assert.ok(
      contrast(pal.on_dark, pal.background_dark) >= 4.5,
      `on_dark vs background_dark >= 4.5:1 for #${hex.toString(16)}`,
    );
    assert.ok(
      contrast(pal.on_light, pal.background_light) >= 4.5,
      `on_light vs background_light >= 4.5:1 for #${hex.toString(16)}`,
    );
    for (const c of [pal.primary, pal.accent, pal.background_dark, pal.background_light, pal.on_dark, pal.on_light]) {
      for (const v of c) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255, 'palette channels are valid u8');
    }
  }
});

test('palette: a vivid image yields a saturated primary; greyscale falls back to grey', async () => {
  const red = derivePalette(await solid(0xff0000ff));
  assert.ok(red.primary[0]! > red.primary[1]! && red.primary[0]! > red.primary[2]!, 'red artwork -> red-dominant primary');

  const grey = derivePalette(await solid(0x808080ff));
  const [r, g, b] = grey.primary;
  const spread = Math.max(r, g, b) - Math.min(r, g, b);
  assert.ok(spread < 16, `greyscale artwork -> near-neutral primary (spread ${spread})`);
});
