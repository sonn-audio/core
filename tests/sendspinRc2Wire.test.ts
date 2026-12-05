import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  Identity,
  NoiseSession,
  NoiseTransport,
  PlaybackStateType,
  Roles,
  SENTINEL_PSK,
  SENTINEL_RESOLVED,
  SendspinSession,
  b64urlDecode,
  b64urlEncode,
  isSendspinGroupId,
  sendspinGroupId,
  type SendspinSessionHooks,
} from '@sonn-audio/node-sendspin';

/*
 * Sendspin 1.0.0-rc2 on the wire: an encrypted (so rc1-or-later) session driven
 * frame by frame, with the client side played by hand. Everything the session
 * writes after the handshake is decrypted and kept, JSON as messages and binary
 * as buffers, so a test reads exactly what a current client would.
 */

type Message = { type: string; payload: Record<string, any> };

interface Rc2Peer {
  session: SendspinSession;
  /** JSON messages the server sent after the handshake, in order. */
  messages: Message[];
  /** Binary messages the server sent after the handshake, type byte first. */
  binary: Buffer[];
  closes: Array<{ code: number; reason: string }>;
  ofType(type: string): Message[];
  /** Send a JSON message from the client. */
  send(type: string, payload: Record<string, unknown>): void;
  /** Send a binary message from the client. */
  sendBinary(data: Buffer): void;
}

const rc2Player = {
  supported_formats: [
    { codec: 'flac', channels: 2, sample_rate: 48000, bit_depth: 16 },
    { codec: 'pcm', channels: 2, sample_rate: 48000, bit_depth: 16 },
  ],
  buffer_capacity: 1_000_000,
};

/** The player object a current client sends in `client/state`. */
const rc2PlayerState = {
  volume: 40,
  muted: false,
  output_delay_ms: 0,
  required_lead_time_ms: 250,
  min_buffer_ms: 250,
  supported_commands: ['volume', 'mute', 'set_output_delay'],
};

async function rc2Peer(
  hello: Record<string, unknown>,
  options: { hooks?: SendspinSessionHooks; meta?: Record<string, unknown>; sourceCodecs?: string[] } = {},
): Promise<Rc2Peer> {
  const raw: Array<string | Buffer> = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string | Buffer) => raw.push(data),
    close: (code = 1000, reason = '') => {
      closes.push({ code, reason });
      socket.readyState = 3;
    },
    ping: () => {},
    terminate: () => {},
    on: () => {},
  };
  const server = Identity.generate();
  const session = new SendspinSession(
    socket as any,
    null,
    undefined,
    (options.meta ?? {}) as any,
    options.hooks ?? {},
    { identity: server, pskProvider: () => SENTINEL_RESOLVED },
    { serverId: 'unused', name: 'Rc2 Server', sourceCodecs: (options.sourceCodecs ?? []) as any },
  );
  const client = Identity.generate();
  const clientInit = JSON.stringify({
    type: 'client/init',
    payload: { client_id: client.peerId, version: 1, suite: '25519_ChaChaPoly_SHA256' },
  });
  session.handleText(clientInit);
  await Promise.resolve();
  await Promise.resolve();
  const serverInit = String(raw[0]);
  const message1 = JSON.parse(String(raw[1]));
  const responder = NoiseSession.asResponder({
    suite: '25519_ChaChaPoly_SHA256',
    localStaticPriv: client.privateBytes,
    remoteStaticPub: server.publicBytes,
    prologue: Buffer.concat([Buffer.from(clientInit, 'utf8'), Buffer.from(serverInit, 'utf8')]),
  });
  responder.readMessage(b64urlDecode(message1.payload.data));
  responder.mixPsk(SENTINEL_PSK);
  const message2 = responder.writeMessage(Buffer.from('{}'));
  session.handleText(JSON.stringify({ type: 'noise/handshake', payload: { data: b64urlEncode(message2) } }));
  const transport = new NoiseTransport(responder);

  const messages: Message[] = [];
  const binary: Buffer[] = [];
  let read = 2;
  const drain = () => {
    for (; read < raw.length; read += 1) {
      const decoded = transport.decode(raw[read] as Buffer);
      if (!decoded) continue;
      if (decoded.kind === 'text') messages.push(JSON.parse(decoded.data));
      else binary.push(Buffer.from(decoded.data));
    }
  };
  const peer: Rc2Peer = {
    session,
    get messages() {
      drain();
      return messages;
    },
    get binary() {
      drain();
      return binary;
    },
    closes,
    ofType: (type) => peer.messages.filter((m) => m.type === type),
    send: (type, payload) => {
      for (const frame of transport.encodeText(JSON.stringify({ type, payload }))) session.handleBinary(frame);
    },
    sendBinary: (data) => {
      for (const frame of transport.encodeBinary(data)) session.handleBinary(frame);
    },
  };
  peer.send('client/hello', {
    name: 'Rc2 Client',
    supported_roles: [Roles.PLAYER],
    'player@v1_support': rc2Player,
    unpaired_access: { enabled: true },
    ...hello,
  });
  return peer;
}

