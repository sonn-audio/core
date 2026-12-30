import assert from 'node:assert/strict';
import { test } from './testHarness';
import { MusicAssistantStreamService } from '../src/adapters/inputs/musicassistant/musicAssistantStreamService';
import {
  getMusicAssistantPrefix,
  getMusicAssistantUserId,
  setMusicAssistantProviderIds,
} from '../src/application/zones/internal/musicAssistantProvider';
import { bridgeIdForAudiopath, withoutBridgeSlug } from '../src/domain/zones/bridgeIdentity';
import { QueueController } from '../src/application/zones/QueueController';
import type { ConfigPort } from '../src/ports/ConfigPort';

type Bridge = { id: string; provider: string; host: string; apiKey: string; enabled?: boolean };
type Handlers = {
  startPlayback: (zoneId: number, label: string, source: unknown) => void;
  stopPlayback: (zoneId: number) => void;
};
type Session = Record<string, unknown> & { inputHandlers: Handlers };

const bridge = (slug: string, extra: Partial<Bridge> = {}): Bridge => ({
  id: `bridge-musicassistant-${slug}`,
  provider: 'musicassistant',
  host: `${slug}.invalid`,
  apiKey: 'token',
  ...extra,
});

/** The service over these bridges, with every call that would reach a server written down instead. */
function serviceWith(bridges: Bridge[]) {
  const calls: string[] = [];
  const config = { content: { streamingServices: bridges }, zones: [] };
  const service = new MusicAssistantStreamService(
    { onQueueUpdate: () => undefined, onOutputError: (_zone, reason) => calls.push(`error ${reason}`) },
    { getConfig: () => config } as unknown as ConfigPort,
  );
  service.setInputHandlers({
    startPlayback: () => calls.push('zone starts'),
    stopPlayback: () => calls.push('zone stops'),
  });
  const session = (slug: string): Session =>
    (service as unknown as { sessions: Map<string, Session> }).sessions.get(`bridge-musicassistant-${slug}`)!;
  const configure = (): void => {
    service.configureFromConfig();
    for (const { id } of config.content.streamingServices.filter((b) => b.enabled !== false)) {
      const slug = id.split('-').pop()!;
      Object.assign(session(slug), {
        startStreamForAudiopath: async () => {
          calls.push(`${slug} plays`);
          return { playbackSource: null };
        },
        playerCommand: async (_zone: number, command: string) => {
          calls.push(`${slug} ${command}`);
          return true;
        },
        switchAway: async () => {
          calls.push(`${slug} left`);
        },
      });
    }
  };
  configure();
  return { service, session, calls, config, configure };
}

const play = (service: MusicAssistantStreamService, path: string) => service.startStreamForAudiopath(1, 'Hall', path);

test('Music Assistant content plays on the server it is from, and so do the commands after it (#549)', async () => {
  const { service, calls } = serviceWith([bridge('aaa'), bridge('bbb')]);
  await play(service, 'musicassistant:bbb:track:b64_eA==');
  await service.playerCommand(1, 'pause');
  await play(service, 'spotify@bridge-musicassistant-aaa:track:b64_eA==');
  await service.playerCommand(1, 'next');
  assert.deepEqual(calls, ['bbb plays', 'bbb pause', 'bbb left', 'aaa plays', 'aaa next']);
});

test('a path from when there was one Music Assistant plays on the first (#549)', async () => {
  const { service, calls } = serviceWith([bridge('aaa'), bridge('bbb')]);
  await play(service, 'musicassistant:track:b64_eA==');
  assert.deepEqual(calls, ['aaa plays']);
});

test('a disabled first Music Assistant does not keep the second from playing (#549)', async () => {
  const { service, calls } = serviceWith([bridge('aaa', { enabled: false }), bridge('bbb')]);
  assert.deepEqual(service.getProviderIds(), ['spotify@bridge-musicassistant-bbb']);
  await play(service, 'musicassistant:track:b64_eA==');
  assert.deepEqual(calls, ['bbb plays']);
});

test('the server a zone left does not stop what the other one plays (#549)', async () => {
  const { service, session, calls } = serviceWith([bridge('aaa'), bridge('bbb')]);
  await play(service, 'musicassistant:aaa:track:b64_eA==');
  // Started in the second server's own app.
  session('bbb').inputHandlers.startPlayback(1, 'musicassistant', {});
  session('aaa').inputHandlers.stopPlayback(1);
  assert.deepEqual(calls, ['aaa plays', 'aaa left', 'zone starts']);
  session('bbb').inputHandlers.stopPlayback(1);
  assert.equal(calls.at(-1), 'zone stops');
});

