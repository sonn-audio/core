import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  asId,
  buildDrmCacheKey,
  buildLicenseHeaders,
  buildStreamHeaders,
  extractStreamUrl,
  licenseRefusalReason,
  normalizeLicenseUrl,
  normalizeSalableAdamId,
  pickCatalogMatch,
  refusesTheAccount,
  resolvePaceInput,
  sanitizeProxyHeaders,
  webPlaybackRefusalReason,
} from '../src/adapters/content/providers/applemusic/appleMusicStreamHelpers';
import { explainPlaybackFailure } from '../src/adapters/loxone/ws/dialogs';
import type { StreamingServiceConfig } from '../src/domain/config/types';

// These were private methods inside a 1608-line class whose every entry point talks to amp-api,
// so nothing could reach them. Two of them decide what a listener's Apple Music credentials are
// forwarded to, which is the reason this file exists rather than tidiness.

// ── what leaves the server ─────────────────────────────────────────────────────

const CREDENTIALS = {
  authorization: 'Bearer developer-token',
  Authorization: 'Bearer developer-token',
  'Media-User-Token': 'the-listener',
  'Music-User-Token': 'the-listener',
  origin: 'https://music.apple.com',
  referer: 'https://music.apple.com/',
  'user-agent': 'Sonn',
  Host: 'should-never-be-forwarded',
};

// Apple's blob store serves the audio itself and has no business knowing who is listening.
// A user token sent there is a credential handed to a CDN, and it would keep working.
test('nothing that identifies the listener is sent to the blob store', () => {
  const out = sanitizeProxyHeaders('https://aod.itunes.blobstore.apple.com/x.m4a', CREDENTIALS)!;
  for (const key of [
    'authorization',
    'Authorization',
    'Media-User-Token',
    'Music-User-Token',
    'origin',
    'referer',
  ]) {
    assert.ok(!(key in out), `${key} must not reach the blob store`);
  }
  assert.equal(out['user-agent'], 'Sonn', 'and the rest of the request is left alone');
});

// The same headers on an amp-api host are exactly what authenticates the request, so stripping
// them there would turn a working stream into a 401.
test('the same credentials do reach Apple itself', () => {
  const out = sanitizeProxyHeaders('https://amp-api.music.apple.com/v1/x', CREDENTIALS)!;
  assert.equal(out.authorization, 'Bearer developer-token');
  assert.equal(out['Media-User-Token'], 'the-listener');
});

// Host always goes, on every target: a forwarded Host names our own server and makes the
// upstream answer for a name it does not serve.
test('the Host header never travels, wherever the request is going', () => {
  for (const url of ['https://amp-api.music.apple.com/v1/x', 'https://x.blobstore.apple.com/y']) {
    const out = sanitizeProxyHeaders(url, CREDENTIALS)!;
    assert.ok(!('Host' in out) && !('host' in out), url);
  }
});

test('a target that is not a URL is treated as untrusted, not as Apple', () => {
  // An unparseable target yields an empty host, which matches no allowlisted domain — so the
  // credentials are kept rather than dropped. Pinned because the `catch` makes it look accidental.
  const out = sanitizeProxyHeaders('not a url', CREDENTIALS)!;
  assert.equal(out.authorization, 'Bearer developer-token');
  assert.ok(!('Host' in out));
});

test('headers are only ever removed, never invented', () => {
  assert.equal(sanitizeProxyHeaders('https://x/', undefined), undefined);
  assert.deepEqual(sanitizeProxyHeaders('https://x/', {}), {});
});

// The other direction: what we send upstream is an allowlist, so a header added anywhere
// upstream of here cannot ride along.
test('only the eight allowlisted headers go upstream with a stream request', () => {
  const out = buildStreamHeaders({
    authorization: 'Bearer x',
    'media-user-token': 'listener',
    'user-agent': 'Sonn',
    cookie: 'session=secret',
    'x-forwarded-for': '10.0.0.5',
    'set-cookie': 'a=b',
    accept: '*/*',
    empty: '',
  })!;
  assert.deepEqual(Object.keys(out).sort(), [
    'accept',
    'authorization',
    'media-user-token',
    'user-agent',
  ]);
  assert.ok(!('cookie' in out) && !('x-forwarded-for' in out));
});

test('an allowlisted header with no value is dropped rather than sent empty', () => {
  assert.equal(buildStreamHeaders({ authorization: '' }), undefined, 'and nothing left means nothing sent');
});

// ── the license request ────────────────────────────────────────────────────────

test('the license request finds the user token whichever way it was spelled', () => {
  for (const key of [
    'media-user-token',
    'music-user-token',
    'Media-User-Token',
    'Music-User-Token',
  ]) {
    const out = buildLicenseHeaders({ [key]: 'listener' });
    assert.equal(out['media-user-token'], 'listener', key);
  }
});

