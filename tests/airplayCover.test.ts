import assert from 'node:assert/strict';
import { Jimp } from 'jimp';
import { test } from './testHarness';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import { artworkService } from '../src/application/artwork/artworkService';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import { makeOutputPortsFake } from './fakes/outputPorts';

type Sent = { title?: string; cover?: { data: Buffer; mime?: string } };

function makeConfigPortStub(): ConfigPort {
  const fail = (): never => {
    throw new Error('config not configured');
  };
  return {
    load: async () => fail(),
    getConfig: fail,
    getSystemConfig: fail,
    getRawAudioConfig: fail,
    ensureInputs: fail,
    updateConfig: async () => fail(),
  };
}

function session(title: string, coverurl: string): PlaybackSession {
  return { zoneId: 1, metadata: { title, artist: 'Sting', album: 'Winter', coverurl } } as unknown as PlaybackSession;
}

/** An output whose sender records metadata, with the zone's session under the caller's control. */
function prepare(): { output: AirPlayOutput; sent: Sent[]; setCurrent: (s: PlaybackSession) => void } {
  const ports = makeOutputPortsFake(makeConfigPortStub());
  let current: PlaybackSession | null = null;
  ports.audioManager = { ...ports.audioManager, getSession: () => current };
  const output = new AirPlayOutput(1, 'Zone', { host: '127.0.0.1' }, ports, 25);
  const sent: Sent[] = [];
  (output as unknown as Record<string, unknown>).sender = {
    updateMetadata: (payload: Sent) => sent.push(payload),
  };
  return { output, sent, setCurrent: (s) => (current = s) };
}

/** Serve covers from memory instead of the network for the length of `fn`. */
async function withCovers(fn: (fetched: string[]) => Promise<void>): Promise<void> {
  const original = artworkService.getImage.bind(artworkService);
  const fetched: string[] = [];
  artworkService.getImage = (async (url: string | null | undefined) => {
    fetched.push(String(url));
    return { image: new Jimp({ width: 1200, height: 800, color: 0xff0000ff }), palette: null };
  }) as unknown as typeof artworkService.getImage;
  try {
    await fn(fetched);
  } finally {
    artworkService.getImage = original;
  }
}

test('a cover named by URL reaches the receiver as a JPEG, after the text', async () => {
  await withCovers(async (fetched) => {
    const { output, sent, setCurrent } = prepare();
    const track = session('Soul Cake', 'https://i.scdn.co/image/a');
    setCurrent(track);

    await output.updateMetadata(track);

    assert.deepEqual(fetched, ['https://i.scdn.co/image/a']);
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.cover, undefined);
    assert.equal(sent[1]?.title, 'Soul Cake');
    assert.equal(sent[1]?.cover?.mime, 'image/jpeg');
    const image = await Jimp.read(sent[1]?.cover?.data as Buffer);
    assert.deepEqual([image.width, image.height], [600, 400]);

    // The same track's metadata sent again carries the cover at once, without a second fetch.
    await output.updateMetadata(track);
    assert.equal(fetched.length, 1);
    assert.ok(sent[2]?.cover);
  });
});

test('a cover that arrives after the track changed is not sent for the new track', async () => {
  await withCovers(async () => {
    const { output, sent, setCurrent } = prepare();
    const first = session('Soul Cake', 'https://i.scdn.co/image/a');
    setCurrent(session('Balulalow', 'https://i.scdn.co/image/b'));

    await output.updateMetadata(first);

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.cover, undefined);
  });
});
