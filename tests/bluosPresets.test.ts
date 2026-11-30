import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from './testHarness';
import { ContentManager } from '../src/adapters/content/contentManager';
import { BLUOS_ICON_FILE, BluOsPresetsProvider } from '../src/adapters/content/providers/bluos/bluosPresetsProvider';
import { playBluOsPreset } from '../src/application/zones/state/bluos/bluosPresetPlay';
import {
  bluOsPresetAudiopath,
  parseBluOsPresetAudiopath,
  BluOsZonePlaybacks,
  type BluOsZonePlayback,
} from '../src/shared/bluos/bluosOwnStream';
import type { BluOsPreset } from '../src/shared/bluos/bluosStatus';
import type { ConfigPort } from '../src/ports/ConfigPort';

// A BluOS player's presets in sonn's radio menu, played by the player itself.

const PRESETS: BluOsPreset[] = [
  { id: 1, name: 'FIP', url: 'Airable:radio:https://0000000000.airable.io/radio/station/2222222222222222', image: 'http://static.airable.io/79/52/231493.png' },
  { id: 2, name: 'The Main Mix', url: 'RadioParadise:/0:20', image: 'https://img.radioparadise.com/channels/0/0/cover_512x512/0.jpg' },
  { id: 3, name: '', url: 'TuneIn:s1', image: '/Artwork?service=TuneIn&id=s1' },
];

function fakePlayback(options: { name?: string; live?: boolean; presets?: BluOsPreset[] | Error } = {}): BluOsZonePlayback & { played: number[] } {
  const played: number[] = [];
  return {
    played,
    playerName: () => options.name ?? 'NAD M10',
    acceptsPlayback: () => options.live ?? true,
    presets: async () => {
      if (options.presets instanceof Error) throw options.presets;
      return options.presets ?? PRESETS;
    },
    playPreset: async (id) => {
      played.push(id);
    },
    playStream: async () => undefined,
    pauseStream: async () => undefined,
    resumeStream: async () => undefined,
    stopStream: async () => undefined,
  };
}

test('bluos preset audiopath names the zone and the preset, and nothing else parses as one', () => {
  assert.equal(bluOsPresetAudiopath(5, 2), 'bluos:preset:5:2');
  assert.deepEqual(parseBluOsPresetAudiopath('bluos:preset:5:2'), { zoneId: 5, presetId: 2 });
  assert.deepEqual(parseBluOsPresetAudiopath(' bluos:preset:12:40 '), { zoneId: 12, presetId: 40 });
  for (const other of ['bluos:preset:5', 'bluos:preset:5:0', 'bluos:preset:x:1', 'bluos:preset:5:1:2', 'bluos:http', 'bluos:RadioParadise', 'tunein:station:b64_x', '', null, undefined]) {
    assert.equal(parseBluOsPresetAudiopath(other), null, String(other));
  }
});

test("bluos presets provider lists one player's presets, never a preset's own URL", async () => {
  const provider = new BluOsPresetsProvider({ followed: () => [{ zoneId: 5, playback: fakePlayback() }] });
  assert.deepEqual(provider.getMenuEntry(), {
    cmd: 'bluos',
    name: 'NAD M10',
    icon: '/assets/icons/bluos-logo.png',
    root: 'start',
    description: "The player's own presets, played by the player itself.",
  });
  const folder = await provider.getFolder('start', 0, 50);
  assert.ok(folder);
  assert.equal(folder.name, 'NAD M10');
  assert.equal(folder.totalitems, 3);
  assert.deepEqual(
    folder.items.map((item) => [item.name, item.kind, item.audiopath, item.coverurl]),
    [
      ['FIP', 'radio', 'bluos:preset:5:1', 'http://static.airable.io/79/52/231493.png'],
      ['The Main Mix', 'radio', 'bluos:preset:5:2', 'https://img.radioparadise.com/channels/0/0/cover_512x512/0.jpg'],
      // No name: its number. A logo that is a path on the player is left out.
      ['Preset 3', 'radio', 'bluos:preset:5:3', ''],
    ],
  );
  assert.doesNotMatch(JSON.stringify(folder), /airable\.io\/radio|RadioParadise:|TuneIn:/, 'preset URLs can carry account data');
  assert.deepEqual((await provider.getFolder('start', 1, 1))?.items.map((item) => item.name), ['The Main Mix']);
  assert.equal(await provider.getFolder('bluos_zone_9', 0, 50), null);

  // A preset numbered outside what `/Preset?id=` takes gets no row: it could not be asked for.
  const odd = new BluOsPresetsProvider({
    followed: () => [{ zoneId: 5, playback: fakePlayback({ presets: [{ ...PRESETS[0]!, id: 0 }, { ...PRESETS[1]!, id: 10_000 }, PRESETS[2]!] }) }],
  });
  assert.deepEqual((await odd.getFolder('start', 0, 50))?.items.map((item) => item.audiopath), ['bluos:preset:5:3']);
});

