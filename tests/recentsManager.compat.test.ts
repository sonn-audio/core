import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { createRecentsManager } from '../src/application/zones/recents/recentsManager';
import { buildBridgeRegistry } from '../src/domain/zones/bridgeIdentity';

// No bridged services configured: `normalizeForClient` asks for the registry to put the Loxone
// envelope back on a bridged path, and an empty one leaves every path as it is.
const EMPTY_REGISTRY = buildBridgeRegistry([]);

async function withTempCwd(fn: () => Promise<void>): Promise<void> {
  const originalCwd = process.cwd();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lox-recents-test-'));
  process.chdir(tempDir);
  try {
    await fn();
  } finally {
    process.chdir(originalCwd);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

test('recents manager normalizes local library items to client-compatible audiopath', async () => {
  await withTempCwd(async () => {
    await fs.mkdir(path.join(process.cwd(), 'data', 'recents'), { recursive: true });
    await fs.writeFile(
      path.join(process.cwd(), 'data', 'recents', '27.json'),
      JSON.stringify({
        ts: 1,
        items: [
          {
            audiopath: 'library://local/Ed_Sheeran_-_Play/03_Azizam.mp3',
            coverurl: '',
            owner: 'nouser',
            owner_id: 'nouser',
            service: 'library',
            serviceType: 2,
            title: 'Azizam',
            type: 2,
            album: 'Play',
            artist: 'Ed Sheeran',
          },
        ],
      }),
    );

    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: { getDefaultSpotifyAccountId: () => null, getBridgeRegistry: () => EMPTY_REGISTRY } as any,
    });

    const result = await recentsManager.get(27);
    assert.match(result.items[0]?.audiopath ?? '', /^library:local:track:b64_/);
  });
});

test('recents manager maps legacy custom radio service to custom_stream', async () => {
  await withTempCwd(async () => {
    await fs.mkdir(path.join(process.cwd(), 'data', 'recents'), { recursive: true });
    await fs.writeFile(
      path.join(process.cwd(), 'data', 'recents', '15.json'),
      JSON.stringify({
        ts: 1,
        items: [
          {
            audiopath: 'https://example.com/radio.mp3',
            coverurl: '',
            owner: 'nouser',
            owner_id: 'nouser',
            service: 'custom',
            serviceType: 3,
            title: 'Web Radio',
            type: 3,
          },
        ],
      }),
    );

    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: { getDefaultSpotifyAccountId: () => null, getBridgeRegistry: () => EMPTY_REGISTRY } as any,
    });

    const result = await recentsManager.get(15);
    assert.equal(result.items[0]?.service, 'custom_stream');
  });
});

test('a bridged track is recorded under its own identity, not doubled behind an account', async () => {
  await withTempCwd(async () => {
    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: {
        getDefaultSpotifyAccountId: () => 'md123121',
        resolveMetadata: async () => null,
        getBridgeRegistry: () => EMPTY_REGISTRY,
      } as any,
    });

    // `resolveService` answers `spotify` for every bridged service — that is the Loxone view.
    // It must not decide that this path wants a Spotify account glued in front of it: doing so
    // stored `spotify@applemusic:applemusic:track:…`, which is what the readers downstream
    // have a special case for.
    await recentsManager.record(27, {
      audiopath: 'applemusic:track:b64_MTc5MTg4MzY2Nw==',
      user: 'applemusic',
      title: 'Something',
    } as any);

    const stored = await recentsManager.get(27);
    assert.equal(stored.items[0]?.audiopath, 'applemusic:track:b64_MTc5MTg4MzY2Nw==');
  });
});

// A house reads its rooms' lists as one, and only a time can put two rooms' entries in order.
test('a recent keeps when it last started, and starting it again is a change', async () => {
  await withTempCwd(async () => {
    let told = 0;
    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => { told += 1; } } as any,
      contentPort: {
        getDefaultSpotifyAccountId: () => 'md123121',
        resolveMetadata: async () => null,
        getBridgeRegistry: () => EMPTY_REGISTRY,
      } as any,
    });
    const track = { audiopath: 'applemusic:track:b64_MTc5MTg4MzY2Nw==', user: 'applemusic', title: 'Something' } as any;

    const before = Date.now();
    await recentsManager.record(27, track);
    const first = (await recentsManager.get(27)).items[0]?.playedAt;
    assert.ok(typeof first === 'number' && first >= before && first <= Date.now(), 'the time it started');
    assert.equal(told, 1);

    // The same track, still heading the list: nothing about the list changes but the time.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await recentsManager.record(27, track);
    const again = await recentsManager.get(27);
    assert.equal(again.items.length, 1);
    assert.ok((again.items[0]?.playedAt ?? 0) > first, 'the later start is the one kept');
    assert.equal(told, 2, 'and a reader is told, or its order across rooms goes stale');
  });
});

test('a real Spotify track still gets its account', async () => {
  await withTempCwd(async () => {
    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: {
        getDefaultSpotifyAccountId: () => 'md123121',
        resolveMetadata: async () => null,
        getBridgeRegistry: () => EMPTY_REGISTRY,
      } as any,
    });

    await recentsManager.record(27, {
      audiopath: 'spotify:track:2bJtJv5NGkYUFP6prU3WSg',
      user: 'nouser',
      title: 'Something',
    } as any);

    const stored = await recentsManager.get(27);
    assert.equal(stored.items[0]?.audiopath, 'spotify@md123121:track:2bJtJv5NGkYUFP6prU3WSg');
  });
});

