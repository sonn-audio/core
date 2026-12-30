import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import { BeoLinkStateController } from '../src/application/zones/state/BeoLinkStateController';
import { resolveZoneStateControllerId } from '../src/application/zones/state/authorityPolicies';
import { AudioType } from '../src/domain/zones/enums';
import type { ZoneState } from '../src/domain/zones/zoneState';

const PRODUCT = '2797.1293039.12345678@products.bang-olufsen.com';
const ROOM = '1790.1179011.90001234@products.bang-olufsen.com';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A room and its product, which can be made to say something. */
async function room(output: Record<string, unknown>, volumes?: { maxVolume: number }) {
  const asked: string[] = [];
  let ears: ServerResponse | null = null;
  const web = createServer((request, response) => {
    if (request.url!.startsWith('/BeoNotify/Notifications')) {
      ears = response;
      response.flushHeaders();
      return;
    }
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      if (request.method !== 'GET') asked.push(`${request.method} ${request.url!.replace('/BeoZone/Zone/', '')} ${body}`.trim());
      response.end(JSON.stringify({ speaker: { level: 53, range: { maximum: 90 } } }));
    });
  }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  const origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const patches: Array<Partial<ZoneState>> = [];
  const takeovers: unknown[] = [];
  const own = { session: false, level: true, choosing: null as Promise<boolean> | null, asked: null as { level: number; at: number } | null, said: [] as number[], groups: 0 };
  const zone = { id: 1, name: 'Living', output: { host: origin, ...output }, volumes } as any;
  const controller = new BeoLinkStateController({
    zone,
    onStatePatch: (_zone, patch) => void patches.push(patch),
    onExternalTakeover: (_zone, takeover) => {
      own.session = false;
      takeovers.push(takeover);
    },
    hasOwnSession: () => own.session,
    onSpeakerGroup: () => void own.groups++,
    products: { addressOf: () => undefined, hasRoomLevel: () => own.level, saysLevel: (_jid, level) => void own.said.push(level), isChoosing: () => own.choosing, askedLevel: () => own.asked, listenAlong: async (...asked) => ({ asked, stop: async () => undefined }) as never },
  });
  controller.start();
  for (let i = 0; !ears && i < 100; i++) await wait(5);
  const say = async (type: string, data: object): Promise<Array<Partial<ZoneState>>> => {
    patches.length = 0;
    ears!.write(`${JSON.stringify({ notification: { type, data } })}\n`);
    await wait(20);
    return [...patches];
  };
  const does = async (command: string, payload?: string): Promise<boolean> => {
    const handled = controller.handleCommand(command, payload);
    await wait(30);
    return handled;
  };
  const close = (): void => {
    controller.stop();
    web.closeAllConnections();
    web.close();
  };
  return { controller, patches, zone, asked, own, takeovers, origin, say, does, close };
}

const source = (jid: string, friendlyName: string, type: string, category: string) => ({
  primary: `x:${jid}`,
  primaryJid: jid,
  primaryExperience: { source: { id: `x:${jid}`, friendlyName, sourceType: { type }, category, product: { jid } }, state: 'play' },
});
const volume = (level: number) => ({ speaker: { level, muted: false, range: { minimum: 0, maximum: 90 } } });

test('beolink controller: what is wired to the product plays on after its track ended', async () => {
  const { say, close } = await room({});
  for (const [type, audiotype] of [['LINE IN', AudioType.LineIn], ['BLUETOOTH', AudioType.Bluetooth]] as const) {
    const [patch] = await say('SOURCE', source(PRODUCT, 'Turntable', type, 'MUSIC'));
    assert.equal(patch!.audiotype, audiotype);
    assert.equal(patch!.title, 'Turntable');
    assert.deepEqual(await say('NOW_PLAYING_ENDED', {}), []);
  }
  assert.equal((await say('SOURCE', source(PRODUCT, 'AirPlay', 'AIRPLAY', 'MUSIC')))[0]!.audiopath, 'airplay://external');
  assert.equal((await say('NOW_PLAYING_ENDED', {}))[0]!.mode, 'stop');
  close();
});