test('sendspin rc2: group/update carries a 43-character base64url group_id', async () => {
  const peer = await rc2Peer({});
  const first = peer.ofType('group/update')[0];
  assert.ok(first, 'the session should place a new client in a group');
  assert.match(first.payload.group_id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.payload.group_name, 'Rc2 Client', 'a solo group goes by the client name');

  peer.session.sendGroupUpdate(PlaybackStateType.PLAYING, '7', 'Kitchen');
  peer.session.sendGroupUpdate(PlaybackStateType.STOPPED, '7', 'Kitchen');
  peer.session.sendGroupUpdate(PlaybackStateType.PLAYING, 'group-3', 'Living');
  const [, playing, stopped, other] = peer.ofType('group/update') as [Message, Message, Message, Message];
  assert.ok(isSendspinGroupId(playing.payload.group_id), 'a host key must not reach the wire as is');
  assert.equal(stopped.payload.group_id, playing.payload.group_id, 'the id must not change while the group exists');
  assert.notEqual(other.payload.group_id, playing.payload.group_id);
  assert.equal(playing.payload.group_id, sendspinGroupId('7'));
});

test('sendspin rc2: a host that already has a spec group id keeps it', () => {
  const id = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
  assert.equal(sendspinGroupId(id), id);
});

test('sendspin rc2: metadata stays within the byte caps', async () => {
  const peer = await rc2Peer({ supported_roles: [Roles.PLAYER, Roles.METADATA] });
  peer.send('client/state', { available: true, player: rc2PlayerState });
  const longTitle = 'é'.repeat(200); // 400 bytes of UTF-8
  peer.session.sendMetadata({
    title: longTitle,
    artist: 'Artist',
    artwork_url: `https://example.com/${'a'.repeat(2100)}`,
    track: 0,
  });
  const metadata = peer.ofType('server/state').at(-1)!.payload.metadata;
  assert.equal(Buffer.byteLength(metadata.title, 'utf8'), 254, 'cut to 255 bytes at a character boundary');
  assert.equal(metadata.title, 'é'.repeat(127));
  assert.equal(metadata.artist, 'Artist');
  assert.equal('artwork_url' in metadata, false, 'a URL over 2048 bytes is cleared, not cut');
  assert.equal('track' in metadata, false, 'track 0 is not a track number');
});

test('sendspin rc2: a value outside its range closes the connection', async () => {
  const volume = await rc2Peer({});
  volume.send('client/state', { available: true, player: { ...rc2PlayerState, volume: 101 } });
  assert.equal(volume.closes[0]?.code, 1002, 'volume 101 is out of range');

  const delay = await rc2Peer({});
  delay.send('client/state', { available: true, player: { ...rc2PlayerState, output_delay_ms: 6000 } });
  assert.equal(delay.closes[0]?.code, 1002, 'an output delay over 5000 ms is out of range, no longer clamped');

  const name = await rc2Peer({ name: 'x'.repeat(65) });
  assert.equal(name.closes[0]?.code, 1002, 'a client name over 64 bytes is out of range');

  const role = await rc2Peer({ supported_roles: [Roles.PLAYER, `_${'x'.repeat(70)}@v1`] });
  assert.equal(role.closes[0]?.code, 1002, 'a role identifier over 64 bytes is out of range');

  const fine = await rc2Peer({});
  fine.send('client/state', { available: true, player: rc2PlayerState });
  assert.deepEqual(fine.closes, [], 'a state within range keeps the connection');
});