// ── The Loxone item type per bridged service ─────────────────────────────────
// Four services had a branch each in `resolveService`, three of them identical.
// What actually differs is which word in the path means "container": an album
// for most, a playlist or artist for SoundCloud, which has no albums.

function makeRecentsManager() {
  return createRecentsManager({
    notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
    contentPort: {
      getDefaultSpotifyAccountId: () => null,
      resolveMetadata: async () => null,
      getBridgeRegistry: () => EMPTY_REGISTRY,
    } as any,
  });
}

test('a bridged album is typed as a container, a track is not', () => {
  const recentsManager = makeRecentsManager();

  for (const service of ['applemusic', 'deezer', 'tidal']) {
    assert.equal(
      recentsManager.resolveService(`${service}:album:a1`).type,
      7,
      `${service} album`,
    );
    assert.equal(
      recentsManager.resolveService(`${service}:track:t1`).type,
      2,
      `${service} track`,
    );
  }
});

test('soundcloud reads playlists and artists as containers, having no albums', () => {
  const recentsManager = makeRecentsManager();

  assert.equal(recentsManager.resolveService('soundcloud:playlist:p1').type, 7);
  assert.equal(recentsManager.resolveService('soundcloud:artist:a1').type, 7);
  assert.equal(recentsManager.resolveService('soundcloud:track:t1').type, 2);
  // An album means nothing here, so it is not a container.
  assert.equal(recentsManager.resolveService('soundcloud:album:x1').type, 2);
});

test('every bridged service is reported to Loxone as spotify', () => {
  const recentsManager = makeRecentsManager();

  for (const service of ['applemusic', 'deezer', 'tidal', 'soundcloud']) {
    const resolved = recentsManager.resolveService(`${service}:track:t1`);
    assert.equal(resolved.service, 'spotify', service);
    assert.equal(resolved.serviceType, 3, service);
  }
});

test('a service with no recents handling of its own falls through to custom', () => {
  const recentsManager = makeRecentsManager();

  // ytmusic was never in that chain and is not in the table either.
  assert.equal(recentsManager.resolveService('ytmusic:track:t1').service, 'custom');
});

test('a youtube path is filed as local library, because nothing recognises it', () => {
  const recentsManager = makeRecentsManager();

  // Pre-dates this table and is not caused by it: detectServiceFromAudiopath has
  // no `youtube` case at all — the name is missing from both its checks and its
  // return type — so a youtube path takes the library default and its recents are
  // stored as a local file. Pinned as it stands rather than changed here.
  assert.equal(recentsManager.resolveService('youtube:track:t1').service, 'library');
});

// A recent keeps the cover the app sent when it was played. For a Radio Paradise station that is
// an address on this server as the app reached it then, while the same station's favourite shows
// the catalogue logo: the two lists gave the one station two different covers (#516).
test('a Radio Paradise recent shows the catalogue logo, as its favourite does (#516)', async () => {
  await withTempCwd(async () => {
    await fs.mkdir(path.join(process.cwd(), 'data', 'recents'), { recursive: true });
    const stored = (audiopath: string, coverurl: string, title: string) => ({
      audiopath,
      coverurl,
      owner: 'nouser',
      owner_id: 'nouser',
      service: 'custom_stream',
      serviceType: 3,
      title,
      type: 3,
    });
    await fs.writeFile(
      path.join(process.cwd(), 'data', 'recents', '2.json'),
      JSON.stringify({
        ts: 1,
        items: [
          stored('radioparadise:0', 'https://sonn.example/assets/icons/radioparadise-logo-main.png', 'Main Mix'),
          stored('tunein:station:s1234', 'https://cdn.example/logo.png', 'Other Station'),
        ],
      }),
    );
    const asked: string[] = [];
    const logo = 'http://10.0.0.5:7090/assets/icons/radioparadise-logo-main.png';
    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: {
        getDefaultSpotifyAccountId: () => null,
        getBridgeRegistry: () => EMPTY_REGISTRY,
        resolveMetadata: async (audiopath: string) => {
          asked.push(audiopath);
          return { title: 'Radio Paradise - Main Mix', artist: '', album: '', coverurl: logo };
        },
      } as any,
    });

    const result = await recentsManager.get(2);
    assert.deepEqual(result.items.map((item) => item.coverurl), [logo, 'https://cdn.example/logo.png']);
    assert.deepEqual(result.items.map((item) => item.thumbnail), [logo, 'https://cdn.example/logo.png']);
    assert.deepEqual(asked, ['radioparadise:0'], 'only the catalogue station is looked up');
  });
});

test('a line-in is not a recent, and one kept before is no longer listed', async () => {
  await withTempCwd(async () => {
    const file = path.join(process.cwd(), 'data', 'recents', '9.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const kept = (audiopath: string, title: string) => ({ audiopath, title, coverurl: '', owner: 'nouser', owner_id: 'nouser', service: 'x', serviceType: 3, type: 2 });
    await fs.writeFile(file, JSON.stringify({ ts: 1, items: [kept('linein://deck', 'So What'), kept('https://example.com/radio.mp3', 'Web Radio')] }));
    const told: number[] = [];
    const recentsManager = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: (zoneId: number) => told.push(zoneId) } as any,
      contentPort: { getDefaultSpotifyAccountId: () => null, getBridgeRegistry: () => EMPTY_REGISTRY, resolveMetadata: async () => null } as any,
    });
    await recentsManager.record(9, { audiopath: 'linein://deck', title: 'Blue in Green' } as any);
    assert.deepEqual(told, []);
    assert.deepEqual((await recentsManager.get(9)).items.map((item) => item.title), ['Web Radio']);
  });
});
