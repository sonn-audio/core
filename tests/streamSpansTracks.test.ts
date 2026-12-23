import assert from 'node:assert/strict';
import { test } from './testHarness';
import { AudioStreamHandler } from '../src/adapters/http/streams/audioStreamHandler';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import { DlnaOutput } from '../src/adapters/outputs/dlna/dlnaOutput';
import { SonosOutput } from '../src/adapters/outputs/sonos/sonosOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

// Issue #523: a playlist started in the Spotify app plays all its tracks in one stream. A Sonos on
// MP3 got that stream at the length of the first track, lost it at the first change and went quiet.

const config = {
  getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' }, content: { spotify: { soloist: {} } } }),
  getConfig: () => ({
    system: { audioserver: { ip: '127.0.0.1' } },
    content: { spotify: { soloist: { apiKey: 'spak_test' } } },
    zones: [{ id: 1 }],
  }),
  getZones: () => [],
} as unknown as ConfigPort;
const ports = makeOutputPortsFake(config);
const URI = 'http://127.0.0.1:7090/streams/1/current.mp3';

function session(spansTracks: boolean): any {
  return {
    zoneId: 1,
    source: 'spotify-connect',
    duration: 180,
    metadata: { title: 'First', artist: 'A', album: 'B', duration: 180 },
    playbackSource: { kind: 'pipe', path: 'soloist-1', ...(spansTracks ? { spansTracks } : {}) },
    stream: { id: 's', url: '/streams/1/current.mp3', coverUrl: '' },
  };
}

test('a stream that plays on into the next track is not sent at the length of the first (#523)', () => {
  const handler = new AudioStreamHandler({} as never, {} as never, {} as never, {} as never) as any;
  const output = { mp3Bitrate: '256k', httpFallbackSeconds: 12 * 3600 };
  const lengthFor = (s: unknown): number =>
    handler.estimateContentLength('mp3', handler.resolveDurationSeconds(s), 'forced_content_length', output);
  assert.equal(lengthFor(session(true)), 12 * 3600 * 32_000);
  assert.equal(lengthFor(session(false)), 180 * 32_000, 'a queue track keeps its own length');
});

test('a Sonos is given no duration to stop at for such a stream (#523)', () => {
  const sonos = new SonosOutput(1, 'Zone', { host: '192.168.1.60' }, ports) as any;
  assert.doesNotMatch(sonos.buildDidlMetadata(URI, session(true)), /duration=/);
  assert.match(sonos.buildTransportUri(URI, session(true)), /^x-rincon-mp3radio:/);
  assert.match(sonos.buildDidlMetadata(URI, session(false)), /duration="0?0:03:00/);
  assert.equal(sonos.buildTransportUri(URI, session(false)), URI);
});

test('a DLNA renderer is given no duration to stop at for such a stream (#523)', () => {
  const dlna = new DlnaOutput(1, 'Zone', { host: '192.168.1.50' }, ports) as any;
  assert.doesNotMatch(dlna.buildDidlMetadata(URI, session(true)), /duration=/);
  assert.match(dlna.buildDidlMetadata(URI, session(false)), /duration="0?0:03:00/);
});

test('a room the Spotify app takes over plays a stream that spans tracks (#523)', async () => {
  const service = new SoloistPlaybackService(config) as any;
  service.runners.set(1, {
    owner: 'idle',
    paused: false,
    currentUri: null,
    currentTrack: null,
    stream: null,
    adopting: false,
    track: null,
    queue: { previous: [], upcoming: [] },
    volume: null,
    volumeLatch: null,
    ws: { isActive: true, isLoggedIn: true, requestQueue: () => undefined },
  });
  const stream = { destroy: () => undefined };
  const sources: any[] = [];
  service.audio = { waitForSpec: async () => undefined };
  service.openAudio = () => ({ stream, source: { kind: 'pipe', path: 'soloist-1', stream } });
  service.controller = {
    startPlayback: (_id: number, _label: string, source: unknown) => sources.push(source),
    updateQueue: () => undefined,
    updateMetadata: () => undefined,
    updateTiming: () => undefined,
  };
  service.onEvent(1, { type: 'playback_state', status: 'playing', item: { uri: 'spotify:track:first' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sources.length, 1);
  assert.equal(sources[0].spansTracks, true);
  assert.equal(sources[0].stream, stream, 'still the stream the room is asked about later');
});