test('sendspin rc2: a role that is not active is not validated', async () => {
  const peer = await rc2Peer({});
  peer.send('client/state', {
    available: true,
    player: rc2PlayerState,
    source: { signal: 'present', name: 'y'.repeat(100) },
  });
  assert.deepEqual(peer.closes, []);
});

test('sendspin rc2: a spectrum with f_min at or above f_max closes the connection', async () => {
  const peer = await rc2Peer({
    supported_roles: [Roles.VISUALIZER],
    'visualizer@v1_support': { buffer_capacity: 100_000 },
  });
  peer.send('client/state', {
    available: true,
    visualizer: {
      types: ['spectrum'],
      rate_max: 30,
      spectrum: { n_disp_bins: 16, scale: 'log', f_min: 20000, f_max: 20 },
    },
  });
  assert.equal(peer.closes[0]?.code, 1002);
});

test('sendspin rc2: a multichannel group with a malformed id closes the connection', async () => {
  const peer = await rc2Peer({});
  peer.send('client/state', {
    available: true,
    player: { ...rc2PlayerState, multichannel_group: { id: 'pair-1', speakers: [{ channel: 'front_left' }] } },
  });
  assert.equal(peer.closes[0]?.code, 1002);
});

test('sendspin rc2: a source may open an input stream only on a server start', async () => {
  const sourceHello = { supported_roles: [Roles.SOURCE] };
  const format = { codec: 'pcm', sample_rate: 48000, channels: 2, bit_depth: 16 };

  const unasked = await rc2Peer(sourceHello);
  unasked.send('client/state', { available: true, source: { signal: 'present' } });
  unasked.send('client-stream/start', { source: format });
  assert.equal(unasked.closes[0]?.code, 1002, 'no start was sent');

  const formats: unknown[] = [];
  const asked = await rc2Peer(sourceHello, { hooks: { onSourceStreamStart: (_s, f) => formats.push(f) } });
  asked.send('client/state', { available: true, source: { signal: 'present' } });
  asked.session.sendServerCommand({ source: { command: 'start' } } as never);
  asked.send('client-stream/start', { source: format });
  asked.send('client-stream/start', { source: { ...format, sample_rate: 44100 } });
  assert.equal(asked.closes.length, 0, 'a start, then a format change on the open stream');
  assert.equal(formats.length, 2);

  asked.send('client-stream/end', {});
  asked.send('client-stream/start', { source: format });
  assert.equal(asked.closes[0]?.code, 1002, 'a stream ended needs a new start');

  const wide = await rc2Peer(sourceHello);
  wide.send('client/state', { available: true, source: { signal: 'present' } });
  wide.session.sendServerCommand({ source: { command: 'start' } } as never);
  wide.send('client-stream/start', { source: { ...format, channels: 9 } });
  assert.equal(wide.closes[0]?.code, 1002, 'nine channels is out of range');
});

test('sendspin rc2: codecs the server does not know are ignored', async () => {
  const onlyUnknown = await rc2Peer({
    'player@v1_support': {
      supported_formats: [{ codec: 'aac', channels: 2, sample_rate: 48000, bit_depth: 16 }],
      buffer_capacity: 100_000,
    },
  });
  assert.deepEqual(onlyUnknown.session.getRoles(), [], 'nothing to produce, so no player role');

  const mixed = await rc2Peer({
    'player@v1_support': {
      supported_formats: [
        { codec: 'aac', channels: 12, sample_rate: 48000, bit_depth: 16 },
        { codec: 'pcm', channels: 2, sample_rate: 48000, bit_depth: 16 },
      ],
      buffer_capacity: 100_000,
    },
  });
  assert.deepEqual(mixed.closes, [], 'an unknown entry is ignored, limits and all');
  assert.deepEqual(mixed.session.getPlayerSupportedFormats().map((f) => f.codec), ['pcm']);
  mixed.send('client/state', {
    available: true,
    player: { ...rc2PlayerState, format: { codec: 'aac', channels: 2, sample_rate: 48000, bit_depth: 16 } },
  });
  assert.equal(mixed.session.getPlayerPreferredFormat(), null, 'an unknown preferred codec counts as absent');
});