test('bluos presets provider shows nothing unless a player can be asked to play, and survives a failed read', async () => {
  assert.equal(new BluOsPresetsProvider({ followed: () => [] }).getMenuEntry(), null);
  const dryRun = new BluOsPresetsProvider({ followed: () => [{ zoneId: 5, playback: fakePlayback({ live: false }) }] });
  assert.equal(dryRun.getMenuEntry(), null);
  assert.equal(await dryRun.getFolder('start', 0, 50), null);
  const unreachable = new BluOsPresetsProvider({ followed: () => [{ zoneId: 5, playback: fakePlayback({ presets: new Error('fetch failed') }) }] });
  assert.deepEqual((await unreachable.getFolder('start', 0, 50))?.items, []);
});

test('bluos presets provider gives several players a folder each', async () => {
  const provider = new BluOsPresetsProvider({ followed: () => [
    { zoneId: 5, playback: fakePlayback({ name: 'Office' }) },
    { zoneId: 9, playback: fakePlayback({ name: '', presets: [PRESETS[1]!] }) },
  ] });
  assert.equal(provider.getMenuEntry()?.name, 'BluOS');
  const start = await provider.getFolder('start', 0, 50);
  assert.deepEqual(start?.items.map((item) => [item.id, item.name, item.kind]), [
    ['bluos_zone_5', 'Office', 'folder'],
    ['bluos_zone_9', 'BluOS 9', 'folder'],
  ]);
  assert.deepEqual((await provider.getFolder('bluos_zone_9', 0, 50))?.items.map((item) => item.audiopath), ['bluos:preset:9:2']);
  assert.equal(await provider.getFolder('zone_9', 0, 50), null);
  assert.equal(await provider.getFolder('bluos_zone_7', 0, 50), null);
});

test("content manager lists a followed player's presets in the Loxone app's radio menu and as its service folder", async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const playbacks = new BluOsZonePlaybacks();
  const manager = new ContentManager({} as any, configPort, { get: () => ({}) } as any, {} as any, playbacks);
  assert.equal((await manager.getLoxoneRadios()).some((entry) => entry.cmd === 'bluos'), false);
  const unregister = playbacks.register(5, fakePlayback());
  try {
    const entry = (await manager.getLoxoneRadios()).find((radio) => radio.cmd === 'bluos');
    assert.equal(entry?.name, 'NAD M10');
    const viaService = await (manager as any).fetchServiceFolder('bluos', 'nouser', 'root', 0, 50);
    assert.deepEqual(
      viaService?.items.map((item: { audiopath: string }) => item.audiopath),
      ['bluos:preset:5:1', 'bluos:preset:5:2', 'bluos:preset:5:3'],
    );
  } finally {
    unregister();
  }
  assert.equal((await manager.getLoxoneRadios()).some((entry) => entry.cmd === 'bluos'), false);
});

test('content manager keeps the presets out of the radio list remotes and media clients share', async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const playbacks = new BluOsZonePlaybacks();
  const manager = new ContentManager({} as any, configPort, { get: () => ({}) } as any, {} as any, playbacks);
  const unregister = playbacks.register(5, fakePlayback());
  try {
    // BeoRemote's radio menu is built from `getRadios`, shared by every zone on the remote.
    assert.equal((await manager.getRadios()).some((entry) => entry.cmd === 'bluos'), false);
    // DLNA, Subsonic and `/api/v1` browse `getRadioFolder`, with no zone to play a preset on.
    const start = await manager.getRadioFolder('start', 0, 50);
    assert.equal(start?.items.some((item) => item.id === 'bluos'), false);
    assert.equal(await manager.getRadioFolder('bluos', 0, 50), null);
    assert.equal(await manager.getRadioFolder('bluos_zone_5', 0, 50), null);
  } finally {
    unregister();
  }
});

