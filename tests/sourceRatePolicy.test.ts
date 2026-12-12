import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  declaredSourceDepth,
  declaredSourceRate,
  pickSessionDepth,
  pickSessionRate,
} from '../src/application/playback/policies/sourceRatePolicy';
import { playableRatesUpTo } from '../src/adapters/outputs/playableRates';
import { ZoneAudioPreferences } from '../src/application/playback/ZoneAudioPreferences';
import { computePreferredPlaybackSettings } from '../src/application/playback/policies/OutputFormatPolicy';
import { applyPreferredPlaybackSettings } from '../src/application/playback/PlaybackSettingsApplier';
import { audioOutputSettings } from '../src/ports/types/audioFormat';

// Every output named one rate and everything was converted to it, so a 48 kHz stream was
// resampled to 44.1 kHz on its way to a device that plays 48 kHz as it is.

const BASE = [44100, 48000];

test('session rate: a rate the output plays is left alone', () => {
  assert.equal(pickSessionRate(44100, BASE), 44100);
  assert.equal(pickSessionRate(48000, BASE), 48000);
});

test('session rate: a higher rate comes down within its own family', () => {
  assert.equal(pickSessionRate(96000, BASE), 48000);
  assert.equal(pickSessionRate(192000, BASE), 48000);
  assert.equal(pickSessionRate(88200, BASE), 44100);
  assert.equal(pickSessionRate(176400, BASE), 44100);
  assert.equal(pickSessionRate(96000, [44100, 48000, 96000, 192000]), 96000);
  assert.equal(pickSessionRate(192000, [44100, 48000, 96000]), 96000);
});

test('session rate: a lower rate goes up to a whole multiple where there is one', () => {
  assert.equal(pickSessionRate(22050, BASE), 44100);
  assert.equal(pickSessionRate(24000, BASE), 48000);
  assert.equal(pickSessionRate(16000, BASE), 48000);
  assert.equal(pickSessionRate(32000, BASE), 44100);
});

test('session rate: nothing to go on, nothing chosen', () => {
  assert.equal(pickSessionRate(48000, []), null);
  assert.equal(pickSessionRate(Number.NaN, BASE), null);
  assert.equal(declaredSourceRate(null), null);
  assert.equal(declaredSourceRate({ kind: 'url', url: 'http://x' } as never), null);
  assert.equal(
    declaredSourceRate({ kind: 'file', path: '/a.flac', nativeFormat: { sampleRate: 96000, channels: 2, lossless: true } } as never),
    96000,
  );
  assert.equal(declaredSourceRate({ kind: 'pipe', path: 'p', sampleRate: 48000 } as never), 48000);
});

function zoneWithOutput(preferred: Record<string, unknown>): ZoneAudioPreferences {
  const prefs = new ZoneAudioPreferences();
  const settings = computePreferredPlaybackSettings({
    zoneId: 1,
    zoneName: 'Room',
    audiopath: 'library:track:1',
    isRadio: false,
    outputs: [{ type: 'dlna', getPreferredOutput: () => preferred } as never],
    defaults: audioOutputSettings,
  });
  applyPreferredPlaybackSettings(prefs, 1, settings);
  return prefs;
}

test('an output that plays both base rates runs each source at its own', () => {
  const prefs = zoneWithOutput({ profile: 'flac', sampleRate: 44100, sampleRates: BASE, channels: 2 });
  assert.equal(prefs.getEffectiveOutputSettings(1).sampleRate, 44100, 'the default until a source says otherwise');
  prefs.matchSourceRate(1, 48000);
  assert.equal(prefs.getEffectiveOutputSettings(1).sampleRate, 48000);
  prefs.matchSourceRate(1, 96000);
  assert.equal(prefs.getEffectiveOutputSettings(1).sampleRate, 48000);
  // The next thing played does not state a rate: back to the default, not stuck on the last one.
  prefs.matchSourceRate(1, null);
  assert.equal(prefs.getEffectiveOutputSettings(1).sampleRate, 44100);
  assert.equal('sampleRates' in prefs.getEffectiveOutputSettings(1), false);
});

test('an output with one fixed rate keeps it whatever the source', () => {
  const prefs = zoneWithOutput({ profile: 'pcm', sampleRate: 44100, channels: 2 });
  prefs.matchSourceRate(1, 48000);
  assert.equal(prefs.getEffectiveOutputSettings(1).sampleRate, 44100);
});