test('the license request always names Apple as its origin', () => {
  const out = buildLicenseHeaders({});
  assert.equal(out.origin, 'https://music.apple.com');
  assert.equal(out.referer, 'https://music.apple.com/');
  assert.equal(out['content-type'], 'application/json;charset=utf-8');
  // Nothing is invented for headers that were not supplied.
  assert.ok(!('authorization' in out) && !('media-user-token' in out) && !('user-agent' in out));
});

// Apple hands out license URLs on the iTunes host that only answer on the Music one.
test('a license URL on the old iTunes host is moved to the Music host', () => {
  assert.equal(
    normalizeLicenseUrl('https://play.itunes.apple.com/WebObjects/MZPlay.woa/x'),
    'https://play.music.apple.com/WebObjects/MZPlay.woa/x',
  );
  assert.equal(normalizeLicenseUrl('https://play.music.apple.com/x'), 'https://play.music.apple.com/x');
  assert.equal(normalizeLicenseUrl(undefined), null);
  assert.equal(normalizeLicenseUrl(''), null);
});

// ── ids and shapes ─────────────────────────────────────────────────────────────

// A library track id arrives prefixed (`i.123456`); the salable id Apple wants is the number.
test('a prefixed library id is reduced to the number Apple asks for', () => {
  assert.equal(normalizeSalableAdamId('i.1234567'), '1234567');
  assert.equal(normalizeSalableAdamId('  l.999  '), '999');
  // A plain catalog id, or anything that is not that shape, is passed through untouched.
  assert.equal(normalizeSalableAdamId('1234567'), '1234567');
  assert.equal(normalizeSalableAdamId('ab.123'), 'ab.123');
  assert.equal(normalizeSalableAdamId('i.12a'), 'i.12a');
});

// The DRM cache is keyed by id *and* by which catalogue it came from: a library track and a
// catalog track can share a number and do not share a key.
test('a library track and a catalog track never share a DRM cache entry', () => {
  assert.equal(buildDrmCacheKey('123', true), 'library:123');
  assert.equal(buildDrmCacheKey('123', false), 'catalog:123');
  assert.notEqual(buildDrmCacheKey('123', true), buildDrmCacheKey('123', false));
});

// Apple has moved where it puts the HLS URL more than once, so eleven shapes are tried. The
// order is the contract: the first shape that answers wins.
test('the stream URL is found in whichever shape the response used', () => {
  assert.equal(extractStreamUrl({ hlsUrl: 'a' }), 'a');
  assert.equal(extractStreamUrl({ hlsURL: 'b' }), 'b');
  assert.equal(extractStreamUrl({ assets: [{ URL: 'c' }] }), 'c');
  assert.equal(extractStreamUrl({ assets: [{}, { url: 'd' }] }), 'd', 'the first asset that has one');
  assert.equal(extractStreamUrl({ streams: { hls: { url: 'e' } } }), 'e');
  // Earlier shapes win over later ones.
  assert.equal(extractStreamUrl({ hlsUrl: 'first', url: 'second' }), 'first');
  // An empty string is not an answer.
  assert.equal(extractStreamUrl({ hlsUrl: '', url: 'real' }), 'real');
  assert.equal(extractStreamUrl({}), null);
  assert.equal(extractStreamUrl(null), null);
});

test('an id is a trimmed non-empty string or nothing at all', () => {
  assert.equal(asId(12345), '12345');
  assert.equal(asId('  x  '), 'x');
  assert.equal(asId(''), undefined);
  assert.equal(asId('   '), undefined);
  assert.equal(asId(null), undefined);
  assert.equal(asId(undefined), undefined);
});

// Input pacing defaults off for faster startup, and only an explicit boolean turns it on —
// so a bridge that has never been configured for it is not silently paced.
test('input pacing is off unless a bridge says otherwise in so many words', () => {
  assert.equal(resolvePaceInput({} as StreamingServiceConfig), false);
  assert.equal(resolvePaceInput({ appleMusicPaceInput: true } as StreamingServiceConfig), true);
  assert.equal(resolvePaceInput({ appleMusicPaceInput: false } as StreamingServiceConfig), false);
  assert.equal(
    resolvePaceInput({ appleMusicPaceInput: 'true' } as unknown as StreamingServiceConfig),
    false,
    'a string is not a boolean, and guessing here would pace a stream nobody asked to pace',
  );
});

// ── a library track whose catalog version is gone ──────────────────────────────

const song = (id: string, name: string, artistName: string, albumName: string, durationInMillis = 243427) => ({
  id,
  attributes: { name, artistName, albumName, durationInMillis },
});

// What the catalog holds for a track the library still calls "Angels (feat. Norah Jones)" by
// "Wax Poetic": the album was reissued and the guests moved from the title to the artist.
const ANGELS = [
  song('109351484', 'Angels', 'Norah Jones & Wax Poetic', 'The Heights (Original Soundtrack)', 282400),
  song('6800489915', 'Angels (feat. Norah Jones)', 'Wax Poetic & İlhan Erşahin', 'Nublu Sessions', 240440),
  song('6817901048', 'Angels', 'Wax Poetic, İlhan Erşahin & Norah Jones', 'Wax Poetic'),
  song('285487438', 'Don Juan (Canto I)', 'Tyrone Power', "The World's Greatest Poetry, Vol. 6"),
];
const ANGELS_IN_LIBRARY = {
  name: 'Angels (feat. Norah Jones)',
  artistName: 'Wax Poetic',
  albumName: 'Wax Poetic (feat. İlhan Erşahin)',
  durationMs: 243000,
};

