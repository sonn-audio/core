import assert from 'node:assert/strict';
import { test } from './testHarness';
import { RadioParadiseBlockService } from '../src/application/zones/radioparadise/radioParadiseBlockService';

const song = (title: string, startSec: number, durationSec: number) => ({
  startSec,
  durationSec,
  artist: 'a',
  title,
  album: '',
  gaplessUrl: `https://audio.example/${title}.flac`,
});

/** On the last song of a block that was joined midway: its first songs are not listed. */
function onLastSong(fetchBlock: (event: string, elapsed?: number) => unknown) {
  const service = new RadioParadiseBlockService({ getZone: () => undefined, updateRadioMetadata: () => {} }) as any;
  service.sessions.set(1, {
    stationId: '0',
    mode: 'block',
    trackMode: true,
    currentTrackIndex: 2,
    current: {
      url: 'https://audio.example/block.flac',
      lengthSec: 900,
      eventId: '10',
      endEvent: '12',
      tracks: [song('one', 200, 200), song('two', 400, 200), song('last', 600, 300)],
    },
  });
  service.ensureTicker = () => undefined;
  service.prefetchNext = async () => undefined;
  service.fetchBlock = async (_station: string, event: string, elapsed?: number) => fetchBlock(event, elapsed);
  return service;
}

const nextBlock = {
  url: 'https://audio.example/next.flac',
  lengthSec: 500,
  cueSec: 0,
  tracks: [song('next', 0, 250), song('after', 250, 250)],
};

test('a skip on the last radio paradise song counts from the first song the block lists', async () => {
  const asked: Array<[string, number | undefined]> = [];
  const service = onLastSong((event, elapsed) => {
    asked.push([event, elapsed]);
    return nextBlock;
  });
  const resolved = await service.resolveSkip(1, 30, 1);
  assert.deepEqual(asked, [['10', 430]], '600 + 30 into the block, which lists from 200 on');
  assert.equal(resolved?.track?.title, 'next');
});

test('a skip on the last song goes on to the next block when that answer fails, not back', async () => {
  const service = onLastSong((event) => (event === '12' ? nextBlock : null));
  const resolved = await service.resolveSkip(1, 30, 1);
  assert.equal(resolved?.track?.title, 'next');
});
