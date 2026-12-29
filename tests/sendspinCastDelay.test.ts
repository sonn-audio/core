import assert from 'node:assert/strict';
import { test } from './testHarness';
import { makeOutputPortsFake } from './fakes/outputPorts';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import { SendspinCastOutput, type SendspinCastOutputConfig } from '../src/adapters/outputs/googleCast/sendspinCastOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';

/** A Cast room with a device that takes the messages for its receiver app. */
function room(config: Partial<SendspinCastOutputConfig>, findModel: () => Promise<string | undefined>) {
  const ports = makeOutputPortsFake({ getSystemConfig: () => ({ audioserver: { ip: '10.0.0.2' } }) } as unknown as ConfigPort);
  const output = new SendspinCastOutput(4, 'Kitchen', { host: '10.0.0.5', ...config }, ports, findModel);
  const setups: number[] = [];
  const inside = output as any;
  inside.connected = true;
  inside.castDevice = { getSession: () => ({ appId: '938CBF87' }), disconnect: async () => undefined };
  inside.namespaceController = {
    off: () => undefined,
    sendMessage: async (message: { type: string; syncDelay: number }) => void (message.type === 'setup' && setups.push(message.syncDelay)),
  };
  return { output, setups, start: () => inside.startSendspinApp() as Promise<void>, delay: () => output.getSyncStatus()?.delayMs };
}

test('Cast delay: without one set, that of the model is taken, looked up once', async () => {
  for (const [model, delayMs] of [['Google Nest Mini', 227], ['Google Nest Hub', 0], ['BeoSound Shape', 130], [undefined, 130]] as const) {
    let looked = 0;
    const cast = room({}, async () => (looked++, model));
    try {
      await cast.start();
      await cast.start();
      assert.deepEqual([cast.setups, cast.delay(), looked], [[delayMs, delayMs], delayMs, 1]);
    } finally {
      await cast.output.dispose();
    }
  }
});

test('Cast delay: one that is set counts, 0 as well, and the slider changes it', async () => {
  const cast = room({ latencyMs: 0 }, async () => assert.fail('no need for the model'));
  try {
    await cast.start();
    cast.output.setLatencyMs(60);
    await cast.start();
    assert.deepEqual([cast.setups, cast.delay()], [[0, 60], 60]);
  } finally {
    await cast.output.dispose();
  }
});

test('Cast delay: one set while the model is looked up is kept', async () => {
  let found: (model: string) => void = () => undefined;
  const cast = room({}, () => new Promise((resolve) => (found = resolve)));
  try {
    const started = cast.start();
    await new Promise((resolve) => setImmediate(resolve));
    cast.output.setLatencyMs(20);
    found('Google Nest Mini');
    await started;
    assert.deepEqual([cast.setups, cast.delay()], [[20], 20]);
  } finally {
    await cast.output.dispose();
  }
});

test('Cast delay: read from the settings, under its old names as well', async () => {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const cases = [
    [{ id: 'sendspin-cast', latencyMs: 70, syncDelayMs: 10 }, 70],
    [{ id: 'sendspin-cast', syncDelayMs: '15' }, 15],
    [{ id: 'googleCast', useSendspin: true, sendspinSyncDelayMs: 25 }, 25],
    [{ id: 'googleCast', useSendspin: true, latencyMs: 35 }, 35],
  ] as const;
  for (const [transport, delayMs] of cases) {
    const zone = { id: 4, name: 'Kitchen', sourceMac: '', transports: [{ host: '10.0.0.5', ...transport }], volumes: { default: 30 }, inputs: {} };
    const [output] = buildZoneOutputs(zone as never, ports);
    assert.equal(output!.getSyncStatus?.()?.delayMs, delayMs);
    await output!.dispose();
  }
});
