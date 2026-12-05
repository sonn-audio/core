import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import {
  activateKept,
  buildsDir,
  newestUsable,
  notePlayed,
  placeBuild,
  selectKept,
} from '../src/adapters/inputs/spotify/soloist/soloistBuilds';
import { probeBinary, soloistBinaryPath } from '../src/adapters/inputs/spotify/soloist/soloistProcess';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import type { SoloistKeptBuild } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';

const DAY = 24 * 3600_000;
const NOW = Date.UTC(2026, 11, 5);

/** A stand-in for the program: all these paths ever ask of it is `--version`. */
function fakeSoloist(version: string, builtAtMs: number = NOW - 10 * DAY): Buffer {
  const stamp = Math.floor(builtAtMs / 1000);
  return Buffer.from(`#!/bin/sh\necho "soloist ${version} (build ${stamp})"\n`);
}

/** The data directory is relative to where the server runs, so each test gets its own. */
async function inScratchDir(work: () => Promise<void>): Promise<void> {
  const before = process.cwd();
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'soloist-builds-'));
  process.chdir(dir);
  try {
    await work();
  } finally {
    process.chdir(before);
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function keptVersions(): Promise<string[]> {
  const entries = await fsp.readdir(buildsDir()).catch(() => [] as string[]);
  return entries.filter((entry) => !entry.startsWith('.')).sort();
}

const build = (version: string, extra: Partial<SoloistKeptBuild> = {}): SoloistKeptBuild => ({
  version,
  installedAt: NOW - 30 * DAY,
  expiresAt: NOW + 60 * DAY,
  ...extra,
});

test('a new download of the version in use renews it and keeps nothing beside it', async () => {
  await inScratchDir(async () => {
    const first = await placeBuild(fakeSoloist('2.0.0.5', NOW - 80 * DAY), { activate: true, builds: [], now: NOW });
    assert.equal(first.outcome, 'installed');
    const again = await placeBuild(fakeSoloist('2.0.0.5', NOW - 1 * DAY), {
      activate: true,
      builds: first.builds,
      now: NOW,
    });
    assert.equal(again.outcome, 'renewed');
    assert.deepEqual(await keptVersions(), []);
    assert.equal(again.builds.length, 1);
    const probe = await probeBinary();
    assert.equal(probe.version, '2.0.0.5');
    assert.ok((probe.expiresAt ?? 0) > NOW + 80 * DAY, 'the renewed build is the one in use');
  });
});

test('a new version is put to use and the one it replaces is kept', async () => {
  await inScratchDir(async () => {
    const first = await placeBuild(fakeSoloist('1.4.0.33'), { activate: true, builds: [], now: NOW });
    const next = await placeBuild(fakeSoloist('2.0.0.5'), { activate: true, builds: first.builds, now: NOW });
    assert.equal(next.outcome, 'activated');
    assert.equal(next.previous, '1.4.0.33');
    assert.equal((await probeBinary()).version, '2.0.0.5');
    assert.deepEqual(await keptVersions(), ['1.4.0.33']);
    assert.deepEqual(next.builds.map((b) => b.version).sort(), ['1.4.0.33', '2.0.0.5']);
  });
});

test('with automatic updates off a new version waits beside the one in use', async () => {
  await inScratchDir(async () => {
    const first = await placeBuild(fakeSoloist('1.4.0.33'), { activate: true, builds: [], now: NOW });
    const next = await placeBuild(fakeSoloist('2.0.0.5'), { activate: false, builds: first.builds, now: NOW });
    assert.equal(next.outcome, 'kept');
    assert.equal(next.activeVersion, '1.4.0.33');
    assert.equal((await probeBinary()).version, '1.4.0.33');
    assert.deepEqual(await keptVersions(), ['2.0.0.5']);

    const back = await activateKept('2.0.0.5', next.builds, NOW);
    assert.equal(back.previous, '1.4.0.33');
    assert.equal((await probeBinary()).version, '2.0.0.5');
    assert.deepEqual(await keptVersions(), ['1.4.0.33'], 'going forward keeps the one left behind');
  });
});

test('a version nobody kept cannot be put to use', async () => {
  await inScratchDir(async () => {
    await placeBuild(fakeSoloist('2.0.0.5'), { activate: true, builds: [], now: NOW });
    await assert.rejects(() => activateKept('1.4.0.33', [], NOW), /not kept/);
    assert.equal((await probeBinary()).version, '2.0.0.5');
  });
});

test('a program that will not say its version is not taken', async () => {
  await inScratchDir(async () => {
    await assert.rejects(
      () => placeBuild(Buffer.from('#!/bin/sh\necho nope\n'), { activate: true, builds: [], now: NOW }),
      /version/,
    );
    assert.equal((await probeBinary()).present, false);
  });
});

test('the old versions on disk follow what is kept', async () => {
  await inScratchDir(async () => {
    let builds: SoloistKeptBuild[] = [];
    for (const version of ['1.4.0.33', '2.0.0.2', '2.0.0.4', '2.0.0.5', '2.0.0.6']) {
      builds = (await placeBuild(fakeSoloist(version), { activate: true, builds, now: NOW })).builds;
    }
    assert.equal(soloistBinaryPath().endsWith(path.join('soloist', 'soloist')), true);
    assert.deepEqual(await keptVersions(), ['2.0.0.4', '2.0.0.5']);
    assert.deepEqual(builds.map((b) => b.version).sort(), ['2.0.0.4', '2.0.0.5', '2.0.0.6']);
  });
});

// Several versions in a week pushed the one that last worked out of a plain count (#483).
test('the last version that played is kept however many newer ones arrive', () => {
  const builds = [
    build('2.0.0.6'),
    build('2.0.0.5'),
    build('2.0.0.4'),
    build('2.0.0.2'),
    build('1.4.0.33', { playedAt: NOW - 2 * DAY }),
  ];
  const { keep, drop } = selectKept(builds, '2.0.0.6', NOW);
  assert.deepEqual(keep.map((b) => b.version), ['2.0.0.6', '1.4.0.33', '2.0.0.5', '2.0.0.4']);
  assert.deepEqual(drop.map((b) => b.version), ['2.0.0.2']);
});

test('expired versions go, except the one in use', () => {
  const builds = [
    build('2.0.0.5', { expiresAt: NOW - DAY }),
    build('1.4.0.33', { expiresAt: NOW - DAY, playedAt: NOW - 3 * DAY }),
    build('2.0.0.4'),
  ];
  const { keep, drop } = selectKept(builds, '2.0.0.5', NOW);
  assert.deepEqual(keep.map((b) => b.version), ['2.0.0.5', '2.0.0.4']);
  assert.deepEqual(drop.map((b) => b.version), ['1.4.0.33']);
});

test('versions compare by number, so 2.0.0.10 is newer than 2.0.0.9', () => {
  const pick = newestUsable([build('2.0.0.9'), build('2.0.0.10'), build('2.0.0.11', { expiresAt: NOW })], '2.0.0.1', NOW);
  assert.equal(pick?.version, '2.0.0.10', 'the newest one that has not expired');
});

test('a version is marked as played at most once a day', () => {
  const first = notePlayed([], '2.0.0.5', NOW + 60 * DAY, NOW);
  assert.ok(first);
  assert.equal(first![0]!.playedAt, NOW);
  assert.equal(notePlayed(first!, '2.0.0.5', undefined, NOW + 3600_000), null);
  assert.equal(notePlayed(first!, '2.0.0.5', undefined, NOW + DAY)![0]!.playedAt, NOW + DAY);
});

// --- the service: what a check, a pick and the switch do with these ---

function serviceWith(soloist: Record<string, unknown>) {
  const cfg = { content: { spotify: { soloist: { ...soloist } } } } as any;
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (mutate: (c: any) => void) => {
      mutate(cfg);
    },
  } as unknown as ConfigPort;
  return { service: new SoloistPlaybackService(configPort), soloist: () => cfg.content.spotify.soloist };
}

