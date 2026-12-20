import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createProviderHandlers } from '../src/adapters/loxone/commands/handlers/providerHandlers';
import { serializeResult } from '../src/adapters/loxone/commands/responses';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { ContentFolder } from '../src/ports/ContentTypes';
import type { LoxoneWsNotifier } from '../src/adapters/loxone/ws/notifier';

const PLAYLIST = 'applemusic:library-playlist:c2';

type Options = {
  total: number;
  /** The provider does not know its count: a full page only says there may be more. */
  guessed?: boolean;
  /** Offsets the provider fails on. */
  failAt?: number[];
};

/** A playlist that answers exactly the page it is asked for, and remembers every ask. */
function fakeService(options: Options) {
  const asks: Array<{ offset: number; limit: number }> = [];
  const contentManager = {
    getServiceFolder: async (
      _service: string,
      _user: string,
      folderId: string,
      offset: number,
      limit: number,
    ): Promise<ContentFolder> => {
      asks.push({ offset, limit });
      if (options.failAt?.includes(offset)) {
        throw new Error('upstream said no');
      }
      const rows = Math.max(0, Math.min(limit, options.total - offset));
      const items = Array.from({ length: rows }, (_, index) => ({
        id: `applemusic:track:${offset + index}`,
        audiopath: `applemusic:track:${offset + index}`,
        name: `Track ${offset + index}`,
        title: `Track ${offset + index}`,
        tag: 'track',
        type: 2,
        coverurl: 'https://example.test/cover.jpg',
        thumbnail: 'https://example.test/cover.jpg',
      }));
      const exhausted = rows < limit;
      return {
        id: folderId,
        name: 'Playlist',
        service: 'applemusic',
        start: offset,
        items,
        ...(options.guessed
          ? { totalitems: exhausted ? offset + rows : offset + rows + limit, totalKnown: exhausted }
          : { totalitems: options.total }),
      };
    },
  } as unknown as ContentManager;
  const handlers = createProviderHandlers(contentManager, {} as unknown as LoxoneWsNotifier);
  const browse = async (folderId: string, start: number, count: number) =>
    JSON.parse(
      serializeResult(
        await handlers.audioCfgGetServiceFolder(
          `audio/cfg/getservicefolder/spotify/bridge-applemusic-abc123/${folderId}/${start}/${count}`,
        ),
      ),
    ).getservicefolder_result[0];
  return { asks, browse };
}

const ids = (folder: { items: Array<{ id: string }> }) => folder.items.map((item) => item.id);
const upTo = (total: number) => Array.from({ length: total }, (_, index) => `applemusic:track:${index}`);

// The app asked a playlist of 141 for 0, 50 and 100, was handed 50, 50 and 41 rows, and drew
// the first hundred. So the pages are put together here and the folder goes out in one answer,
// as a media folder does.
test('a service folder longer than the page the app asks for goes out in one answer', async () => {
  const { asks, browse } = fakeService({ total: 141 });

  const folder = await browse(PLAYLIST, 0, 50);

  assert.deepEqual(ids(folder), upTo(141));
  assert.equal(folder.start, 0);
  assert.equal(folder.totalitems, 141);
  // The provider is still asked at the app's own page size: each has a limit of its own.
  assert.deepEqual(
    asks.sort((a, b) => a.offset - b.offset),
    [
      { offset: 0, limit: 50 },
      { offset: 50, limit: 50 },
      { offset: 100, limit: 50 },
    ],
  );
});

test('a folder that fits the first page is asked for once', async () => {
  const { asks, browse } = fakeService({ total: 41 });

  const folder = await browse(PLAYLIST, 0, 50);

  assert.equal(folder.items.length, 41);
  assert.equal(asks.length, 1);
});

test('a folder that ends exactly on a page is not asked for a page past its end', async () => {
  const { asks, browse } = fakeService({ total: 100 });

  const folder = await browse(PLAYLIST, 0, 50);

  assert.equal(folder.items.length, 100);
  assert.equal(asks.length, 2);
});

// A provider that cannot count answers a full page with a total one page ahead. That figure is
// not a count, so it is followed a page at a time, and the answer carries the count found.
test('a folder with a guessed total is followed to its short page and says what it found', async () => {
  const { browse } = fakeService({ total: 141, guessed: true });

  const folder = await browse(PLAYLIST, 0, 50);

  assert.deepEqual(ids(folder), upTo(141));
  assert.equal(folder.totalitems, 141);
});

// Rows after a page that failed would sit in the wrong place. The answer stops before the gap
// and keeps the real total, so the app asks for the rest itself.
test('a page that fails ends the answer there, with nothing from beyond the gap', async () => {
  const { browse } = fakeService({ total: 400, failAt: [100] });

  const folder = await browse(PLAYLIST, 0, 50);

  assert.deepEqual(ids(folder), upTo(100));
  assert.equal(folder.totalitems, 400);
});

test('a later page the app still asks for is gathered from its own start', async () => {
  const { browse } = fakeService({ total: 141 });

  const folder = await browse(PLAYLIST, 50, 50);

  assert.equal(folder.start, 50);
  assert.deepEqual(ids(folder), upTo(141).slice(50));
});

test('the root of a service is one page, as it was', async () => {
  const { asks, browse } = fakeService({ total: 141 });

  await browse('root', 0, 50);

  assert.equal(asks.length, 1);
});
