import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosOutput } from '../src/adapters/outputs/sonos/sonosOutput';

// A Sonos fetches the stream as soon as it is told to play, and gives up for good when nothing
// arrives for 7.5 s. A station's file that took 15 to 20 s to come in left the room silent while the
// zone said it was playing (#479, #508).

function createOutput() {
  let release: (ready: boolean) => void = () => undefined;
  const waits: string[] = [];
  const played: string[] = [];
  const output = new SonosOutput(
    5,
    'Büro',
    { controlUrl: 'http://192.168.20.34:1400/MediaRenderer/AVTransport/Control' },
    {
      sonosGroup: {
        register: () => undefined,
        unregister: () => undefined,
        tryJoinLeader: async () => false,
        syncGroupMembers: async () => undefined,
      },
      audioManager: { keyOfRoom: (zoneId: number) => zoneId },
      engine: {
        waitForFirstChunk: (_key: unknown, profile: string) => {
          waits.push(profile);
          return new Promise<boolean>((resolve) => {
            release = resolve;
          });
        },
      },
    } as any,
  ) as any;
  output.normalizeStreamUri = (uri: string) => uri;
  output.withPrimeToken = (uri: string) => uri;
  output.playViaS2 = async (uri: string) => {
    played.push(uri);
    return true;
  };
  output.tryS2Group = async () => true;
  output.ensureEndpoints = async () => false;
  output.applyPendingVolume = async () => undefined;
  return { output, waits, played, release: (ready = true) => release(ready) };
}

const station = {
  zoneId: 5,
  source: 'radioparadise:0',
  playbackSource: { kind: 'url', url: 'https://audio.radioparadise.stream/audio/blocks/1853-2.flac' },
  profiles: ['mp3'],
  stream: { url: '/streams/5/current.mp3' },
} as any;

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

test('a station is started on the speaker only once its audio is there (#479)', async () => {
  const { output, waits, played, release } = createOutput();
  output.resolveStreamUri = () => 'http://sonn.local:7090/streams/5/current.mp3';
  const playing = output.play(station);
  await settle();
  assert.deepEqual(waits, ['mp3']);
  assert.equal(played.length, 0, 'the speaker is not told before there is audio for it to fetch');
  release();
  await playing;
  assert.equal(played.length, 1);
});

test('a stop while a play waits for its audio cancels the play', async () => {
  const { output, played, release } = createOutput();
  output.resolveStreamUri = () => 'http://sonn.local:7090/streams/5/current.mp3';
  const playing = output.play(station);
  await settle();
  await output.stop(station);
  release();
  await playing;
  assert.equal(played.length, 0, 'a play that was overtaken must not start the speaker after the stop');
});

test('a source that is not fetched over the network does not wait', async () => {
  const { output, waits, played } = createOutput();
  output.resolveStreamUri = () => 'http://sonn.local:7090/streams/5/current.mp3';
  await output.play({ ...station, playbackSource: { kind: 'file', path: '/music/a.flac' } });
  assert.deepEqual(waits, []);
  assert.equal(played.length, 1);
});