/** Spotify out of reach: a check then only does what it can with what is on disk. */
async function offline(work: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('offline');
  }) as typeof fetch;
  try {
    await work();
  } finally {
    globalThis.fetch = original;
  }
}

test('a version picked by hand stays in use and switches automatic updates off', async () => {
  await inScratchDir(async () => {
    const first = await placeBuild(fakeSoloist('1.4.0.33'), { activate: true, builds: [], now: NOW });
    const next = await placeBuild(fakeSoloist('2.0.0.5'), { activate: true, builds: first.builds, now: NOW });
    const { service, soloist } = serviceWith({ builds: next.builds });
    await service.activateBuild('1.4.0.33');
    assert.equal((await probeBinary()).version, '1.4.0.33');
    assert.equal(soloist().autoUpdate, false);
    const history = await service.buildHistory();
    assert.equal(history.activeVersion, '1.4.0.33');
    assert.equal(history.autoUpdate, false);
  });
});

test('switching automatic updates back on puts the newer version that waited to use', async () => {
  await inScratchDir(async () => {
    const first = await placeBuild(fakeSoloist('1.4.0.33'), { activate: true, builds: [], now: NOW });
    const kept = await placeBuild(fakeSoloist('2.0.0.5'), { activate: false, builds: first.builds, now: NOW });
    const { service, soloist } = serviceWith({ autoUpdate: false, builds: kept.builds });
    await service.setAutoUpdate(true);
    assert.equal(soloist().autoUpdate, true);
    assert.equal((await probeBinary()).version, '2.0.0.5');
  });
});

test('an expired version gives way to the newest kept one, and updates go back on', async () => {
  await inScratchDir(async () => {
    const realNow = Date.now();
    const first = await placeBuild(fakeSoloist('2.0.0.5', realNow - 10 * DAY), { activate: true, builds: [], now: realNow });
    // Picked by hand, then left to run out.
    const old = await placeBuild(fakeSoloist('1.4.0.33', realNow - 95 * DAY), {
      activate: true,
      builds: first.builds,
      now: realNow - 10 * DAY,
    });
    assert.equal((await probeBinary()).version, '1.4.0.33');
    const { service, soloist } = serviceWith({ autoUpdate: false, builds: old.builds });
    await offline(() => (service as unknown as { updateBuild(r: string): Promise<void> }).updateBuild('daily'));
    assert.equal((await probeBinary()).version, '2.0.0.5');
    assert.equal(soloist().autoUpdate, true);
    assert.deepEqual(
      soloist().builds.map((b: SoloistKeptBuild) => b.version),
      ['2.0.0.5'],
      'the expired one is gone',
    );
  });
});

// An install from before versions were kept has its program on disk and nothing in the config.
test('the version in use is listed before anything was recorded about it', async () => {
  await inScratchDir(async () => {
    await placeBuild(fakeSoloist('2.0.0.5'), { activate: true, builds: [], now: NOW });
    const { service } = serviceWith({ build: { installedAt: NOW - 5 * DAY } });
    const history = await service.buildHistory();
    assert.equal(history.activeVersion, '2.0.0.5');
    assert.deepEqual(
      history.builds.map((b) => [b.version, b.installedAt, typeof b.expiresAt]),
      [['2.0.0.5', NOW - 5 * DAY, 'number']],
    );
  });
});
