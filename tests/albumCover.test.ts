import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EnrichmentUnavailable } from '@/adapters/content/enrichment/musicBrainz';
import { fetchAlbumCover } from '@/adapters/content/enrichment/albumCover';
import { LocalLibraryProvider } from '@/adapters/content/providers/localLibraryProvider';
import { makeNotifierFake } from './fakes/notifierPort';
import { test } from './testHarness';

type Group = { id: string; title: string; type?: string; artist?: string };
const group = ({ id, title, type = 'Album', artist = 'Band' }: Group) => ({ id, title, 'primary-type': type, 'artist-credit': [{ name: artist }] });

/** `busy` is how many requests are turned away first. */
async function online<T>(groups: Group[], run: (asked: string[]) => Promise<T>, options: { busy?: number; without?: string[] } = {}): Promise<T> {
  const real = globalThis.fetch;
  const asked: string[] = [];
  let busy = options.busy ?? 0;
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url.hostname);
    if (busy > 0) {
      busy -= 1;
      return new Response('', { status: 503 });
    }
    if (url.hostname === 'musicbrainz.org') return new Response(JSON.stringify({ 'release-groups': groups.map(group) }));
    const id = url.pathname.split('/')[2]!;
    return options.without?.includes(id) ? new Response('', { status: 404 }) : new Response(`picture ${id}`, { headers: { 'content-type': 'image/jpeg' } });
  }) as typeof fetch;
  try {
    return await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}
const textOf = async (cover: ReturnType<typeof fetchAlbumCover>): Promise<string | undefined> => (await cover)?.data.toString();

test('album cover: the album itself is taken, not another by that name and not its single', async () => {
  const groups = [{ id: 'x', title: 'Skin', artist: 'Others' }, { id: 's', title: 'Skin', type: 'Single' }, { id: 'a', title: 'Skin' }];
  assert.equal(await online(groups, () => textOf(fetchAlbumCover('Skin (Deluxe Edition)', 'The Band', []))), 'picture a');
});

test('album cover: without the same name there is none, and another volume is another album', async () => {
  assert.equal(await online([{ id: 'a', title: 'Skins' }], () => fetchAlbumCover('Skin', 'Band', [])), null);
  assert.equal(await online([{ id: 'a', title: 'Hits (Volume 1)' }], () => fetchAlbumCover('Hits (Volume 2)', 'Band', [])), null);
  assert.equal(await online([{ id: 'a', title: 'Горизонт' }], () => fetchAlbumCover('Кино', 'Band', [])), null);
});

test('album cover: a busy server is asked again, and one that stays busy is no answer', async () => {
  assert.equal(await online([{ id: 'a', title: 'Skin' }], () => textOf(fetchAlbumCover('Skin', 'Band', [0])), { busy: 1 }), 'picture a');
  await assert.rejects(online([], () => fetchAlbumCover('Skin', 'Band', [0]), { busy: 9 }), EnrichmentUnavailable);
});

async function library(run: (provider: any, music: string) => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-core-album-cover-'));
  process.chdir(dir);
  try {
    const system = { audioserver: { ip: '192.168.1.10' } };
    const provider = new LocalLibraryProvider(makeNotifierFake() as any, { getConfig: () => ({ system }), getSystemConfig: () => system } as any) as any;
    await provider.store.init();
    await run(provider, path.join(dir, 'data', 'music'));
  } finally {
    process.chdir(cwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
}
const add = (provider: any, relPath: string, album: string): void =>
  provider.store.insertTrack({ storageId: 'local', relPath, title: 'T', album, artist: 'Band', albumArtist: 'Band', audiopath: relPath, cover: undefined, mtime: 1, size: 1, duration: 1 });
const coverOf = (provider: any, relPath: string): string | null => provider.store.findByStoragePath('local', relPath).cover;

test('library covers: every track of the album has it, and an album without one is asked for once', async () => {
  await library(async (provider, music) => {
    ['local/Band/Skin/1.mp3', 'local/Band/Skin/2.mp3'].forEach((file) => add(provider, file, 'Skin'));
    add(provider, 'local/Band/None/1.mp3', 'None');
    await online([{ id: 'a', title: 'Skin' }], async (asked) => {
      await provider.fetchMissingAlbumCovers();
      const once = asked.length;
      await provider.fetchMissingAlbumCovers();
      assert.equal(asked.length, once);
    });
    assert.equal(coverOf(provider, 'local/Band/Skin/1.mp3'), 'cover.jpg');
    assert.equal(coverOf(provider, 'local/Band/Skin/2.mp3'), 'cover.jpg');
    assert.equal(coverOf(provider, 'local/Band/None/1.mp3'), null);
    assert.equal(await fs.readFile(path.join(music, 'local/Band/Skin/cover.jpg'), 'utf8'), 'picture a');
    assert.equal(provider.store.getAlbums('local', 0, 10).items.find((row: any) => row.album === 'Skin').cover, 'cover.jpg');
  });
});

test('library covers: albums that share a folder each have their own', async () => {
  await library(async (provider) => {
    add(provider, 'local/Mix/1.mp3', 'Skin');
    add(provider, 'local/Mix/2.mp3', 'Bone');
    await online([{ id: 'a', title: 'Skin' }, { id: 'b', title: 'Bone' }], () => provider.fetchMissingAlbumCovers());
    const [one, two] = [coverOf(provider, 'local/Mix/1.mp3'), coverOf(provider, 'local/Mix/2.mp3')];
    assert.match(one!, /^\/covers\//);
    assert.match(two!, /^\/covers\//);
    assert.notEqual(one, two);
  });
});
