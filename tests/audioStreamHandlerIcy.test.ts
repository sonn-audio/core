import assert from 'node:assert/strict';
import http, { validateHeaderValue } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AudioStreamHandler } from '../src/adapters/http/streams/audioStreamHandler';

function createHandler(): AudioStreamHandler {
  return new AudioStreamHandler({} as any, {} as any, {} as any, {} as any);
}

test('audio stream handler enables ICY when Icy-MetaData header is set', () => {
  const handler = createHandler();
  const req = {
    url: '/streams/1/current.mp3',
    headers: { 'icy-metadata': '1' },
  } as any;
  assert.equal((handler as any).shouldUseIcy(req, true), true);
});

test('audio stream handler enables ICY when forced via query parameter', () => {
  const handler = createHandler();
  const req = {
    url: '/streams/1/current.mp3?icy=1',
    headers: {},
  } as any;
  assert.equal((handler as any).shouldUseIcy(req, true), true);
});

test('audio stream handler does not enable ICY when output prefs disable it', () => {
  const handler = createHandler();
  const req = {
    url: '/streams/1/current.mp3?icy=1',
    headers: { 'icy-metadata': '1' },
  } as any;
  assert.equal((handler as any).shouldUseIcy(req, false), false);
});


// Issue #348: the block we broadcast used to have every apostrophe stripped out of it, so
// a renderer reading our stream showed "Dont Go". A reader ends the value at `';`, which a
// lone apostrophe never forms.
function icyTitleOf(metadata: { title?: string; artist?: string }): string {
  const handler = createHandler();
  const block = (handler as any).buildIcyBlock({ metadata } as any) as Buffer;
  const text = block.subarray(1).toString('utf8').replace(/\0+$/, '');
  const match = /StreamTitle='([\s\S]*)';$/.exec(text);
  assert.ok(match, `unparseable icy block: ${JSON.stringify(text)}`);
  return match[1] ?? '';
}

test('audio stream handler keeps apostrophes in the broadcast ICY title', () => {
  assert.equal(icyTitleOf({ artist: 'Yazoo', title: "Don't Go" }), "Yazoo - Don't Go");
});

test('audio stream handler drops only a terminator sequence from the ICY title', () => {
  assert.equal(icyTitleOf({ artist: 'A', title: "Rock'; Roll" }), "A - Rock' Roll");
});

// Seen on a NAD M10 V3: a BluOS player shows `StreamUrl` as the artwork and follows it from block to
// block. Only an output asking for it (`icyArtwork`) gets it; the block is otherwise unchanged.
function icyTextOf(session: Record<string, unknown>, artworkBase: string | null): string {
  const handler = createHandler();
  const block = (handler as any).buildIcyBlock({ source: 'test', ...session } as any, artworkBase) as Buffer;
  assert.equal((block.length - 1) % 16, 0);
  assert.equal(block[0], (block.length - 1) / 16);
  return block.subarray(1).toString('utf8').replace(/\0+$/, '');
}

test('audio stream handler names the cover in the ICY block only when asked', () => {
  const metadata = { title: 'Ella', artist: 'France Gall', album: '', coverurl: 'https://i.example/cover.jpg' };
  assert.equal(icyTextOf({ metadata }, null), "StreamTitle='France Gall - Ella';");
  assert.equal(
    icyTextOf({ metadata }, 'http://192.0.2.20:7090'),
    "StreamTitle='France Gall - Ella';StreamUrl='https://i.example/cover.jpg';",
  );
  // No cover: the title alone.
  assert.equal(icyTextOf({ metadata: { ...metadata, coverurl: '' } }, 'http://192.0.2.20:7090'), "StreamTitle='France Gall - Ella';");
});

test('audio stream handler makes a cover served by sonn absolute for the ICY reader', () => {
  const session = {
    metadata: { title: 'Track', artist: 'Artist', album: '' },
    cover: { data: Buffer.from('x'), mime: 'image/jpeg' },
    stream: { id: '5-s1', url: '/streams/5/5-s1.flac', coverUrl: '/streams/5/5-s1/cover', createdAt: 0 },
  };
  assert.equal(
    icyTextOf(session, 'http://192.0.2.20:7090'),
    "StreamTitle='Artist - Track';StreamUrl='http://192.0.2.20:7090/streams/5/5-s1/cover#.jpg';",
  );
});

