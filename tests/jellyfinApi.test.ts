import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { JellyfinApi } from '../src/adapters/jellyfin/jellyfinApi';
import { JellyfinAccounts } from '../src/adapters/jellyfin/jellyfinAccounts';
import { encodeSongId } from '../src/adapters/subsonic/subsonicIds';
import { OutsideListeners } from '../src/application/playback/outsideListeners';
import { buildBrowsableServices, parseProviderAllowlist } from '../src/adapters/content/browsableServices';
import { buildJellyfinAccessRoutes } from '../src/adapters/http/adminApi/jellyfin/jellyfinAccessHandlers';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';
import type { ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

// An app made for Jellyfin, over real requests: what it sends is what Finamp sends.

type Answer = { status: number; body: any; text: string };

const song = (name: string): ContentFolderItem => ({
  id: name, name, kind: 'track', audiopath: `library://${name}.flac`, artist: 'Autechre', album: 'Amber', duration: 200,
});

function listing(folderId: string, offset: number, limit: number): ContentFolder {
  const of = (items: ContentFolderItem[]): ContentFolder => ({
    id: folderId, name: folderId, items: items.slice(offset, offset + limit), totalitems: items.length, start: offset,
  });
  const row = (id: string, name: string): ContentFolderItem => ({ id, name, kind: 'folder' });
  switch (folderId) {
    case 'root':
      return of([row('library-local', 'Local Media')]);
    case 'library-local':
      return of([row('library-local-albums', 'Albums'), row('library-local-artists', 'Artists'), row('library-local-tracks', 'Tracks')]);
    case 'library-local-albums':
      return of([{ id: 'library:album:amber', name: 'Amber', kind: 'album', artist: 'Autechre' }]);
    case 'library-local-artists':
      return of([{ id: 'library:artist:ae', name: 'Autechre', kind: 'artist' }]);
    default:
      // The album, the list of all tracks, and an artist whose folder holds tracks only.
      return of([song('Foil'), song('Montreal'), song('Silverside')]);
  }
}

async function withApi(
  run: (h: {
    ask: (method: string, url: string, options?: { token?: string; body?: unknown }) => Promise<Answer>;
    signIn: () => Promise<{ token: string; user: string }>;
    restart: () => Promise<void>;
    listeners: OutsideListeners;
    config: any;
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jellyfin-access-'));
  const config: any = {
    system: {
      audioserver: { mode: 'standalone', paired: false, ip: '192.168.1.209', macId: 'aabbcc', name: 'Attic' },
      users: [{ username: 'anna', password: 's3cret' }],
    },
    content: { jellyfinAccess: { enabled: true }, streamingServices: [] },
  };
  const configPort = { getConfig: () => config } as unknown as ConfigPort;
  const contentManager: any = {
    getMediaFolder: async (id: string, offset: number, limit: number) => listing(id, offset, limit),
    getRadioFolder: async () => null,
    globalSearch: async () => ({ result: { track: [song('Foil'), song('Montreal')], album: [], artist: [] } }),
    resolveMetadata: async (audiopath: string) => ({
      title: audiopath.replace(/^library:\/\/|\.flac$/g, ''), artist: 'Autechre', album: 'Amber', duration: 200,
    }),
  };
  contentManager.listBrowsableServices = (providers?: string[]) =>
    buildBrowsableServices(configPort, contentManager, parseProviderAllowlist(providers));
  const content = { providerForAudiopath: () => null, resolveMetadata: contentManager.resolveMetadata } as unknown as ContentPort;
  const listeners = new OutsideListeners();
  const make = (accounts: JellyfinAccounts) =>
    new JellyfinApi(configPort, contentManager as ContentManager, content, {} as EnginePort, listeners, undefined, accounts);
  const file = path.join(dir, 'access.json');
  let accounts = new JellyfinAccounts(configPort, file);
  let api = make(accounts);

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    if (!api.matches(pathname)) {
      res.writeHead(418).end();
      return;
    }
    void api.handle(req, res, pathname);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jellyfin`;

  const ask = async (method: string, url: string, { token, body }: { token?: string; body?: unknown } = {}): Promise<Answer> => {
    const response = await fetch(base + url, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `MediaBrowser ${token ? `UserId="u", Token="${token}", ` : ''}Client="Finamp", Device="iPhone",DeviceId="x-", Version="1.0.2"`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not every answer has a body */
    }
    return { status: response.status, body: parsed, text };
  };
  const signIn = async (): Promise<{ token: string; user: string }> => {
    const { status, body } = await ask('POST', '/Users/AuthenticateByName', { body: { Username: 'anna', Pw: 's3cret' } });
    assert.equal(status, 200);
    return { token: body.AccessToken, user: body.User.Id };
  };
  const restart = async (): Promise<void> => {
    await accounts.flush();
    accounts = new JellyfinAccounts(configPort, file);
    api = make(accounts);
  };
  try {
    await run({ ask, signIn, restart, listeners, config });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await accounts.flush();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const names = (answer: Answer): string[] => answer.body.Items.map((item: { Name: string }) => item.Name);

test('jellyfin api: it answers only once it is switched on, and only to who signed in', async () => {
  await withApi(async ({ ask, signIn, config }) => {
    const info = await ask('GET', '/System/Info/Public');
    assert.equal(info.body.ProductName, 'Jellyfin Server');
    assert.equal(info.body.ServerName, 'Attic');
    assert.equal((await ask('GET', '/Items')).status, 401);
    assert.equal((await ask('GET', '/Items', { token: 'made-up' })).status, 401);
    const wrong = await ask('POST', '/Users/AuthenticateByName', { body: { Username: 'anna', Pw: 'guess' } });
    assert.equal(wrong.status, 401);
    const { token } = await signIn();
    assert.equal((await ask('GET', '/Users/Me', { token })).body.Name, 'anna');
    config.content.jellyfinAccess.enabled = false;
    assert.equal((await ask('GET', '/System/Info/Public')).status, 418);
  });
});

test('jellyfin api: an app stays signed in over a restart, until it signs out or the password changes', async () => {
  await withApi(async ({ ask, signIn, restart, config }) => {
    const first = await signIn();
    const second = await signIn();
    await restart();
    assert.equal((await ask('GET', '/Users/Me', { token: first.token })).status, 200);
    assert.equal((await ask('POST', '/Sessions/Logout', { token: first.token })).text, '');
    assert.equal((await ask('GET', '/Users/Me', { token: first.token })).status, 401);
    assert.equal((await ask('GET', '/Users/Me', { token: second.token })).status, 200);
    config.system.users[0].password = 'changed';
    assert.equal((await ask('GET', '/Users/Me', { token: second.token })).status, 401);
  });
});

test('jellyfin api: a library is browsed by album and by artist', async () => {
  await withApi(async ({ ask, signIn }) => {
    const { token, user } = await signIn();
    const views = await ask('GET', `/Users/${user}/Views`, { token });
    assert.equal(views.body.Items.length, 1, 'a service with nothing to list is not a library');
    const view = views.body.Items[0].Id;
    const albums = await ask('GET', `/Users/${user}/Items?includeItemTypes=MusicAlbum&ParentId=${view}&Recursive=true`, { token });
    assert.deepEqual(names(albums), ['Amber']);
    const tracks = await ask('GET', `/Items?ParentId=${albums.body.Items[0].Id}&IncludeItemTypes=Audio`, { token });
    assert.deepEqual(names(tracks), ['Foil', 'Montreal', 'Silverside']);
    assert.deepEqual(tracks.body.Items.map((item: any) => item.IndexNumber), [1, 2, 3]);
    const page = await ask('GET', `/Items?ParentId=${albums.body.Items[0].Id}&IncludeItemTypes=Audio&StartIndex=1&Limit=1`, { token });
    assert.deepEqual(names(page), ['Montreal']);
    const artists = await ask('GET', `/Artists/AlbumArtists?ParentId=${view}`, { token });
    assert.deepEqual(names(artists), ['Autechre']);
    const own = await ask('GET', `/Items?AlbumArtistIds=${artists.body.Items[0].Id}&IncludeItemTypes=MusicAlbum`, { token });
    assert.deepEqual(names(own), ['Amber'], 'an artist that lists tracks only has them put into albums');
  });
});

test('jellyfin api: favourites and what was played are kept per account', async () => {
  await withApi(async ({ ask, signIn, restart, listeners }) => {
    const { token, user } = await signIn();
    const foil = encodeSongId('library://Foil.flac');
    const montreal = encodeSongId('library://Montreal.flac');
    const marked = await ask('POST', `/Users/${user}/FavoriteItems/${foil}`, { token });
    assert.equal(marked.body.IsFavorite, true);
    const started = await ask('POST', '/Sessions/Playing', { token, body: { ItemId: montreal } });
    assert.equal(started.status, 204);
    assert.equal(started.text, '');
    assert.equal(listeners.list()[0]?.title, 'Montreal');
    await restart();
    const favorites = await ask('GET', '/Items?IncludeItemTypes=Audio&Filters=IsFavorite', { token });
    assert.deepEqual(names(favorites), ['Foil']);
    assert.equal(favorites.body.Items[0].UserData.IsFavorite, true);
    assert.deepEqual(names(await ask('GET', '/Items?IncludeItemTypes=MusicAlbum&isFavorite=true', { token })), []);
    const played = await ask('GET', '/Items?IncludeItemTypes=Audio&SortBy=DatePlayed', { token });
    assert.deepEqual(names(played), ['Montreal']);
    assert.equal(played.body.Items[0].UserData.PlayCount, 1);
    await ask('DELETE', `/UserFavoriteItems/${foil}`, { token });
    assert.deepEqual(names(await ask('GET', '/Items?IncludeItemTypes=Audio&Filters=IsFavorite', { token })), []);
  });
});

test('jellyfin api: an instant mix starts with its own song and is never empty', async () => {
  await withApi(async ({ ask, signIn }) => {
    const { token } = await signIn();
    const mix = await ask('GET', `/Items/${encodeSongId('library://Silverside.flac')}/InstantMix?Limit=10`, { token });
    assert.equal(names(mix)[0], 'Silverside');
    assert.deepEqual(names(mix).slice(1).sort(), ['Foil', 'Montreal']);
  });
});

test('jellyfin api: an id made up to reach somewhere else is refused everywhere', async () => {
  await withApi(async ({ ask, signIn, config }) => {
    const { token, user } = await signIn();
    const address = encodeSongId('http://192.168.1.1/secret');
    for (const url of [`/Items/${address}/File?ApiKey=${token}`, `/Items/${address}/Images/Primary`, `/Items/${address}`, `/Items/${address}/InstantMix`]) {
      assert.equal((await ask('GET', url, { token })).status, 404, url);
    }
    assert.equal((await ask('POST', `/Users/${user}/FavoriteItems/${address}`, { token })).status, 404);
    config.content.jellyfinAccess.providers = ['radio'];
    const hidden = encodeSongId('library://Foil.flac');
    assert.equal((await ask('GET', `/Items/${hidden}`, { token })).status, 404, 'a service that is not offered');
  });
});

test('jellyfin api: the switch gives the address, and refuses when nobody could sign in', async () => {
  const config: any = {
    system: { audioserver: { mode: 'standalone', paired: false, ip: '192.168.1.209' }, users: [] },
    content: {},
  };
  let answer: { status: number; body: any } = { status: 0, body: null };
  let sent: unknown = null;
  const routes = buildJellyfinAccessRoutes({
    log: { info() {} } as never,
    configPort: { getConfig: () => config, updateConfig: async (change: (c: unknown) => void) => change(config) } as never,
    listBrowsableServices: () => [{ provider: 'library' }] as never,
    httpPort: 7090,
    readJsonBody: async () => sent,
    sendJson: (_res, status, body) => (answer = { status, body }),
  });
  const call = async (method: string, url: string, body?: unknown): Promise<typeof answer> => {
    sent = body;
    const route = routes.find((r) => r.method === method && r.pattern.test(url));
    assert.ok(route);
    await route.handler({} as never, {} as never, route.pattern.exec(url) as never, '');
    return answer;
  };
  const post = (body: unknown) => call('POST', '/jellyfin-access/config', body);
  assert.equal((await call('GET', '/jellyfin-access/status')).body.enabled, false);
  assert.equal((await post({ enabled: true })).body.error, 'no-usable-credentials');
  config.system.users.push({ username: 'anna', password: 'x' });
  const on = await post({ enabled: true, providers: ['library'] });
  assert.equal(on.body.enabled, true);
  assert.equal(on.body.url, 'http://192.168.1.209:7090/jellyfin');
  assert.equal((await post({ providers: ['nope'] })).status, 400);
  assert.deepEqual(config.content.jellyfinAccess, { enabled: true, providers: ['library'] });
  await post({ providers: null });
  assert.deepEqual(config.content.jellyfinAccess, { enabled: true });
});