test('sendspin rc2: a source format the host cannot take is stopped with unsupported_format', async () => {
  const opened: unknown[] = [];
  const audio: unknown[] = [];
  const peer = await rc2Peer(
    { supported_roles: [Roles.SOURCE] },
    {
      hooks: {
        acceptSourceFormat: (_s, format) => format.sampleRate !== 96000,
        onSourceStreamStart: (_s, format) => opened.push(format),
        onSourceAudio: (_s, chunk) => audio.push(chunk),
      },
    },
  );
  const sourceCommands = () => peer.ofType('server/command').map((m) => m.payload.source);
  peer.send('client/state', { available: true, source: { signal: 'present' } });
  peer.session.sendServerCommand({ source: { command: 'start' } } as never);
  peer.send('client-stream/start', { source: { codec: 'pcm', sample_rate: 96000, channels: 2, bit_depth: 24 } });
  assert.deepEqual(sourceCommands().at(-1), { command: 'stop', unsupported_format: true });
  assert.equal(opened.length, 0, 'the host never hears of a format it turned down');

  // Audio of the refused stream is dropped.
  const chunk = Buffer.alloc(9 + 8);
  chunk[0] = 12;
  peer.sendBinary(chunk);
  assert.equal(audio.length, 0);

  peer.send('client-stream/end', {});
  assert.deepEqual(sourceCommands().at(-1), { command: 'start' }, 'the input is asked for again');
  peer.send('client-stream/start', { source: { codec: 'pcm', sample_rate: 48000, channels: 2, bit_depth: 16 } });
  assert.equal(opened.length, 1);
  assert.deepEqual(peer.closes, []);
});

test('sendspin rc2: no new start after a second unsupported_format stop', async () => {
  const peer = await rc2Peer(
    { supported_roles: [Roles.SOURCE] },
    { hooks: { acceptSourceFormat: () => false } },
  );
  const starts = () => peer.ofType('server/command').filter((m) => m.payload.source?.command === 'start').length;
  peer.send('client/state', { available: true, source: { signal: 'present' } });
  peer.session.sendServerCommand({ source: { command: 'start' } } as never);
  const odd = { codec: 'pcm', sample_rate: 96000, channels: 2, bit_depth: 24 };
  peer.send('client-stream/start', { source: odd });
  peer.send('client-stream/end', {});
  assert.equal(starts(), 2);
  peer.send('client-stream/start', { source: odd });
  peer.send('client-stream/end', {});
  assert.equal(starts(), 2, 'the second refusal ends the attempt');
});

test('sendspin rc2: an artwork channel larger than the server renders is scaled down to fit', async () => {
  const peer = await rc2Peer({ supported_roles: [Roles.ARTWORK] });
  peer.send('client/state', {
    available: true,
    artwork: { channels: [{ source: 'album', format: 'jpeg', width: 8192, height: 4096 }] },
  });
  peer.session.sendArtworkStreamStart([]);
  const start = peer.ofType('stream/start').at(-1)!;
  assert.deepEqual(start.payload.artwork.channels, [{ source: 'album', format: 'jpeg', width: 4096, height: 2048 }]);
  assert.deepEqual(
    peer.session.getArtworkChannels().map((c) => [c.width, c.height]),
    [[4096, 2048]],
    'the host renders the size announced',
  );
});

test('sendspin rc2: no visualization while the group is stopped', async () => {
  const peer = await rc2Peer({
    supported_roles: [Roles.VISUALIZER],
    'visualizer@v1_support': { buffer_capacity: 100_000 },
  });
  peer.send('client/state', { available: true, visualizer: { types: ['loudness'], rate_max: 30 } });
  peer.session.sendVisualizerStreamStartV1({ types: ['loudness'], rate_max: 30 });
  const frames = () => peer.binary.filter((b) => b[0] === 16).length;
  peer.session.sendVisualizerLoudness(1000);
  assert.equal(frames(), 0, 'a new client sits in a stopped group');
  peer.session.sendGroupUpdate(PlaybackStateType.PLAYING, '7', 'Kitchen');
  peer.session.sendVisualizerLoudness(1000);
  assert.equal(frames(), 1);
  peer.session.sendGroupUpdate(PlaybackStateType.PAUSED, '7', 'Kitchen');
  peer.session.sendVisualizerLoudness(1000);
  assert.equal(frames(), 1, 'a paused group is stopped on the wire');
});

