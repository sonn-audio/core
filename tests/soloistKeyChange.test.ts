import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { test } from './testHarness';
import {
  handleSoloistSettings,
  type SoloistHandlerDeps,
} from '../src/adapters/http/adminApi/spotify/soloistHandlers';

function makeDeps(): { deps: SoloistHandlerDeps; calls: string[] } {
  const calls: string[] = [];
  const config = { zones: [], content: { spotify: { soloist: { apiKey: 'old' } } } };
  const deps = {
    configPort: {
      getConfig: () => config,
      updateConfig: async (mutate: (cfg: typeof config) => void) => mutate(config),
    },
    spotifyInputService: {
      dropForSettingsChange: () => calls.push('drop'),
      syncZones: () => calls.push('sync'),
    },
  };
  return { deps: deps as unknown as SoloistHandlerDeps, calls };
}

/** The status answer that follows a save needs a whole server, and is not what is tested here. */
async function save(deps: SoloistHandlerDeps, body: { apiKey?: string }): Promise<void> {
  await handleSoloistSettings({} as ServerResponse, deps, body).catch(() => undefined);
}

test('a changed Soloist key gives up the running rooms before they are started again', async () => {
  const { deps, calls } = makeDeps();
  await save(deps, { apiKey: 'new' });
  assert.deepEqual(calls, ['drop', 'sync']);
});

test('saving the same Soloist key again leaves the running rooms alone', async () => {
  const { deps, calls } = makeDeps();
  await save(deps, { apiKey: ' old ' });
  assert.deepEqual(calls, ['sync']);
});