test('beolink controller: an input shows nothing of what played before it, and no time', async () => {
  const { say, close } = await room({});
  const bare = (patch?: Partial<ZoneState>) => [patch?.title, patch?.artist, patch?.album, patch?.coverurl, patch?.duration, patch?.time];
  const track = { name: 'Gimme', artist: 'David Guetta', album: 'Gimme', duration: 160, trackImage: [{ url: '/cover.jpg' }] };
  await say('SOURCE', source(PRODUCT, 'Spotify', 'SPOTIFY', 'MUSIC'));
  await say('NOW_PLAYING_STORED_MUSIC', track);
  const tv = source(PRODUCT, 'Apple TV', 'HDMI', 'MEDIA');
  assert.deepEqual(bare((await say('SOURCE', tv))[0]), ['Apple TV', '', '', '', 0, 0]);
  const [patch] = await say('PROGRESS_INFORMATION', { state: 'play', position: 8411966, playQueueItemId: 'AUX' });
  assert.deepEqual([patch!.title, patch!.mode, patch!.time], ['Apple TV', 'play', undefined]);
  assert.deepEqual(bare((await say('SOURCE', tv))[0]), ['Apple TV', '', '', '', 0, 0], 'also when we come in the middle of it');

  const phone = source(PRODUCT, 'Bluetooth', 'BLUETOOTH', 'MUSIC');
  phone.primary = `bluetooth:${PRODUCT}`;
  assert.equal((await say('SOURCE', phone))[0]!.artist, '');
  assert.equal((await say('NOW_PLAYING_STORED_MUSIC', { name: 'So What', artist: 'Miles Davis' }))[0]!.coverurl, undefined, 'not the cover from before the television');
  assert.equal((await say('SOURCE', phone))[0]!.artist, undefined, 'the same source again leaves its song');
  close();
});

test('beolink controller: a cover on a fixed address is fetched again for another track, a station has its name', async () => {
  const { say, origin, close } = await room({});
  const track = (name: string) => say('NOW_PLAYING_STORED_MUSIC', { name, artist: 'Miles Davis', album: 'Kind of Blue', trackImage: [{ url: '/cover.jpg' }] });
  assert.equal((await track('So What'))[0]!.coverurl, `${origin}/cover.jpg?cb=1&album=Kind+of+Blue`);
  assert.equal((await track('So What'))[0]!.coverurl, `${origin}/cover.jpg?cb=1&album=Kind+of+Blue`);
  assert.equal((await track('Blue in Green'))[0]!.coverurl, `${origin}/cover.jpg?cb=2&album=Kind+of+Blue`);
  const [patch] = await say('NOW_PLAYING_NET_RADIO', { name: 'RTV Noord', liveDescription: 'Het nieuws' });
  assert.deepEqual([patch!.station, patch!.title, patch!.artist], ['RTV Noord', 'Het nieuws', '']);
  close();
});

test('beolink controller: the controls of the room reach the product', async () => {
  const { say, does, asked, close } = await room({});
  await say('VOLUME', volume(53));
  for (const [command, payload] of [['queueplus'], ['groupJoin', 'my-group'], ['volume', '95'], ['volume', '-5']] as const) {
    assert.equal(await does(command, payload), true);
  }
  assert.equal(await does('volume_set', '20'), false);
  assert.deepEqual(asked, [
    'POST Stream/Forward',
    'POST Device/OneWayJoin/my-group',
    'PUT Sound/Volume/Speaker/Level {"level":90}',
    'PUT Sound/Volume/Speaker/Level {"level":85}',
  ]);
  close();
});

test('beolink controller: in a room that plays over BeoLink only the level comes back, up to the most of the room', async () => {
  const { zone, say, does, asked, own, takeovers, close } = await room({ id: 'beolink', jid: PRODUCT }, { maxVolume: 60 });
  assert.equal(resolveZoneStateControllerId(zone), 'beolink');
  assert.equal(await does('play'), false, 'play is for the queue of the room');
  own.session = true;
  assert.equal(await does('volume', '30'), false, 'the room keeps the level until the product plays');
  assert.deepEqual(await say('SOURCE', source(ROOM, 'Living', 'MUSIC', 'MUSIC')), []);
  assert.deepEqual(await say('NOW_PLAYING_STORED_MUSIC', { name: 'So What' }), []);
  assert.deepEqual(await say('PROGRESS_INFORMATION', { state: 'play', position: 3 }), []);
  // A television that wakes for our music says its own level first.
  own.level = false;
  assert.deepEqual(await say('VOLUME', volume(25)), []);
  assert.equal(own.said.at(-1), 25);
  assert.equal(await does('volume', '30'), false);
  own.level = true;
  assert.deepEqual(await say('VOLUME', volume(40)), [{ volume: 40 }]);
  assert.deepEqual(await say('VOLUME', volume(80)), []);
  assert.deepEqual(asked, ['PUT Sound/Volume/Speaker/Level {"level":60}']);
  assert.equal(await does('volume', '+20'), true);
  assert.equal(asked.at(-1), 'PUT Sound/Volume/Speaker/Level {"level":60}');
  // Paused, and later stopped: the product goes back to its own level.
  assert.deepEqual(await say('SOURCE', {}), []);
  assert.deepEqual(await say('VOLUME', volume(25)), []);
  own.session = false;
  assert.deepEqual(await say('VOLUME', volume(25)), []);
  assert.deepEqual(takeovers, []);
  close();
});