// The player ignores a `StreamUrl` that does not end like an image file, and fetches the URL
// without its fragment.
test('audio stream handler makes the ICY cover end like an image file', () => {
  const urlOf = (coverurl: string) => {
    const text = icyTextOf({ metadata: { title: 'T', artist: 'A', album: '', coverurl } }, 'http://h');
    return /StreamUrl='([^']*)';$/.exec(text)?.[1];
  };
  assert.equal(urlOf('https://i.scdn.co/image/ab67616d0000b273'), 'https://i.scdn.co/image/ab67616d0000b273#.jpg');
  assert.equal(urlOf('http://cdn.example/s1/logog.png'), 'http://cdn.example/s1/logog.png');
  assert.equal(urlOf('http://cdn.example/a/cover.JPG'), 'http://cdn.example/a/cover.JPG');
  assert.equal(urlOf('http://h/covers/a.jpg?t=17'), 'http://h/covers/a.jpg?t=17#.jpg');
  assert.equal(urlOf('http://h/covers/a#frag'), 'http://h/covers/a#.jpg');
});

test('audio stream handler keeps the ICY cover from ending the value early, and leaves out one that does not fit', () => {
  const quoted = { title: 'T', artist: 'A', album: '', coverurl: "https://i.example/it's.jpg" };
  assert.equal(icyTextOf({ metadata: quoted }, 'http://h'), "StreamTitle='A - T';StreamUrl='https://i.example/it%27s.jpg';");
  const long = { title: 'T', artist: 'A', album: '', coverurl: `https://i.example/${'x'.repeat(4100)}.jpg` };
  assert.equal(icyTextOf({ metadata: long }, 'http://h'), "StreamTitle='A - T';");
});

test('audio stream handler adds ICY covers only for an output that asks', () => {
  const handler = createHandler();
  const req = { headers: { host: '192.0.2.20:7090' } };
  assert.equal((handler as any).icyArtworkBase(req, { icyArtwork: true }), 'http://192.0.2.20:7090');
  assert.equal((handler as any).icyArtworkBase(req, { icyEnabled: true }), null);
  assert.equal((handler as any).icyArtworkBase(req, undefined), null);
});

test('audio stream handler takes the base for ICY covers from a plain Host header only', () => {
  const handler = createHandler();
  const base = (host: unknown) => (handler as any).requestBaseUrl({ headers: { host } });
  assert.equal(base('192.0.2.20:7090'), 'http://192.0.2.20:7090');
  assert.equal(base('sonn.local'), 'http://sonn.local');
  assert.equal(base('[2001:db8::1]:7090'), 'http://[2001:db8::1]:7090');
  assert.equal(base(undefined), null);
  assert.equal(base('evil.example/path'), null);
  assert.equal(base("a'b"), null);
});

// Seen on a NAD M10 V3: a BluOS player shows `icy-name` as the first line, above the ICY title, and reads
// it as UTF-8. An output asking for it (`icyStationName`) gets the zone's station line there.
function icyNameOf(station: unknown, prefs: Record<string, unknown> | undefined = { icyStationName: true }): string | null {
  const handler = createHandler();
  return (handler as any).icyStationName({ metadata: { title: 'T', artist: 'A', album: '', station } }, prefs);
}

test('audio stream handler names the stream after the station only for an output that asks', () => {
  assert.equal(icyNameOf('Douce France'), 'Douce France');
  assert.equal(icyNameOf('Douce France', { icyEnabled: true, icyArtwork: true }), null);
  const session = { metadata: { title: 'T', artist: '', album: '', station: 'Douce France' } };
  assert.equal((createHandler() as any).icyStationName(session, undefined), null);
});

test('audio stream handler sends the station name as UTF-8 bytes a header can carry', () => {
  const value = icyNameOf('La Première – Info');
  assert.ok(value);
  assert.doesNotThrow(() => validateHeaderValue('icy-name', value));
  assert.equal(Buffer.from(value, 'latin1').toString('utf8'), 'La Première – Info');
});

