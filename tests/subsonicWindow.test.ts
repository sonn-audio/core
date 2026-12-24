import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SubsonicCatalog, type ServiceFolder } from '../src/adapters/subsonic/subsonicCatalog';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { BrowsableService } from '../src/ports/ContentTypes';

// A client walks a list in pages of up to 500 and stops at the first short one, so a window must
// be full until the list really ends, whatever the services behind it do with a large page.

/** A folder of `length` rows from a service that never returns more than `cap` at once. */
function source(name: string, length: number, options: { cap?: number; guess?: boolean } = {}) {
  const asked: number[] = [];
  const service = {
    key: name,
    browse: async (folderId: string, offset: number, limit: number) => {
      asked.push(limit);
      const end = Math.min(length, offset + Math.min(limit, options.cap ?? limit));
      const items = [];
      for (let i = offset; i < end; i += 1) items.push({ id: `${name}${i}`, name: `${name}${i}` });
      return {
        id: folderId,
        name,
        start: offset,
        items,
        // A guess runs ahead of what is there, as the providers that cannot count do it.
        totalitems: options.guess ? offset + items.length + limit : length,
        ...(options.guess ? { totalKnown: false } : {}),
      };
    },
  } as unknown as BrowsableService;
  return { folder: { service, folderId: 'all' } as ServiceFolder, asked };
}

const catalog = new SubsonicCatalog({} as ConfigPort, {} as ContentManager);
const ids = async (folders: ServiceFolder[], offset: number, count: number): Promise<string[]> =>
  (await catalog.window(folders, offset, count)).map(({ item }) => item.id);

test('subsonic window: a large page is asked in pieces every service accepts', async () => {
  const a = source('a', 320);
  assert.equal((await ids([a.folder], 0, 500)).length, 320);
  assert.ok(Math.max(...a.asked) <= 50);
});

test('subsonic window: a service that returns less than asked is asked again', async () => {
  const a = source('a', 130, { cap: 20 });
  assert.equal((await ids([a.folder], 0, 100)).length, 100);
});

test('subsonic window: walking it page by page gives every row once', async () => {
  for (const guess of [false, true]) {
    const folders = [source('a', 73, { guess }), source('b', 0, { guess }), source('c', 58, { guess })];
    const expected = [
      ...Array.from({ length: 73 }, (_, i) => `a${i}`),
      ...Array.from({ length: 58 }, (_, i) => `c${i}`),
    ];
    for (const size of [1, 7, 50, 73, 200]) {
      const walked: string[] = [];
      for (;;) {
        const page = await ids(folders.map((f) => f.folder), walked.length, size);
        walked.push(...page);
        if (page.length < size) break;
      }
      assert.deepEqual(walked, expected, `size ${size}, guess ${guess}`);
    }
  }
});

test('subsonic window: past the end there is nothing', async () => {
  assert.deepEqual(await ids([source('a', 5).folder, source('b', 5).folder], 40, 10), []);
});