test('content manager gives the radio menu entry the bluos logo, at the address the loxone app reaches', async () => {
  const configPort = {
    getConfig: () => ({ content: {}, system: { audioserver: { ip: '192.0.2.10' } } }),
  } as unknown as ConfigPort;
  const playbacks = new BluOsZonePlaybacks();
  const manager = new ContentManager({} as any, configPort, { get: () => ({}) } as any, {} as any, playbacks);
  const unregister = playbacks.register(5, fakePlayback());
  try {
    const entry = (await manager.getLoxoneRadios()).find((radio) => radio.cmd === 'bluos');
    assert.equal(entry?.icon, 'http://192.0.2.10:7090/assets/icons/bluos-logo.png');
  } finally {
    unregister();
  }
  // Served as Radio Paradise's logos are: from `public/assets/icons`.
  assert.ok(existsSync(path.join(process.cwd(), 'public', 'assets', 'icons', BLUOS_ICON_FILE)));
});

test("content manager opens each player's folder through the Loxone app's service path", async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const playbacks = new BluOsZonePlaybacks();
  const manager = new ContentManager({} as any, configPort, { get: () => ({}) } as any, {} as any, playbacks);
  const unregisterOffice = playbacks.register(5, fakePlayback({ name: 'Office' }));
  const unregisterKitchen = playbacks.register(9, fakePlayback({ name: 'Kitchen', presets: [PRESETS[1]!] }));
  try {
    const start = await manager.getServiceFolder('bluos', 'bluos', 'start', 0, 50);
    assert.deepEqual(start?.items.map((item) => [item.id, item.name]), [
      ['bluos_zone_5', 'Office'],
      ['bluos_zone_9', 'Kitchen'],
    ]);
    const kitchen = await manager.getServiceFolder('bluos', 'bluos', 'bluos_zone_9', 0, 50);
    assert.equal(kitchen?.name, 'Kitchen');
    assert.deepEqual(kitchen?.items.map((item) => item.audiopath), ['bluos:preset:9:2']);
    // A player that is not followed, or an id of no BluOS folder, opens an empty folder.
    assert.deepEqual((await manager.getServiceFolder('bluos', 'bluos', 'bluos_zone_7', 0, 50))?.items, []);
    assert.deepEqual((await manager.getServiceFolder('bluos', 'bluos', 'zone_9', 0, 50))?.items, []);
  } finally {
    unregisterKitchen();
    unregisterOffice();
  }
});

test('content manager reads the presets from the player each time the folder is opened, never from its cache', async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const playbacks = new BluOsZonePlaybacks();
  const manager = new ContentManager({} as any, configPort, { get: () => ({}) } as any, {} as any, playbacks);
  const presets = [...PRESETS];
  const unregister = playbacks.register(5, fakePlayback({ presets }));
  try {
    const names = async () => (await manager.getServiceFolder('bluos', 'bluos', 'start', 0, 50))?.items.map((item) => item.name);
    assert.deepEqual(await names(), ['FIP', 'The Main Mix', 'Preset 3']);
    // Changed on the player: the next opening shows it.
    presets[0] = { ...(presets[0] as BluOsPreset), name: 'Musiq3' };
    presets.push({ id: 4, name: 'Classic 21', url: 'TuneIn:s4', image: null });
    assert.deepEqual(await names(), ['Musiq3', 'The Main Mix', 'Preset 3', 'Classic 21']);
  } finally {
    unregister();
  }
});

test("a preset plays on its own zone's player only, alone, with commands live", async () => {
  const playback = fakePlayback();
  const playbackFor = (zoneId: number) => (zoneId === 5 ? playback : null);
  assert.equal(await playBluOsPreset(5, 'tunein:station:b64_x', { followsLeader: false, playbackFor }), null);
  assert.deepEqual(await playBluOsPreset(5, 'bluos:preset:5:2', { followsLeader: false, playbackFor }), { played: true });
  assert.deepEqual(playback.played, [2]);

  const refused = async (zoneId: number, uri: string, followsLeader: boolean, pattern: RegExp, lookup = playbackFor) => {
    const result = await playBluOsPreset(zoneId, uri, { followsLeader, playbackFor: lookup });
    assert.equal(result?.played, false);
    assert.match(result && !result.played ? result.reason : '', pattern);
  };
  await refused(6, 'bluos:preset:5:2', false, /another room/);
  await refused(5, 'bluos:preset:5:2', true, /group/);
  await refused(5, 'bluos:preset:5:2', false, /unavailable/, () => null);
  await refused(5, 'bluos:preset:5:2', false, /unavailable/, () => fakePlayback({ live: false }));
  const failing = { ...fakePlayback(), playPreset: async () => Promise.reject(new Error('the BluOS player did not start its preset')) };
  await refused(5, 'bluos:preset:5:2', false, /did not start/, () => failing);
  assert.deepEqual(playback.played, [2], 'nothing more played');
});