test('beolink controller: a level from before the one just asked for does not come back, unless it stays', async () => {
  const { patches, say, does, own, close } = await room({ id: 'beolink', jid: PRODUCT }, { maxVolume: 60 });
  own.session = true;
  await say('SOURCE', source(ROOM, 'Living', 'MUSIC', 'MUSIC'));
  // The output has just set the level of the room.
  own.asked = { level: 40, at: Date.now() };
  assert.deepEqual(await say('VOLUME', volume(30)), []);
  assert.deepEqual(await say('VOLUME', volume(40)), [{ volume: 40 }]);
  await wait(1050);
  assert.deepEqual(await say('VOLUME', volume(41)), [{ volume: 41 }], 'the older level is forgotten, and a button is followed at once');
  // Somebody turned the product itself in that same second.
  own.asked = { level: 40, at: Date.now() - 900 };
  assert.deepEqual(await say('VOLUME', volume(35)), []);
  await wait(120);
  assert.deepEqual(patches, [{ volume: 35 }]);
  // Before the product has the level of its room, it is put right without waiting.
  own.level = false;
  own.asked = { level: 40, at: Date.now() };
  await say('VOLUME', volume(25));
  assert.equal(own.said.at(-1), 25);
  // A source of the product itself, of which the level goes past the output.
  own.level = true;
  own.asked = null;
  own.session = false;
  await say('SOURCE', source(PRODUCT, 'B&O Radio', 'BEO RADIO', 'RADIO'));
  await does('volume', '50');
  assert.deepEqual(await say('VOLUME', volume(45)), []);
  assert.deepEqual(await say('VOLUME', volume(50)), [{ volume: 50 }]);
  close();
});

test('beolink controller: a source of the product itself takes the room over, and is followed and controlled', async () => {
  const { say, does, asked, own, takeovers, close } = await room({ id: 'beolink', jid: PRODUCT });
  own.session = true;
  await say('SOURCE', source(ROOM, 'Living', 'MUSIC', 'MUSIC'));
  await say('SOURCE', {});
  assert.deepEqual(await say('VOLUME', volume(25)), []);
  const [patch] = await say('SOURCE', source(PRODUCT, 'B&O Radio', 'BEO RADIO', 'RADIO'));
  assert.deepEqual(takeovers, [{ mediaUrl: '', sourceName: 'B&O Radio', input: false }]);
  assert.deepEqual([patch!.sourceName, patch!.mode, patch!.volume], ['B&O Radio', 'play', 25]);
  assert.deepEqual(await say('VOLUME', volume(33)), [{ volume: 33 }]);
  assert.equal((await say('NOW_PLAYING_NET_RADIO', { name: 'RTV Noord' }))[0]!.title, 'RTV Noord');
  assert.equal(await does('volume_set', '20'), true, 'as the level of a group is set');
  await does('stop');
  assert.deepEqual(asked, ['PUT Sound/Volume/Speaker/Level {"level":20}', 'POST Stream/Stop']);
  assert.equal((await say('SOURCE', {}))[0]!.volume, undefined, 'at rest the room keeps its level');
  await say('SOURCE', source(PRODUCT, 'B&O Radio', 'BEO RADIO', 'RADIO'));
  // Our own play, while the radio is still on: nothing of the radio comes through any more.
  own.session = true;
  assert.deepEqual(await say('SOURCE', source(PRODUCT, 'B&O Radio', 'BEO RADIO', 'RADIO')), []);
  assert.equal(takeovers.length, 1);
  close();
});

