import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosStateController } from '../src/application/zones/state/SonosStateController';
import { SonosOutput } from '../src/adapters/outputs/sonos/sonosOutput';
import type { ZoneConfig } from '../src/domain/config/types';
import type { ZoneState } from '../src/domain/zones/zoneState';

// A volume set on the speaker itself, in the Sonos app or with its buttons, reaches the zone and
// so Loxone (#447). Before, the zone kept showing the last level sonn had sent.

const configPort = { getSystemConfig: () => ({ audioserver: { ip: '192.168.1.10' } }) } as any;

const TRACK = {
  container: { name: 'Spotify', type: 'trackList', service: { name: 'Sonos', id: '9' } },
  currentItem: { track: { name: 'A track', mediaUrl: 'x-sonos-spotify:spotify:track:1' } },
};

function controllerFor(volumes = { maxVolume: 100, volstep: 1 }) {
  const patches: Array<Partial<ZoneState>> = [];
  const controller = new SonosStateController({
    zone: { id: 5, name: 'Wohnzimmer', output: { host: '192.168.20.34' }, volumes } as unknown as ZoneConfig,
    configPort,
    onStatePatch: (_zoneId: number, patch: Partial<ZoneState>) => patches.push(patch),
  }) as any;
  const report = (player: Record<string, unknown>, group: Record<string, unknown> = {}): Partial<ZoneState> => {
    controller.client = {
      player: {
        ...player,
        group: {
          playbackState: 'PLAYBACK_STATE_PLAYING',
          positionSeconds: 0,
          name: 'Wohnzimmer',
          playbackMetadataStatus: TRACK,
          ...group,
        },
      },
    };
    controller.emitSnapshotPatch();
    return patches[patches.length - 1] ?? {};
  };
  return { report, controller };
}

test('a volume set on a Sonos speaker reaches the zone (#447)', () => {
  const { report } = controllerFor();
  assert.equal(report({ volumeLevel: 42, volumeMuted: false }).volume, 42, 'S2 reports it per player');
  assert.equal(report({}, { volume: 37, muted: false }).volume, 37, 'S1 reports it on the group');
});

test('a muted Sonos speaker is a silent, muted zone', () => {
  const { report } = controllerFor();
  const patch = report({ volumeLevel: 31, volumeMuted: true });
  assert.equal(patch.volume, 0);
  assert.equal(patch.muted, true);
});

test('a Sonos level is held to the zone maximum', () => {
  const { report } = controllerFor({ maxVolume: 60, volstep: 1 });
  assert.equal(report({ volumeLevel: 80 }).volume, 60);
});

test('a Sonos level is shown as the speaker has it, not put on the zone volume step (#474)', () => {
  const { report } = controllerFor({ maxVolume: 100, volstep: 3 });
  assert.equal(report({ volumeLevel: 20 }).volume, 20);
});

test('no level, a broken one or a fixed line level leaves the zone volume alone', () => {
  const { report } = controllerFor();
  assert.equal('volume' in report({}), false, 'not reported yet is not silence');
  for (const level of [Number.NaN, -5, 101]) {
    assert.equal('volume' in report({ volumeLevel: level }), false, `${level} is not a level`);
  }
  assert.equal('volume' in report({ volumeLevel: 100, hasFixedVolume: true }), false);
});

test('a speaker back after losing its power does not hand its own level to the zone (#474)', () => {
  const { report, controller } = controllerFor();
  assert.equal(report({ volumeLevel: 6 }).volume, 6, 'the first connect takes the level as it is (#458)');
  // What connect() does on every connect after the first.
  controller.connectedBefore = true;
  controller.reconnectLevel = { seen: null };
  assert.equal('volume' in report({ volumeLevel: 21 }), false, 'the level it came back with is not the zone level');
  assert.equal('volume' in report({ volumeLevel: 21 }), false, 'nor when it says it again');
  assert.equal(report({ volumeLevel: 25 }).volume, 25, 'a change after that is a real one');
  assert.equal(report({ volumeLevel: 21 }).volume, 21, 'and from then on every level counts');
});

// A mute set on the speaker, in the Sonos app or with its buttons, made the zone 0 and stayed: a
// level sent from Loxone was set but not heard, the speaker reported itself muted again, and every
// volume step started over from 0 (#524). A level above zero lifts it; zero, how a zone mutes,
// leaves it alone.

function outputFor() {
  return new SonosOutput(
    5,
    'Wohnzimmer',
    {
      controlUrl: 'http://192.168.20.34:1400/MediaRenderer/AVTransport/Control',
      renderingControlUrl: 'http://192.168.20.34:1400/MediaRenderer/RenderingControl/Control',
    } as any,
    { sonosGroup: { register: () => undefined, unregister: () => undefined } } as any,
  ) as any;
}

test('a level above zero lifts a mute set on a Sonos speaker over S2 (#524)', async () => {
  const output = outputFor();
  const calls: Array<[number, boolean | undefined]> = [];
  output.s2Client = {
    player: {
      setVolume: async (level: number, muted?: boolean) => {
        calls.push([level, muted]);
      },
    },
  };
  assert.equal(await output.tryApplyVolume(12), true);
  assert.equal(await output.tryApplyVolume(0), true);
  assert.deepEqual(calls, [
    [12, false],
    [0, undefined],
  ]);
});

test('a level above zero lifts a mute set on a Sonos speaker over SOAP too (#524)', async () => {
  const output = outputFor();
  output.ensureS2Client = async () => null;
  const actions: string[] = [];
  output.invokeRenderingAction = async (action: string, body: string) => {
    actions.push(action === 'SetMute' ? `SetMute:${/<DesiredMute>(\d)</.exec(body)?.[1]}` : action);
    return true;
  };
  assert.equal(await output.tryApplyVolume(12), true);
  assert.deepEqual(actions, ['SetVolume', 'SetMute:0']);
  actions.length = 0;
  assert.equal(await output.tryApplyVolume(0), true);
  assert.deepEqual(actions, ['SetVolume'], 'zero leaves the mute alone');
});
