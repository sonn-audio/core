import assert from 'node:assert/strict';
import { test } from './testHarness';
import { buildContentRoutes } from '../src/adapters/http/adminApi/content/contentHandlers';

type Answer = { status: number; body: any };

/** The admin routes for custom streams, over a store that only remembers. */
function admin() {
  const saved: Array<{ id: string; name: string; stream: string }> = [];
  const removed: string[] = [];
  const events: Array<[string, string]> = [];
  let body: unknown;
  const answers: Answer[] = [];
  const routes = buildContentRoutes({
    log: { debug() {}, info() {}, warn() {}, error() {} },
    customRadioStore: {
      add: async (entry: { name: string; stream: string }) => {
        const station = { id: 'new', ...entry };
        saved.push(station);
        return station;
      },
      remove: async () => assert.fail('the store alone leaves the picture behind'),
    },
    contentManager: {
      removeCustomRadio: async (id: string) => {
        removed.push(id);
        return id === 'known';
      },
    },
    loxoneNotifier: { notifyCustomUrlChanged: (action: string, id: string) => events.push([action, id]) },
    readJsonBody: async () => body,
    sendJson: (_res: unknown, status: number, payload: unknown) => answers.push({ status, body: payload }),
  } as any);
  const call = async (method: string, path: string, payload?: unknown): Promise<Answer> => {
    body = payload;
    const route = routes.find((entry) => entry.method === method && entry.pattern.test(path))!;
    await route.handler({} as any, {} as any, route.pattern.exec(path)!, path);
    return answers[answers.length - 1]!;
  };
  return { call, saved, removed, events };
}

const PATH = '/content/radio/custom';

test('a custom stream that is not a web address is refused by the admin api', async () => {
  const { call, saved } = admin();
  for (const stream of ['stream.example/live', 'file:///etc/passwd', '   ']) {
    const answer = await call('POST', PATH, { name: 'Mine', stream });
    assert.deepEqual(answer, { status: 400, body: { error: 'invalid-stream-url' } }, stream);
  }
  assert.equal((await call('POST', PATH, { name: ' ', stream: 'https://stream.example/live' })).status, 400);
  assert.equal((await call('POST', PATH, { name: 5, stream: 'https://stream.example/live' })).status, 400);
  assert.equal(saved.length, 0);
  assert.equal((await call('POST', PATH, { name: ' Mine ', stream: ' https://stream.example/live ' })).status, 201);
  assert.equal(saved[0]?.stream, 'https://stream.example/live');
});

test('a custom stream removed in the admin interface takes its picture along', async () => {
  const { call, removed } = admin();
  assert.equal((await call('DELETE', `${PATH}/known`)).status, 204);
  assert.equal((await call('DELETE', `${PATH}/other`)).status, 404);
  assert.deepEqual(removed, ['known', 'other']);
});

test('the loxone app hears of a custom stream added or removed in the admin interface', async () => {
  const { call, events } = admin();
  await call('POST', PATH, { name: 'Mine', stream: 'https://stream.example/live' });
  await call('DELETE', `${PATH}/known`);
  await call('DELETE', `${PATH}/other`);
  assert.deepEqual(events, [['added', 'new'], ['delete', 'known']]);
});