test('a reissue that moved the guests from the title to the artist is still the track', () => {
  assert.equal(pickCatalogMatch(ANGELS_IN_LIBRARY, ANGELS), '6817901048');
});

test('a hit that matches to the letter wins over one that only matches without its guests', () => {
  const songs = [
    song('1', 'Angels', 'Wax Poetic, İlhan Erşahin & Norah Jones', 'Wax Poetic'),
    song('2', 'Angels (feat. Norah Jones)', 'Wax Poetic', 'Wax Poetic (feat. İlhan Erşahin)'),
  ];
  assert.equal(pickCatalogMatch(ANGELS_IN_LIBRARY, songs), '2');
});

test('the same song on another album, by someone else, or in another take is not the track', () => {
  const others = [
    song('1', 'Angels', 'Norah Jones & Wax Poetic', 'The Heights (Original Soundtrack)'),
    song('2', 'Angels', 'Robbie Williams', 'Wax Poetic'),
    song('3', 'Angels (Live)', 'Wax Poetic & Norah Jones', 'Wax Poetic'),
    song('4', 'Angels', 'Wax Poetic & Norah Jones', 'Wax Poetic', 341000),
  ];
  assert.equal(pickCatalogMatch(ANGELS_IN_LIBRARY, others), null);
});

test('without an album to go by, only a hit to the letter counts', () => {
  // The Nublu Sessions take is by the same people and within three seconds of this one.
  const { albumName: _album, ...noAlbum } = ANGELS_IN_LIBRARY;
  assert.equal(pickCatalogMatch(noAlbum, ANGELS), null);
  assert.equal(pickCatalogMatch(noAlbum, [song('9', 'Angels (feat. Norah Jones)', 'Wax Poetic', 'Anything')]), '9');
});

// ── a song Apple will not hand out ──────────────────────────────────────────────

const EXPLICIT_REFUSAL = {
  failureType: '3082',
  customerMessage:
    'To play this item, go to iTunes or your mobile device settings and remove the explicit content restriction for Apple Music.',
};

test('an explicit song on a clean-only account names the setting that allows it', () => {
  const reason = webPlaybackRefusalReason(EXPLICIT_REFUSAL);
  // Apple's own message points at iTunes and a phone, where nothing changes it for this account.
  assert.doesNotMatch(reason, /iTunes/);
  assert.match(reason, /music\.apple\.com/);
  assert.match(reason, /set Music to Explicit/);
  assert.match(explainPlaybackFailure(reason), /^The service refused to play it for this account\./);
});

test('any other refusal keeps Apple\'s failure type and message', () => {
  assert.equal(
    webPlaybackRefusalReason({ failureType: '3076', customerMessage: 'This item is not available.' }),
    'apple music webPlayback missing songList (3076 | This item is not available.)',
  );
  assert.equal(webPlaybackRefusalReason({}), 'apple music webPlayback missing songList');
});

test('only a refusal of the account rules out looking for another release', () => {
  assert.equal(refusesTheAccount(EXPLICIT_REFUSAL), true);
  // A song that is gone from the catalog may well be there under a reissue's id.
  assert.equal(refusesTheAccount({ failureType: '3076' }), false);
  assert.equal(refusesTheAccount(undefined), false);
});

// ── a license Apple will not hand out ───────────────────────────────────────────

test('a license answer with a license and a zero status is no refusal', () => {
  assert.equal(licenseRefusalReason({ license: 'Q0FJU0FB', status: 0 }), null);
  assert.equal(licenseRefusalReason({ license: 'Q0FJU0FB' }), null);
});

test('a refused license says what Apple answered', () => {
  // What the log said for this was "No license in response", and the listener "drm unavailable".
  assert.equal(licenseRefusalReason({ status: -1003 }), 'apple music license refused (status -1003)');
  assert.equal(
    licenseRefusalReason({ status: -1021, errorCode: 1002 }),
    'apple music license refused (status -1021, error 1002)',
  );
  // The status decides, not whether a license field came along with it.
  assert.equal(licenseRefusalReason({ license: 'Q0FJU0FB', status: -1 }), 'apple music license refused (status -1)');
  assert.equal(
    licenseRefusalReason({ failureType: '3001', message: 'Not allowed' }),
    'apple music license refused (failure 3001, Not allowed)',
  );
  assert.equal(licenseRefusalReason({}), 'apple music license refused');
  assert.match(explainPlaybackFailure(licenseRefusalReason({ status: -1003 }) ?? ''), /^The service refused/);
});