test('sendspin rc2: a spectrum over the bin bound is left out of stream/start', async () => {
  const peer = await rc2Peer({
    supported_roles: [Roles.VISUALIZER],
    'visualizer@v1_support': { buffer_capacity: 100_000 },
  });
  peer.send('client/state', {
    available: true,
    visualizer: {
      types: ['loudness', 'spectrum'],
      rate_max: 30,
      spectrum: { n_disp_bins: 5000, scale: 'log', f_min: 20, f_max: 20000 },
    },
  });
  peer.session.sendVisualizerStreamStartV1({
    types: ['loudness', 'spectrum'],
    rate_max: 30,
    spectrum: { n_disp_bins: 5000, scale: 'log', f_min: 20, f_max: 20000 },
  });
  assert.deepEqual(peer.ofType('stream/start').at(-1)!.payload.visualizer.types, ['loudness']);
});

test('sendspin rc2: a server renames a client only when it offers set_name', async () => {
  const names: string[] = [];
  const peer = await rc2Peer({}, { hooks: { onClientName: (_s, name) => names.push(name) } });
  peer.send('client/state', { available: true, player: rc2PlayerState });
  assert.equal(peer.session.sendClientName('Kitchen'), false, 'no client object, no client-level commands');

  peer.send('client/state', {
    available: true,
    client: { supported_commands: ['set_name', 'reboot'], name: 'Living Room' },
  });
  assert.deepEqual(names, ['Living Room']);
  assert.equal(peer.session.getClientName(), 'Living Room', 'the reported name replaces the hello name');
  assert.deepEqual(peer.session.getClientCommands(), ['set_name'], 'unknown commands are ignored');
  assert.equal(peer.session.sendClientName('Kitchen'), true);
  assert.deepEqual(peer.ofType('server/command').at(-1)!.payload, { client: { command: 'set_name', name: 'Kitchen' } });
});

test('sendspin rc2: a source input is named only when the source offers set_name', async () => {
  const peer = await rc2Peer({ supported_roles: [Roles.SOURCE] });
  peer.send('client/state', { available: true, source: { signal: 'absent', name: 'Optical' } });
  assert.deepEqual(peer.session.getSourceInput(), { name: 'Optical', supportedCommands: [] });
  assert.equal(peer.session.sendSourceName('TV'), false, 'a fixed input reports a name it cannot change');

  peer.send('client/state', { available: true, source: { signal: 'absent', supported_commands: ['set_name'] } });
  assert.equal(peer.session.sendSourceName('Record player'), true);
  assert.deepEqual(peer.ofType('server/command').at(-1)!.payload, {
    source: { command: 'set_name', name: 'Record player' },
  });
});

test('sendspin rc2: a multichannel group is read from and stored on a player', async () => {
  const id = sendspinGroupId('pair:test');
  const updates: unknown[] = [];
  const peer = await rc2Peer({}, { hooks: { onPlayerState: (_s, u) => updates.push(u.multichannelGroup) } });
  const group = { id, name: 'Stereo pair', speakers: [{ channel: 'front_left' }] };
  peer.send('client/state', {
    available: true,
    player: { ...rc2PlayerState, supported_commands: ['volume', 'set_multichannel_group'], multichannel_group: group },
  });
  assert.deepEqual(peer.session.getMultichannelGroup(), group);
  assert.deepEqual(updates.at(-1), group);

  assert.equal(peer.session.sendMultichannelGroup({ ...group, speakers: [{ channel: 'front_right' }] }), true);
  assert.deepEqual(peer.ofType('server/command').at(-1)!.payload.player, {
    command: 'set_multichannel_group',
    multichannel_group: { ...group, speakers: [{ channel: 'front_right' }] },
  });
  assert.equal(peer.session.sendMultichannelGroup(null), true);
  assert.deepEqual(peer.ofType('server/command').at(-1)!.payload.player, { command: 'set_multichannel_group' });
  assert.equal(
    peer.session.sendMultichannelGroup({ id: 'nope', speakers: [{ channel: 'lfe' }] }),
    false,
    'a malformed group is never sent',
  );

  peer.send('client/state', { available: true, player: rc2PlayerState });
  assert.equal(peer.session.getMultichannelGroup(), null, 'a player object without the group means none');
});