test('beolink controller: other rooms may hear a source of the product itself, unless it is protected or ours', async () => {
  const { controller, say, close } = await room({ id: 'beolink', jid: PRODUCT });
  const radio = (scheme: string, linkable = true, jid = PRODUCT) => {
    const said = source(jid, 'B&O Radio', 'BEO RADIO', 'RADIO');
    Object.assign(said.primaryExperience.source, { linkable, contentProtection: { schemeList: [scheme] } });
    return said;
  };
  assert.equal(controller.getOwnSource(), null);
  await say('SOURCE', radio('NONE'));
  assert.equal(controller.getOwnSource(), `x:${PRODUCT}`);
  const { asked } = (await controller.hearOwnSource([2], () => undefined)) as unknown as { asked: unknown[] };
  assert.deepEqual(asked.slice(0, 3), [1, { jid: PRODUCT, source: { id: 'x', name: 'B&O Radio', type: 'BEO RADIO', category: 'RADIO' } }, [2]]);
  for (const said of [radio('PROPRIETARY'), radio('NONE', false), radio('NONE', true, ROOM), {}]) {
    await say('SOURCE', said);
    assert.equal(controller.getOwnSource(), null);
    await assert.rejects(controller.hearOwnSource([2], () => undefined));
  }
  close();
});

test('beolink controller: a product that plays along with another is in its group, and is stopped by itself', async () => {
  const { controller, say, does, asked, own, close } = await room({ id: 'beolink', jid: PRODUCT });
  const core = '3051.1293042.12345678@products.bang-olufsen.com';
  const lineIn = (jid: string) => {
    const data = source(jid, 'Line-In', 'LINE IN', 'MUSIC');
    return { ...data, primaryExperience: { ...data.primaryExperience, source: { ...data.primaryExperience.source, linkable: true } } };
  };
  await say('SOURCE', lineIn(PRODUCT));
  assert.deepEqual([controller.getSpeakerGroup(), controller.getLinkableSource(), own.groups], [{ playerId: PRODUCT, coordinatorId: PRODUCT, memberIds: undefined }, `x:${PRODUCT}`, 0]);
  assert.deepEqual(await say('SOURCE_EXPERIENCE_CHANGED', { primaryExperience: { listener: [core, PRODUCT] } }), []);
  assert.deepEqual([controller.getSpeakerGroup()?.memberIds, own.groups], [[core, PRODUCT], 1]);
  own.groups = 0;
  await controller.takeAlong(core);
  await say('SOURCE', lineIn(core));
  assert.deepEqual([controller.getSpeakerGroup(), controller.getLinkableSource(), own.groups], [{ playerId: PRODUCT, coordinatorId: core, memberIds: undefined }, null, 1]);
  assert.equal(await does('stop'), true);
  assert.deepEqual(asked, [`POST ActiveSources/primaryExperience {"listener":{"jid":"${core}"}}`, 'DELETE ActiveSources/primaryExperience']);
  assert.equal((await say('SOURCE', {}))[0]!.mode, 'stop');
  await say('SOURCE', lineIn(core));
  // Our own music is not that of another product.
  await say('SOURCE', lineIn(ROOM));
  assert.deepEqual([controller.getSpeakerGroup(), own.groups], [null, 4]);
  close();
});

test('beolink controller: a product that goes to an item of our queue does not take the room over', async () => {
  const { own, takeovers, say, close } = await room({ id: 'beolink', jid: PRODUCT });
  own.session = true;
  await say('SOURCE', source(ROOM, 'Music', 'MUSIC', 'MUSIC'));
  for (const isOurs of [true, false]) {
    let settle = (_isOurs: boolean): void => undefined;
    own.choosing = new Promise((resolve) => (settle = resolve));
    assert.deepEqual(await say('SOURCE', source(PRODUCT, 'Music', 'MUSIC', 'MUSIC')), []);
    assert.deepEqual(await say('NOW_PLAYING_STORED_MUSIC', { name: 'So What', artist: 'Miles Davis' }), []);
    assert.equal(takeovers.length, 0);
    own.choosing = null;
    settle(isOurs);
    await wait(5);
    assert.equal(takeovers.length, isOurs ? 0 : 1);
  }
  close();
});