// A 24-bit master was cut down to 16 bits, with dither, on its way to a player that takes 24.
test('session depth: a lossless source keeps its depth where the output plays it', () => {
  assert.equal(pickSessionDepth(24, [16, 24]), 24);
  assert.equal(pickSessionDepth(16, [16, 24]), 16);
  assert.equal(pickSessionDepth(32, [16, 24]), 24, 'deeper than the output plays: the deepest it has');
  assert.equal(pickSessionDepth(24, [16]), 16);
  assert.equal(pickSessionDepth(24, []), null);
  assert.equal(
    declaredSourceDepth({ kind: 'file', path: '/a.flac', nativeFormat: { sampleRate: 96000, channels: 2, bitDepth: 24, lossless: true } } as never),
    24,
  );
  // A lossy source has no depth of its own to preserve.
  assert.equal(
    declaredSourceDepth({ kind: 'url', url: 'http://x', nativeFormat: { sampleRate: 44100, channels: 2, lossless: false } } as never),
    null,
  );
});

test('an output that plays 24 bits carries a 24-bit source at 24 and anything else at its default', () => {
  const prefs = zoneWithOutput({ profile: 'flac', sampleRate: 44100, sampleRates: [44100, 48000, 96000], bitDepths: [16, 24], channels: 2 });
  assert.equal(prefs.getEffectiveOutputSettings(1).pcmBitDepth, 16);
  prefs.matchSourceRate(1, 96000);
  prefs.matchSourceDepth(1, 24);
  const hiRes = prefs.getEffectiveOutputSettings(1);
  assert.equal(hiRes.sampleRate, 96000);
  assert.equal(hiRes.pcmBitDepth, 24);
  prefs.matchSourceRate(1, null);
  prefs.matchSourceDepth(1, null);
  assert.equal(prefs.getEffectiveOutputSettings(1).pcmBitDepth, 16);
  assert.equal('bitDepths' in prefs.getEffectiveOutputSettings(1), false);
});

// Spotify reaches the engine as a 24-bit pipe, and a player that takes 24 bits got it cut to 16 (#509).
test('a pipe states its depth in the format it is opened with', () => {
  assert.equal(declaredSourceDepth({ kind: 'pipe', path: 'p', format: 's24le', sampleRate: 44100, channels: 2 } as never), 24);
  assert.equal(declaredSourceDepth({ kind: 'pipe', path: 'p', format: 's16le', sampleRate: 44100, channels: 2 } as never), 16);
  assert.equal(declaredSourceDepth({ kind: 'pipe', path: 'p', sampleRate: 44100 } as never), null);
});

test('a 24-bit pipe reaches an output that plays 24 bits at 24, and one that plays 16 at 16', () => {
  const pipe = { kind: 'pipe', path: 'soloist-1', format: 's24le', sampleRate: 44100, channels: 2 } as never;
  const hiRes = zoneWithOutput({ profile: 'flac', sampleRate: 44100, sampleRates: BASE, bitDepths: [16, 24], channels: 2 });
  hiRes.matchSourceDepth(1, declaredSourceDepth(pipe));
  assert.equal(hiRes.getEffectiveOutputSettings(1).pcmBitDepth, 24);
  const base = zoneWithOutput({ profile: 'flac', sampleRate: 44100, sampleRates: BASE, channels: 2 });
  base.matchSourceDepth(1, declaredSourceDepth(pipe));
  assert.equal(base.getEffectiveOutputSettings(1).pcmBitDepth, 16);
  // A float pipe is as deep as the output goes.
  hiRes.matchSourceDepth(1, declaredSourceDepth({ kind: 'pipe', path: 'p', format: 'f32le', sampleRate: 44100, channels: 2 } as never));
  assert.equal(hiRes.getEffectiveOutputSettings(1).pcmBitDepth, 24);
});

test('playable rates stop at what the device says is its highest', () => {
  assert.deepEqual(playableRatesUpTo(96000), [44100, 48000, 88200, 96000]);
  assert.deepEqual(playableRatesUpTo(48000), [44100, 48000]);
  assert.deepEqual(playableRatesUpTo(384000).at(-1), 384000);
});

// A track may follow another on the same stream only when it would have been given that stream's
// format anyway; otherwise it would play converted, which matching the source exists to avoid.
test('a next track keeps the session format only when it would have been given the same one', () => {
  const prefs = zoneWithOutput({ profile: 'flac', sampleRate: 44100, sampleRates: [44100, 48000, 96000], bitDepths: [16, 24], channels: 2 });
  prefs.matchSourceRate(1, 96000);
  prefs.matchSourceDepth(1, 24);
  assert.equal(prefs.keepsFormatFor(1, 96000, 24), true, 'the next track of the same album');
  assert.equal(prefs.keepsFormatFor(1, 44100, 16), false);
  assert.equal(prefs.keepsFormatFor(1, 96000, 16), false);
  assert.equal(prefs.keepsFormatFor(1, null, null), false, 'a source that states nothing would get the default');

  const fixed = zoneWithOutput({ profile: 'pcm', sampleRate: 44100, channels: 2 });
  fixed.matchSourceRate(1, 96000);
  assert.equal(fixed.keepsFormatFor(1, 48000, 24), true, 'one fixed format: everything is converted to it either way');
});
