import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  buildSpeechRequest,
  clampSpeechInput,
  modelHonoursInstructions,
  resolveSpeechEndpoint,
  speechCacheKey,
  resolveOpenAiRoute,
  OpenAiTtsProvider,
} from '../src/application/alerts/openAiTtsProvider';
import {
  buildRealtimeSpeechRequest,
  pcm16ToWav,
  readsAsGiven,
  realtimeSpeechEvents,
  resolveRealtimeEndpoint,
  synthesizeRealtimeSpeech,
} from '../src/application/alerts/openAiRealtimeSpeech';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { LoxBerryTtsProvider } from '../src/application/alerts/loxberryTtsProvider';
import { createTtsProvider, isExternalTtsProvider } from '../src/application/alerts/ttsProviderFactory';
import { ttsClipFilename } from '../src/application/alerts/ttsClipStore';
import { normalizeContent } from '../src/application/config/configRepository';
import type { AudioServerConfig, OpenAiTtsProviderConfig } from '../src/domain/config/types';

// Support for the OpenAI `/v1/audio/speech` schema (#342). The endpoint is the
// one thing operators type by hand and every backend documents it differently,
// so the three forms that appear in the wild all have to land on the same URL.

function openAiConfig(overrides: Partial<OpenAiTtsProviderConfig> = {}): OpenAiTtsProviderConfig {
  return { type: 'openai-tts', ...overrides };
}