test('audio stream handler takes no stream name from a source id, a URL or an empty station', () => {
  assert.equal(icyNameOf('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), null);
  assert.equal(icyNameOf('spotify@bridge-abc:playlist:x'), null);
  assert.equal(icyNameOf('http://stream.example/live.mp3'), null);
  assert.equal(icyNameOf(''), null);
  assert.equal(icyNameOf('   '), null);
  assert.equal(icyNameOf(undefined), null);
  assert.equal(icyNameOf(42), null);
});

test('audio stream handler keeps a stream name on one line and of a bounded length', () => {
  assert.equal(icyNameOf('Classic\r\n21\u0000'), 'Classic 21');
  assert.equal(icyNameOf('  Musiq\t3  '), 'Musiq 3');
  const long = icyNameOf('é'.repeat(500));
  assert.equal(Buffer.from(long ?? '', 'latin1').toString('utf8'), 'é'.repeat(120));
});

test("audio stream handler names a Radio Paradise stream after its channel, which has no station line", () => {
  const handler = createHandler();
  const nameOf = (station: string, audiopath: string) =>
    (handler as any).icyStationName({ metadata: { title: 'T', artist: 'A', album: '', station, audiopath } }, { icyStationName: true });
  const global = `tunein:station:b64_${Buffer.from('radioparadise:3').toString('base64')}`;
  assert.equal(nameOf('', global), 'Radio Paradise - Global');
  assert.equal(nameOf('', 'radioparadise:0'), 'Radio Paradise - Main Mix');
  // A station line, when there is one, comes first; any other stream without one has no name.
  assert.equal(nameOf('Douce France', global), 'Douce France');
  assert.equal(nameOf('', `tunein:station:b64_${Buffer.from('http://stream.example/live.mp3').toString('base64')}`), null);
  assert.equal(nameOf('spotify:playlist:x', 'spotify:track:y'), null);
});


// --- The same, end to end: a stream request with `Icy-MetaData: 1` --------------------------------

/**
 * One stream request on a local server, as a player makes it: the response headers and the text of
 * the first metadata block, after `metaint` bytes of audio.
 */
async function icyStreamRequest(httpPrefs: Record<string, unknown>): Promise<{ headers: http.IncomingHttpHeaders; block: string }> {
  const audio = new PassThrough();
  const session = {
    stream: { id: 's1', coverUrl: '' },
    source: 'tunein:station:s1',
    state: 'playing',
    metadata: { title: 'Song', artist: 'Artist', station: 'FIP', coverurl: 'https://cdn.example/covers/42' },
    playbackSource: { kind: 'url', url: 'http://radio.example/fip' },
  };
  const handler = new AudioStreamHandler(
    { createStream: () => audio, start: () => undefined } as any,
    { recordStreamRequest: () => undefined } as any,
    {
      getSession: () => session,
      isStreamIdActive: () => true,
      registerSubscriberHandle: () => () => undefined,
      keyOfRoom: (zoneId: number) => zoneId,
      roomOfKey: (key: number) => key,
    } as any,
    {
      getEffectiveOutputSettings: () => ({ ...ICY_OUTPUT }),
      getHttpPreferences: () => ({ icyEnabled: true, icyInterval: 1024, ...httpPrefs }),
    } as any,
  );
  const server = http.createServer((req, res) => void handler.handle(req, res, new URL(req.url ?? '/', 'http://x').pathname));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/streams/4/current.mp3', headers: { 'Icy-MetaData': '1' } }, (res) => {
        let received = Buffer.alloc(0);
        res.on('data', (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          const metaint = Number(res.headers['icy-metaint']);
          if (received.length > metaint) {
            const length = (received[metaint] ?? 0) * 16;
            if (received.length >= metaint + 1 + length) {
              const block = received.subarray(metaint + 1, metaint + 1 + length).toString('utf8').replace(/\0+$/, '');
              req.destroy();
              resolve({ headers: res.headers, block });
            }
          }
        });
        res.on('error', () => undefined);
      });
      req.on('error', (err) => (err.message.includes('aborted') || (err as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(err)));
      setTimeout(() => audio.write(Buffer.alloc(4096, 1)), 20);
    });
  } finally {
    audio.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ICY_OUTPUT = {
  sampleRate: 44100,
  channels: 2,
  pcmBitDepth: 16,
  mp3Bitrate: '256k',
  prebufferBytes: 0,
  httpProfile: 'chunked',
  httpFallbackSeconds: 12 * 3600,
  fixedGainDb: 0,
  httpIcyEnabled: true,
  httpIcyInterval: 1024,
  httpIcyName: 'sonn',
};

test('audio stream request: an output that does not ask gets the ICY name and block as before', async () => {
  const { headers, block } = await icyStreamRequest({ icyName: 'Living room' });
  assert.equal(headers['icy-name'], 'Living room');
  assert.equal(block, "StreamTitle='Artist - Song';");
});

test('audio stream request: an output that asks gets the station as icy-name and the cover in the block', async () => {
  const { headers, block } = await icyStreamRequest({ icyName: 'Living room', icyStationName: true, icyArtwork: true });
  assert.equal(headers['icy-name'], 'FIP');
  assert.equal(block, "StreamTitle='Artist - Song';StreamUrl='https://cdn.example/covers/42#.jpg';");
});
