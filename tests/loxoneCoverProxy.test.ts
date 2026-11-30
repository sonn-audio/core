import assert from 'node:assert/strict';
import { test } from './testHarness';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LoxoneCoverProxy, serveLoxoneCover } from '../src/adapters/loxone/coverProxy';

// Covers a Loxone client could not load from where it is: a Sonos speaker's art in the app, any
// http image in the Web UI served over HTTPS (#449). They now go out by way of this server, in the
// form the app retries through the Miniserver: an `imgcache` path with `viaproxy`.

const UUID = '21a199db-01b3-ba0c-ffff4decce15e82a';
const proxy = (uuid: string | null = UUID) =>
  new LoxoneCoverProxy({ host: () => '192.168.1.10', uuid: () => uuid });

const SPEAKER_ART = 'http://192.168.20.34:1400/getaa?s=1&u=x-sonos-spotify%3Aspotify%3Atrack%3A1';

test('an http cover goes out by way of this server, retryable through the Miniserver (#449)', () => {
  const p = proxy();
  const url = new URL(p.clientUrl(SPEAKER_ART));
  assert.equal(url.origin, 'http://192.168.1.10');
  assert.ok(url.pathname.startsWith('/imgcache/'), 'the path the app retries through the proxy');
  assert.equal(url.searchParams.get('viaproxy'), UUID);
  assert.equal(p.resolve(url.pathname + url.search), SPEAKER_ART, 'and it leads back to the original');
});

// What the Loxone client does with a cover whose path holds `imgcache` (CoverRepository.fetch): the
// host, port and scheme of its own connection, the port only when that connection has one.
function askedVia(cover: string, connection: string): string {
  const url = new URL(cover);
  const target = new URL(connection);
  url.hostname = target.hostname || url.hostname;
  url.port = target.port || url.port;
  url.protocol = target.protocol || url.protocol;
  const search = new URLSearchParams(url.search);
  const via = search.get('viaproxy');
  search.delete('viaproxy');
  url.search = search.toString();
  url.pathname = `/proxy/${via}${url.pathname}`;
  return url.origin;
}

test('every client asks for a cover on the port of its own connection (#449)', () => {
  const cover = proxy().clientUrl(SPEAKER_ART);
  assert.equal(askedVia(cover, 'https://miniserver.home'), 'https://miniserver.home', 'the Web UI over HTTPS, on 443');
  assert.equal(askedVia(cover, 'http://192.168.1.2'), 'http://192.168.1.2', 'the Web UI over plain http');
  assert.equal(askedVia(cover, 'http://192.168.1.10:7091'), 'http://192.168.1.10:7091', 'the app connected to sonn');
  assert.equal(askedVia(cover, 'https://dns.loxonecloud.com:4431'), 'https://dns.loxonecloud.com:4431', 'away from home');
});

test('https, inline and empty covers go out as they are, and nothing is wrapped twice', () => {
  const p = proxy();
  for (const cover of ['https://i.scdn.co/image/ab67', 'data:image/png;base64,AAAA', '']) {
    assert.equal(p.clientUrl(cover), cover);
  }
  const once = p.clientUrl(SPEAKER_ART);
  assert.equal(p.clientUrl(once), once);
  assert.equal(proxy(null).clientUrl(SPEAKER_ART), SPEAKER_ART, 'without a uuid there is no retry to offer');
});

test('the cover route only serves what this server handed out', () => {
  const p = proxy();
  const path = new URL(p.clientUrl(SPEAKER_ART)).pathname;
  const [, , signature, encoded] = path.split('/');
  const forged = Buffer.from('http://10.0.0.1/admin', 'utf8').toString('base64url');
  assert.equal(p.resolve(`/imgcache/${signature}/${forged}`), null, 'a signature is for one cover');
  assert.equal(proxy().resolve(path), null, 'another key, another server');
  assert.equal(p.resolve(`/imgcache/${encoded}`), null);
  assert.equal(p.resolve('/audio/1/status'), null);
});

test('every cover field in a payload is rewritten, wherever it sits', () => {
  const p = proxy();
  const out = p.rewrite({
    getroomfavs_result: [{ items: [{ coverurl: SPEAKER_ART, name: SPEAKER_ART }] }],
    audio_event: [{ coverurl: 'https://cdn/x.jpg', thumbnail: SPEAKER_ART }],
  });
  assert.ok(out.getroomfavs_result[0]!.items[0]!.coverurl.includes('/imgcache/'));
  assert.equal(out.getroomfavs_result[0]!.items[0]!.name, SPEAKER_ART, 'only cover fields');
  assert.equal(out.audio_event[0]!.coverurl, 'https://cdn/x.jpg');
  assert.ok(out.audio_event[0]!.thumbnail.includes('/imgcache/'));
});

test('a cover asked for with the proxy prefix, as the app at home does, is served (#449)', () => {
  // The app asks on its connection to the server for `/proxy/<viaproxy>/imgcache/...`, and at home
  // that connection is this server itself, so the request arrives with the prefix.
  const p = proxy();
  const path = new URL(p.clientUrl(SPEAKER_ART)).pathname;
  assert.equal(LoxoneCoverProxy.isCoverRequest(`/proxy/${UUID}${path}`), true);
  assert.equal(p.resolve(`/proxy/${UUID}${path}`), SPEAKER_ART);
  const [, , signature] = path.split('/');
  const forged = Buffer.from('http://10.0.0.1/admin', 'utf8').toString('base64url');
  assert.equal(p.resolve(`/proxy/${UUID}/imgcache/${signature}/${forged}`), null, 'still signed');
  assert.equal(p.resolve(`/proxy/${UUID}/extra${path}`), null, 'only the one prefix');
  assert.equal(p.resolve(`/proxy/${path}`), null, 'not without a uuid');
  assert.equal(LoxoneCoverProxy.isCoverRequest(`/proxy/${UUID}/audio/1/status`), false);
});

test('a cover is served with the header the app needs to read it (#449)', async () => {
  // The app reads covers with `fetch`, from an origin of its own at home: without
  // Access-Control-Allow-Origin it refused every answer and showed nothing.
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const origin = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png);
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  const source = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/logo.png`;
  const p = proxy();
  const path = new URL(p.clientUrl(source)).pathname;
  const log = { warn: () => undefined, debug: () => undefined } as any;
  const server = http.createServer((req, res) => void serveLoxoneCover(res, req.url ?? '', p, log));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/proxy/${UUID}${path}`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('access-control-allow-origin'), '*');
    assert.equal(answer.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), png);
  } finally {
    server.close();
    origin.close();
  }
});