test('saving the config keeps the server a zone plays from, until its bridge goes (#549)', async () => {
  const { service, session, calls, config, configure } = serviceWith([bridge('aaa'), bridge('bbb')]);
  await play(service, 'musicassistant:bbb:track:b64_eA==');
  const before = session('bbb');
  configure();
  assert.equal(session('bbb'), before);
  await service.playerCommand(1, 'pause');
  assert.equal(calls.at(-1), 'bbb pause');
  config.content.streamingServices = [bridge('aaa')];
  configure();
  await service.playerCommand(1, 'pause');
  assert.equal(calls.at(-1), 'aaa pause');
});

test('a bridge that points at another server gets a new connection (#549)', () => {
  const { session, config, configure } = serviceWith([bridge('aaa')]);
  const before = session('aaa');
  config.content.streamingServices = [bridge('aaa', { host: 'moved.invalid' })];
  configure();
  assert.notEqual(session('aaa'), before);
});

test('an audiopath names its account in either form (#549)', () => {
  const ids = ['bridge-musicassistant-aaa', 'bridge-musicassistant-bbb'];
  const named = (path: string) => bridgeIdForAudiopath(path, 'musicassistant', ids);
  assert.equal(named('musicassistant:bbb:track:1'), ids[1]);
  assert.equal(named('musicassistant:bbb:podcast:1'), ids[1]);
  assert.equal(named('spotify@bridge-musicassistant-bbb:track:1'), ids[1]);
  assert.equal(named('musicassistant:track:1'), null);
  assert.equal(named('applemusic:bbb:track:1'), null);
  assert.equal(withoutBridgeSlug('musicassistant:bbb:track:1', 'musicassistant', ids[1]!), 'musicassistant:track:1');
  assert.equal(withoutBridgeSlug('musicassistant:track:1', 'musicassistant', ids[1]!), 'musicassistant:track:1');
});

test('the queue and the parent of a track stay with the server of the path (#549)', () => {
  setMusicAssistantProviderIds(['spotify@bridge-musicassistant-aaa', 'spotify@bridge-musicassistant-bbb']);
  try {
    assert.equal(getMusicAssistantUserId('musicassistant:bbb:track:1'), 'bridge-musicassistant-bbb');
    assert.equal(getMusicAssistantUserId('musicassistant:track:1'), 'bridge-musicassistant-aaa');
    assert.equal(getMusicAssistantPrefix('musicassistant:bbb:track:1'), 'musicassistant:bbb');
    assert.equal(getMusicAssistantPrefix('musicassistant:track:1'), 'musicassistant');
  } finally {
    setMusicAssistantProviderIds([]);
  }
});

test('a track and an album of the second Music Assistant are queued from it (#549)', async () => {
  setMusicAssistantProviderIds(['spotify@bridge-musicassistant-aaa', 'spotify@bridge-musicassistant-bbb']);
  try {
    const asked: string[] = [];
    const item = {
      id: 'x',
      name: 'Track',
      type: 2,
      audiopath: 'musicassistant:bbb:track:b64_eA==',
    };
    const queue = new QueueController({} as never, {
      log: { debug: () => {}, warn: () => {}, info: () => {}, spam: () => {} },
      contentPort: {
        getDefaultSpotifyAccountId: () => null,
        listBrowsableServices: () => [],
        getServiceTrack: async (_service: string, user: string, id: string) => {
          asked.push(`${user} track ${id}`);
          return item;
        },
        getServiceFolder: async (_service: string, user: string, id: string) => {
          asked.push(`${user} ${id}`);
          return { id, name: 'Album', start: 0, totalitems: 1, items: [item] };
        },
      },
      resolveBridgeProvider: () => null,
      isMusicAssistantAudiopath: () => true,
      getMusicAssistantUserId,
    } as never);
    for (const path of ['musicassistant:bbb:track:b64_eA==', 'musicassistant:bbb:album:b64_eA==']) {
      const items = await queue.buildQueueForUri(path, 'Hall', undefined, path);
      assert.deepEqual(items.map((i) => i.audiopath), ['musicassistant:bbb:track:b64_eA==']);
    }
    assert.deepEqual(asked, [
      'bridge-musicassistant-bbb track b64_eA==',
      'bridge-musicassistant-bbb album:b64_eA==',
    ]);
  } finally {
    setMusicAssistantProviderIds([]);
  }
});
