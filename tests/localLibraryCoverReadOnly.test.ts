import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { makeNotifierFake } from './fakes/notifierPort';
import { LocalLibraryProvider } from '../src/adapters/content/providers/localLibraryProvider';
import type { ConfigPort } from '../src/ports/ConfigPort';

// Tracks with their artwork only embedded showed no cover from a network share, which is often
// mounted read-only; copied to the local library, the same files did (#471).

test('an album picture that cannot go beside its tracks goes to the library cover folder (#471)', async () => {
  const originalCwd = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonn-core-library-cover-'));
  process.chdir(dir);
  const albumDir = path.join(dir, 'data', 'music', 'nas', '1', 'Band', 'Live');
  try {
    await fs.mkdir(albumDir, { recursive: true });
    const provider = new LocalLibraryProvider(makeNotifierFake() as any, { getConfig: () => ({ system: { audioserver: { ip: '192.168.1.10' } } }), getSystemConfig: () => ({ audioserver: { ip: '192.168.1.10' } }) } as unknown as ConfigPort) as any;
    const picture = Buffer.from('not really a jpeg');

    assert.equal(await provider.storeAlbumCover(albumDir, '.jpg', picture), 'cover.jpg', 'beside the tracks when it can');

    await fs.rm(path.join(albumDir, 'cover.jpg'));
    await fs.chmod(albumDir, 0o555);
    if (process.getuid?.() === 0) return; // root writes anyway; nothing to prove here
    const stored: string = await provider.storeAlbumCover(albumDir, '.jpg', picture);
    assert.match(stored, /^\/covers\/[0-9a-f]{40}\.jpg$/);
    assert.deepEqual(await fs.readFile(path.join(dir, 'data', 'music', stored.slice(1))), picture);
    const url: string = provider.buildCoverUrlForDir('nas/1/Band/Live', stored);
    assert.match(url, /^http:\/\/[^/]+:7090\/music\/covers\/[0-9a-f]{40}\.jpg$/, 'served from the library root');
  } finally {
    await fs.chmod(albumDir, 0o755).catch(() => undefined);
    process.chdir(originalCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