test('speech endpoint: a bare origin gains the API version, a versioned base does not', () => {
  assert.equal(resolveSpeechEndpoint('http://localhost:8880'), 'http://localhost:8880/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('http://localhost:8880/v1'), 'http://localhost:8880/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('http://localhost:8880/v1/'), 'http://localhost:8880/v1/audio/speech');
  assert.equal(
    resolveSpeechEndpoint('http://localhost:8880/v1/audio/speech'),
    'http://localhost:8880/v1/audio/speech',
    'a complete speech URL is left alone',
  );
  assert.equal(resolveSpeechEndpoint(undefined), 'https://api.openai.com/v1/audio/speech');
});

test('speech request: local servers get no Authorization header, cloud ones do', () => {
  const anonymous = buildSpeechRequest(openAiConfig({ baseUrl: 'http://localhost:8880/v1' }), 'hello');
  assert.equal(anonymous.headers.Authorization, undefined, 'no key configured means no header');

  const authenticated = buildSpeechRequest(openAiConfig({ apiKey: '  sk-test  ' }), 'hello');
  assert.equal(authenticated.headers.Authorization, 'Bearer sk-test');
});

test('speech request: body carries the documented fields, with defaults for what is unset', () => {
  const request = buildSpeechRequest(openAiConfig(), 'Dinner is ready');

  assert.deepEqual(request.body, {
    model: 'tts-1',
    input: 'Dinner is ready',
    voice: 'alloy',
    response_format: 'mp3',
  });
});

test('speech request: speed and instructions are sent only when configured', () => {
  const plain = buildSpeechRequest(openAiConfig(), 'hello');
  assert.equal('speed' in plain.body, false);
  assert.equal('instructions' in plain.body, false);

  const styled = buildSpeechRequest(openAiConfig({ speed: 1.25, instructions: 'Speak calmly' }), 'hello');
  assert.equal(styled.body.speed, 1.25);
  assert.equal(styled.body.instructions, 'Speak calmly');
});

test('speech request: the requested language reaches the backend through the voice map', () => {
  const config = openAiConfig({ voice: 'alloy', voiceByLanguage: { nl: 'nl_female', de: 'de_male' } });

  assert.equal(buildSpeechRequest(config, 'hallo', 'nl').body.voice, 'nl_female');
  assert.equal(buildSpeechRequest(config, 'hallo', 'nl-BE').body.voice, 'nl_female', 'a region falls back to its language');
  assert.equal(buildSpeechRequest(config, 'bonjour', 'fr').body.voice, 'alloy', 'an unmapped language keeps the default voice');
  assert.equal(buildSpeechRequest(config, 'hello').body.voice, 'alloy');
});

test('speech request: text over the 4096-character ceiling is cut on a word boundary', () => {
  const word = 'omroepbericht ';
  const long = word.repeat(400).trim(); // ~5600 characters
  assert.ok(long.length > 4096, 'the fixture must actually exceed the limit');

  const spoken = clampSpeechInput(long);

  assert.ok(spoken.length <= 4096, 'stays within what the schema accepts');
  assert.ok(long.startsWith(spoken), 'keeps the beginning of the announcement');
  assert.equal(spoken.endsWith('omroepbericht'), true, 'ends on a whole word');
  assert.equal(spoken.trimEnd(), spoken, 'no trailing space is sent');
});

test('speech request: text within the ceiling is passed through untouched', () => {
  const text = 'Het eten staat klaar';
  assert.equal(clampSpeechInput(text), text);
  assert.equal(clampSpeechInput('x'.repeat(4096)).length, 4096, 'exactly at the limit is not cut');
});

test('speaking style: only OpenAI\'s tts-1 family is known to drop instructions', () => {
  assert.equal(modelHonoursInstructions('tts-1'), false, 'the default model ignores a style');
  assert.equal(modelHonoursInstructions('tts-1-hd'), false);
  assert.equal(modelHonoursInstructions('TTS-1'), false, 'the name is not case-sensitive');
  assert.equal(modelHonoursInstructions('gpt-4o-mini-tts'), true);
  assert.equal(modelHonoursInstructions(' kokoro '), true, 'a local engine is taken at its word');
  assert.equal(modelHonoursInstructions('tts-1-clone-xl'), false, 'a tts-1 variant still counts');
});

test('speaking style: a configured style reaches the backend verbatim', () => {
  const style = 'Speak natural Austrian German. Use a calm, clear and friendly voice.';
  const request = buildSpeechRequest(
    openAiConfig({ model: 'gpt-4o-mini-tts', instructions: `  ${style}  ` }),
    'Das Essen ist fertig',
  );

  assert.equal(request.body.instructions, style, 'trimmed, otherwise untouched');
  assert.equal(request.body.model, 'gpt-4o-mini-tts');
});

test('clip cache: the same text in a changed style is rendered again, not replayed', () => {
  const base = openAiConfig({ model: 'gpt-4o-mini-tts' });
  const clipFor = (instructions: string): string =>
    ttsClipFilename(
      'tts-openai',
      'mp3',
      speechCacheKey(buildSpeechRequest({ ...base, instructions }, 'Hallo'), 'de'),
    );

  assert.notEqual(clipFor('Speak calmly'), clipFor('Speak urgently'), 'the style is part of the key');
  assert.equal(clipFor('Speak calmly'), clipFor('Speak calmly'), 'an unchanged style reuses the clip');
});

test('clip cache: a changed voice yields a different file, identical settings do not', () => {
  const spoken = ['http://host/v1/audio/speech', 'tts-1', 'alloy', 'mp3', '', '', 'en', 'Dinner is ready'];
  const sameAgain = [...spoken];
  const otherVoice = [...spoken.slice(0, 2), 'echo', ...spoken.slice(3)];

  assert.equal(ttsClipFilename('tts-openai', 'mp3', spoken), ttsClipFilename('tts-openai', 'mp3', sameAgain));
  assert.notEqual(ttsClipFilename('tts-openai', 'mp3', spoken), ttsClipFilename('tts-openai', 'mp3', otherVoice));
});

test('provider factory: builds the configured provider and honours the off switch', () => {
  assert.ok(createTtsProvider({ type: 'openai-tts' }) instanceof OpenAiTtsProvider);
  assert.ok(createTtsProvider({ type: 'loxberry-tts', host: 'loxberry.local' }) instanceof LoxBerryTtsProvider);
  assert.equal(createTtsProvider({ type: 'openai-tts', enabled: false }), null);
  assert.equal(createTtsProvider({ type: 'internal' }), null, 'the internal provider is not an external one');
  assert.equal(createTtsProvider(undefined), null);

  assert.equal(isExternalTtsProvider({ type: 'openai-tts' }), true);
  assert.equal(isExternalTtsProvider({ type: 'internal' }), false);
  assert.equal(isExternalTtsProvider(undefined), false);
});

function configWithTts(provider: unknown): AudioServerConfig {
  return {
    content: {
      radio: { tuneInUsername: '' },
      spotify: { accounts: [] },
      tts: { provider, fallbackToInternal: true },
    },
  } as unknown as AudioServerConfig;
}

test('config: an openai-tts provider survives normalization instead of collapsing to internal', () => {
  const cfg = configWithTts({
    type: 'openai-tts',
    baseUrl: '  http://localhost:8880/v1  ',
    apiKey: '',
    voice: 'nova',
    format: 'flac',
  });

  normalizeContent(cfg);

  assert.deepEqual(cfg.content.tts?.provider, {
    type: 'openai-tts',
    enabled: true,
    baseUrl: 'http://localhost:8880/v1',
    apiKey: undefined,
    model: undefined,
    voice: 'nova',
    instructions: undefined,
    voiceByLanguage: undefined,
    format: 'flac',
    speed: undefined,
    timeoutMs: undefined,
  });
});

test('config: unusable openai settings are dropped rather than passed to the backend', () => {
  const cfg = configWithTts({
    type: 'openai-tts',
    speed: 99,
    format: 'pcm',
    voiceByLanguage: { ' NL ': ' nl_female ', de: '', '': 'x' },
  });

  normalizeContent(cfg);
  const provider = cfg.content.tts?.provider as OpenAiTtsProviderConfig;

  assert.equal(provider.speed, 4, 'speed is clamped to what the schema allows');
  assert.equal(provider.format, undefined, 'a headerless format is refused, so the default mp3 applies');
  assert.deepEqual(provider.voiceByLanguage, { nl: 'nl_female' }, 'blank entries are dropped and codes normalized');
});

test('config: an unknown provider name still falls back to the internal one', () => {
  const cfg = configWithTts({ type: 'some-future-service' });
  normalizeContent(cfg);
  assert.deepEqual(cfg.content.tts?.provider, { type: 'internal' });
});

// OpenAI shuts tts-1, tts-1-hd and gpt-4o-mini-tts down on 6 January 2027 and
// names gpt-realtime-2.1-mini as their successor, which the speech endpoint
// does not serve (#525). OpenAI's own host moves to the Realtime API.

test('route: OpenAI itself goes to the Realtime API, compatible servers keep the speech endpoint', () => {
  assert.deepEqual(resolveOpenAiRoute(openAiConfig()), { api: 'realtime', model: 'gpt-realtime-2.1-mini' });
  assert.deepEqual(resolveOpenAiRoute(openAiConfig({ baseUrl: 'https://api.openai.com' })), {
    api: 'realtime',
    model: 'gpt-realtime-2.1-mini',
  });
  assert.deepEqual(resolveOpenAiRoute(openAiConfig({ baseUrl: 'http://localhost:8880/v1' })), {
    api: 'speech',
    model: 'tts-1',
  });
  assert.deepEqual(resolveOpenAiRoute(openAiConfig({ baseUrl: 'http://localhost:8880', model: 'kokoro' })), {
    api: 'speech',
    model: 'kokoro',
  });
});

test('route: a retired speech model on OpenAI is replaced, elsewhere it is left alone', () => {
  for (const model of ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-12-15']) {
    assert.deepEqual(resolveOpenAiRoute(openAiConfig({ model })), {
      api: 'realtime',
      model: 'gpt-realtime-2.1-mini',
      replaces: model,
    });
    assert.deepEqual(resolveOpenAiRoute(openAiConfig({ model, baseUrl: 'http://litellm:4000' })), {
      api: 'speech',
      model,
    });
  }
});

test('route: a gpt-realtime model speaks through the Realtime API on any host', () => {
  assert.deepEqual(resolveOpenAiRoute(openAiConfig({ model: 'gpt-realtime-2.1' })), {
    api: 'realtime',
    model: 'gpt-realtime-2.1',
  });
  assert.deepEqual(resolveOpenAiRoute(openAiConfig({ model: 'gpt-realtime-2.1-mini', baseUrl: 'https://proxy.lan/v1' })), {
    api: 'realtime',
    model: 'gpt-realtime-2.1-mini',
  });
});

test('realtime endpoint: the same three spellings become the WebSocket address', () => {
  const model = 'gpt-realtime-2.1-mini';
  const expected = 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini';
  assert.equal(resolveRealtimeEndpoint(undefined, model), expected);
  assert.equal(resolveRealtimeEndpoint('https://api.openai.com', model), expected);
  assert.equal(resolveRealtimeEndpoint('https://api.openai.com/v1/', model), expected);
  assert.equal(resolveRealtimeEndpoint('https://api.openai.com/v1/audio/speech', model), expected);
  assert.equal(
    resolveRealtimeEndpoint('http://proxy.lan:4000', model),
    'ws://proxy.lan:4000/v1/realtime?model=gpt-realtime-2.1-mini',
  );
});

test('realtime request: voice, speed, style and language reach the session', () => {
  const request = buildRealtimeSpeechRequest(
    openAiConfig({ apiKey: 'sk-test', speed: 2, instructions: 'Calm and warm' }),
    'Dinner is ready',
    'gpt-realtime-2.1-mini',
    'nova',
    'nl',
  );
  assert.equal(request.headers.Authorization, 'Bearer sk-test');
  assert.equal(request.voice, 'alloy', 'a voice only the speech endpoint had falls back');
  assert.equal(request.speed, 1.5, 'speed is held to what the Realtime API accepts');

  const [session, item, response] = realtimeSpeechEvents(request) as any[];
  assert.equal(session.type, 'session.update');
  assert.equal(session.session.type, 'realtime');
  assert.deepEqual(session.session.output_modalities, ['audio']);
  assert.deepEqual(session.session.audio.output, {
    format: { type: 'audio/pcm', rate: 24000 },
    voice: 'alloy',
    speed: 1.5,
  });
  assert.match(session.session.instructions, /exactly as written/);
  assert.match(session.session.instructions, /"nl"/);
  assert.match(session.session.instructions, /Speaking style: Calm and warm/);
  assert.deepEqual(item.item.content, [{ type: 'input_text', text: 'Dinner is ready' }]);
  assert.equal(response.type, 'response.create');

  const plain = buildRealtimeSpeechRequest(openAiConfig(), 'hi', 'gpt-realtime-2.1-mini', 'marin');
  assert.equal(plain.headers.Authorization, undefined);
  assert.equal('speed' in plain, false);
  assert.equal('speed' in (realtimeSpeechEvents(plain)[0] as any).session.audio.output, false);
  assert.doesNotMatch((realtimeSpeechEvents(plain)[0] as any).session.instructions, /Speaking style/);
});

class FakeSocket extends EventEmitter {
  sent: any[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
  }
  terminate(): void {
    this.closed = true;
  }
  serve(event: object): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
}

function realtimeRequest() {
  return buildRealtimeSpeechRequest(openAiConfig(), 'Dinner is ready', 'gpt-realtime-2.1-mini', 'alloy');
}

test('realtime session: audio is collected until the response completes', async () => {
  const socket = new FakeSocket();
  const pending = synthesizeRealtimeSpeech(realtimeRequest(), 5000, () => socket as unknown as WebSocket);
  socket.emit('open');
  assert.deepEqual(
    socket.sent.map((event) => event.type),
    ['session.update', 'conversation.item.create', 'response.create'],
  );
  socket.serve({ type: 'session.updated' });
  socket.serve({ type: 'response.output_audio.delta', delta: Buffer.from([1, 2]).toString('base64') });
  socket.serve({ type: 'response.output_audio_transcript.delta', delta: 'Dinner is ' });
  socket.serve({ type: 'response.output_audio.delta', delta: Buffer.from([3, 4]).toString('base64') });
  socket.serve({ type: 'response.output_audio_transcript.delta', delta: 'ready.' });
  socket.serve({ type: 'response.done', response: { status: 'completed' } });

  const speech = await pending;
  assert.deepEqual([...speech.pcm], [1, 2, 3, 4]);
  assert.equal(speech.transcript, 'Dinner is ready.');
  assert.equal(socket.closed, true);
});

test('realtime session: an error, a failed response or an early close rejects', async () => {
  const cases: Array<[string, (socket: FakeSocket) => void, RegExp]> = [
    ['error event', (s) => s.serve({ type: 'error', error: { message: 'Invalid API key' } }), /Invalid API key/],
    [
      'failed response',
      (s) =>
        s.serve({
          type: 'response.done',
          response: { status: 'failed', status_details: { error: { message: 'quota exceeded' } } },
        }),
      /failed: quota exceeded/,
    ],
    ['early close', (s) => s.emit('close', 1006), /closed before the answer was complete \(1006\)/],
    ['no audio', (s) => s.serve({ type: 'response.done', response: { status: 'completed' } }), /empty audio/],
  ];
  for (const [name, act, expected] of cases) {
    const socket = new FakeSocket();
    const pending = synthesizeRealtimeSpeech(realtimeRequest(), 5000, () => socket as unknown as WebSocket);
    socket.emit('open');
    act(socket);
    await assert.rejects(pending, expected, name);
    assert.equal(socket.closed, true, `${name}: the socket is closed`);
  }
});

test('realtime session: no answer within the timeout rejects', async () => {
  const socket = new FakeSocket();
  await assert.rejects(
    synthesizeRealtimeSpeech(realtimeRequest(), 20, () => socket as unknown as WebSocket),
    /within 20 ms/,
  );
});

test('read-aloud check: a reading passes, an answer does not', () => {
  assert.equal(readsAsGiven('Dinner is ready', 'Dinner is ready.'), true);
  assert.equal(readsAsGiven('Het alarm gaat om 21:00 af', 'Het alarm gaat om eenentwintig uur af.'), true);
  assert.equal(readsAsGiven('Hi', 'Hello there, how can I help you today?'), true, 'too short to judge');
  assert.equal(readsAsGiven('Dinner is ready', ''), true, 'no transcript, nothing to judge');
  assert.equal(
    readsAsGiven('Is the garage door open?', "I can't check your garage door, but you could look in the app."),
    false,
  );
  assert.equal(readsAsGiven('De voordeur staat open', 'Ik zal de deur voor je sluiten, geen probleem.'), false);
});

test('realtime audio: PCM is wrapped in a 24 kHz mono 16-bit WAV header', () => {
  const wav = pcm16ToWav(Buffer.from([1, 2, 3, 4]));
  assert.equal(wav.length, 48);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 40);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 4);
  assert.deepEqual([...wav.subarray(44)], [1, 2, 3, 4]);
});
