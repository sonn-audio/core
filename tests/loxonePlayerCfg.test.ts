import assert from 'node:assert/strict';
import { test } from './testHarness';
import { createConfigHandlers } from '../src/adapters/loxone/commands/handlers/configHandlers';
import { LoxoneConfigService } from '../src/adapters/loxone/services/loxoneConfigService';
import { serializeResult } from '../src/adapters/loxone/commands/responses';
import type { AudioServerConfig } from '../src/domain/config/types';

// The Miniserver passes a client's `enableairplay/<0|1>` and `enablespotifyconnect/<0|1>` for a player
// on as `audio/cfg/playercfg/<player>/<airplay|spotify>/<enable|disable>`. It switches the same
// receiver as the admin UI does.

function harness() {
  const config = {
    zones: [{ id: 5, name: 'Kitchen', volumes: {}, inputs: { airplay: { enabled: false, port: 7000 } } }],
  } as unknown as AudioServerConfig;
  const replaced: number[][] = [];
  const configPort = {
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: AudioServerConfig) => void) => mutate(config),
  };
  const zoneManager = { replaceZones: async (zones: Array<{ id: number }>) => void replaced.push(zones.map((z) => z.id)) };
  const service = new LoxoneConfigService(zoneManager as any, configPort as any, {} as any, {} as any);
  const handlers = createConfigHandlers({} as any, {
    notifier: {} as any,
    configPort: configPort as any,
    contentManager: {} as any,
    spotifyInputService: {} as any,
    configService: service,
  });
  return { config, replaced, handlers };
}

test('playercfg switches a player AirPlay and Spotify receiver, and takes it into use', async () => {
  const { config, replaced, handlers } = harness();
  const airplay = await handlers.playerCfg('audio/cfg/playercfg/5/airplay/enable');
  assert.match(serializeResult(airplay!), /"playercfg_result"/);
  assert.deepEqual(config.zones[0]!.inputs?.airplay, { enabled: true, port: 7000 }, 'the rest of its setup stays');
  await handlers.playerCfg('audio/cfg/playercfg/5/spotify/enable');
  assert.equal(config.zones[0]!.inputs?.spotify?.enabled, true);
  assert.deepEqual(replaced, [[5], [5]]);
});

test('playercfg that changes nothing leaves the zone alone, and an unknown player is refused', async () => {
  const { replaced, handlers } = harness();
  await handlers.playerCfg('audio/cfg/playercfg/5/airplay/disable');
  assert.deepEqual(replaced, [], 'already off: the zone is not rebuilt');
  const unknown = await handlers.playerCfg('audio/cfg/playercfg/9/airplay/enable');
  assert.match(serializeResult(unknown!), /unknown-player/);
});

// The Miniserver sends `audio/cfg/diagcmd/patch:vrfy` as the last step of its init and does not
// wait for it. A `diagcmd_result` would go on to Loxone Config, so the answer stays the empty one an
// unknown command gets, which the Miniserver leaves alone (#524).
test('a diagnostic command from the miniserver gets the empty answer, not a diagcmd_result', async () => {
  const { handlers } = harness();
  const answer = serializeResult((await handlers.diagCmd('audio/cfg/diagcmd/patch:vrfy'))!);
  assert.deepEqual(JSON.parse(answer), { 'patch:vrfy_result': [], command: 'audio/cfg/diagcmd/patch:vrfy' });
});
