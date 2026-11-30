import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import {
  BluOsCommandClient,
  BluOsCommandsDisabledError,
  assertCommandRequest,
  describeCommandRequest,
  type BluOsCommandMode,
} from '../src/shared/bluos/bluosCommandClient';
import { planBluOsCommand, type BluOsCommand, type BluOsCommandPlan, type BluOsCommandRequest } from '../src/shared/bluos/bluosCommands';
import { BluOsHttpError, BluOsRequestRefusedError, BluOsTimeoutError } from '../src/shared/bluos/bluosHttp';
import { parseStatus } from '../src/shared/bluos/bluosStatus';
import { createLogger } from '../src/shared/logging/logger';
import { DOC_STATUS_QUEUE_PAUSED, DOC_STATUS_RADIO_ACTIONS, withElement } from './bluosFixtures';

const log = createLogger('Test', 'BluOS', 'Commands');
const PLAYING_QUEUE = parseStatus(withElement(DOC_STATUS_QUEUE_PAUSED, 'state', 'play'));

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A stand-in player on localhost recording every request it receives. */
async function withPlayer(
  handler: Handler,
  mode: BluOsCommandMode,
  run: (client: BluOsCommandClient, requests: string[]) => Promise<void>,
  requestTimeoutMs = 2_000,
): Promise<void> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(new BluOsCommandClient({ host: '127.0.0.1', port, mode, requestTimeoutMs, log }), requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const answer =
  (body: string): Handler =>
  (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(body);
  };

function planned(command: BluOsCommand, extra: { replace?: boolean; status?: ReturnType<typeof parseStatus> } = {}): BluOsCommandPlan {
  return planBluOsCommand(command, {
    status: extra.status ?? PLAYING_QUEUE,
    allowSessionReplacement: extra.replace ?? false,
  });
}

function manual(path: string, params: Record<string, string> = {}, origin: BluOsCommandRequest['origin'] = 'api'): BluOsCommandPlan {
  return { outcome: 'send', command: { kind: 'stop' }, request: { path, params, origin }, replacesSession: false, notes: [] };
}

test('bluos command client: disabled by default — nothing reaches the player', async () => {
  await withPlayer(answer('<state>pause</state>'), 'disabled', async (client, requests) => {
    assert.equal(client.mode, 'disabled');
    await assert.rejects(client.execute(planned({ kind: 'pause' })), BluOsCommandsDisabledError);
    await assert.rejects(client.execute(planned({ kind: 'volume', percent: 10 })), BluOsCommandsDisabledError);
    assert.deepEqual(requests, []);
  });
  assert.equal(new BluOsCommandClient({ host: '192.0.2.10' }).mode, 'disabled');
  assert.throws(() => new BluOsCommandClient({ host: '192.0.2.10', mode: 'yes' as never }), RangeError);
});

test('bluos command client: a dry run returns the exact request and sends nothing', async () => {
  await withPlayer(answer('<state>pause</state>'), 'dry-run', async (client, requests) => {
    const pause = await client.execute(planned({ kind: 'pause' }));
    assert.deepEqual(pause.outcome === 'dry-run' && pause.url, '/Pause');
    const volume = await client.execute(planned({ kind: 'volumeStep', deltaPercent: 3 }));
    assert.deepEqual(volume.outcome === 'dry-run' && volume.url, '/Volume?level=7');
    assert.deepEqual(requests, []);
  });
});

test('bluos command client: plans with nothing to send are skipped in every mode', async () => {
  for (const mode of ['disabled', 'dry-run', 'live'] as const) {
    await withPlayer(answer(''), mode, async (client, requests) => {
      const noop = await client.execute(planned({ kind: 'resume' }));
      const refused = await client.execute(planned({ kind: 'preset', id: 1 }));
      assert.equal(noop.outcome, 'skipped');
      assert.equal(refused.outcome, 'skipped');
      assert.deepEqual(requests, []);
    });
  }
});

test('bluos command client: live mode sends each command exactly as planned', async () => {
  const replies: Record<string, string> = {
    '/Pause': '<state>pause</state>',
    '/Play': '<state>play</state>',
    '/Stop': '<state>stop</state>',
    '/Skip': '<id>21</id>',
    '/Back': '<id>19</id>',
    '/Shuffle': '<playlist name="Q" modified="0" length="160" shuffle="1" id="1051"/>',
    '/Repeat': '<playlist length="60" id="1764" repeat="1"/>',
    '/Volume': '<volume db="-49.9" mute="0" offsetDb="0" etag="e">15</volume>',
    '/Preset': '<state>stream</state>',
    '/Action': '<skip/>',
  };
  const handler: Handler = (req, res) => answer(replies[new URL(req.url ?? '/', 'http://x').pathname] ?? '<error/>')(req, res);
  await withPlayer(handler, 'live', async (client, requests) => {
    const radio = parseStatus(DOC_STATUS_RADIO_ACTIONS);
    const plans: BluOsCommandPlan[] = [
      planned({ kind: 'pause' }),
      planned({ kind: 'resume' }, { status: parseStatus(DOC_STATUS_QUEUE_PAUSED) }),
      planned({ kind: 'stop' }),
      planned({ kind: 'next' }),
      planned({ kind: 'previous' }),
      planned({ kind: 'seek', seconds: 55 }),
      planned({ kind: 'shuffle', enabled: true }),
      planned({ kind: 'repeat', mode: 'track' }),
      planned({ kind: 'volume', percent: 15 }),
      planned({ kind: 'mute', muted: true }),
      planned({ kind: 'preset', id: 4 }, { replace: true }),
      planned({ kind: 'playUrl', url: 'http://192.0.2.20:7090/zone/1/stream.flac' }, { replace: true }),
      planned({ kind: 'next' }, { status: radio }),
    ];
    const results = [];
    for (const plan of plans) results.push(await client.execute(plan));
    assert.deepEqual(requests, [
      'GET /Pause',
      'GET /Play',
      'GET /Stop',
      'GET /Skip',
      'GET /Back',
      'GET /Play?seek=55',
      'GET /Shuffle?state=1',
      'GET /Repeat?state=1',
      'GET /Volume?level=15',
      'GET /Volume?mute=1',
      'GET /Preset?id=4',
      'GET /Play?url=http%3A%2F%2F192.0.2.20%3A7090%2Fzone%2F1%2Fstream.flac',
      'GET /Action?service=Slacker&skip=4799148',
    ]);
    const first = results[0];
    assert.ok(first?.outcome === 'sent');
    assert.equal(first.reply.root?.name, 'state');
    assert.equal(first.reply.root?.text, 'pause');
    const volume = results[8];
    assert.ok(volume?.outcome === 'sent' && volume.reply.root?.attributes.db === '-49.9');
  });
});

test('bluos command client: a reply that is not XML still counts as sent', async () => {
  await withPlayer(answer('OK'), 'live', async (client, requests) => {
    const result = await client.execute(planned({ kind: 'stop' }));
    assert.ok(result.outcome === 'sent' && result.reply.root === null && result.reply.xml === 'OK');
    assert.equal(requests.length, 1);
  });
});

test('bluos command client: refuses, before sending, anything outside its command list', async () => {
  const refused: BluOsCommandPlan[] = [
    manual('/Clear'),
    manual('/reboot', { yes: '1' }),
    manual('/Delete', { id: '1' }),
    manual('/AddSlave', { slave: '192.0.2.2', port: '11000' }),
    manual('/audiomodes', { bluetoothAutoplay: '3' }),
    manual('/Doorbell', { play: '1' }),
    manual('/Status'),
    manual('/Volume', { level: '101' }),
    manual('/Volume', { level: '-1' }),
    manual('/Volume', { level: '40', tell_slaves: '1' }),
    manual('/Volume', { db: '2' }),
    manual('/Volume', { abs_db: '-20' }),
    manual('/Volume', { mute: 'yes' }),
    manual('/Volume'),
    manual('/Pause', { toggle: '1' }),
    manual('/Play', { seek: '-3' }),
    manual('/Play', { seek: '1', id: '4' }),
    manual('/Play', { url: 'file:///etc/passwd' }),
    manual('/Play', { url: 'Capture%3Ahw' }),
    manual('/Play', { inputTypeIndex: 'arc-1' }), // inputs are not selected from sonn
    manual('/Play', { inputIndex: '1' }),
    manual('/Shuffle', { state: '2' }),
    manual('/Repeat', { state: '3' }),
    manual('/Preset', { id: '0' }),
    manual('/Preset', { id: '+1' }),
    manual('/constructor'),
    manual('constructor'),
    manual('/Action', { service: 'X', a: '1', b: '2', c: '3', d: '4' }, 'action'),
    manual('/Action', { service: 'X', skip: '1' }), // /Action only when handed out by the player
    manual('/Clear', { service: 'X', skip: '1' }, 'action'),
    manual('/Action', { skip: '1' }, 'action'),
    manual('/Action', { service: 'X', skip: '1\n' }, 'action'),
  ];
  await withPlayer(answer('<state>stop</state>'), 'live', async (client, requests) => {
    for (const plan of refused) {
      const label = plan.outcome === 'send' ? describeCommandRequest(plan.request) : '';
      await assert.rejects(client.execute(plan), BluOsRequestRefusedError, label);
    }
    assert.deepEqual(requests, []);
  });
  assert.doesNotThrow(() => assertCommandRequest({ path: '/Action', params: { service: 'X', skip: '1' }, origin: 'action' }));
});

test('bluos command client: commands go out one at a time, in order', async () => {
  const pending: Array<() => void> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const handler: Handler = (_req, res) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    pending.push(() => {
      inFlight -= 1;
      answer('<state>x</state>')(_req, res);
    });
  };
  await withPlayer(handler, 'live', async (client, requests) => {
    const all = Promise.all([
      client.execute(planned({ kind: 'volume', percent: 10 })),
      client.execute(planned({ kind: 'volume', percent: 11 })),
      client.execute(planned({ kind: 'volume', percent: 12 })),
    ]);
    while (requests.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pending.shift()?.();
    }
    pending.shift()?.();
    await all;
    assert.equal(maxInFlight, 1);
    assert.deepEqual(requests, ['GET /Volume?level=10', 'GET /Volume?level=11', 'GET /Volume?level=12']);
  });
});

test('bluos command client: a command that times out is not retried, and the next one still goes', async () => {
  let first = true;
  const handler: Handler = (req, res) => {
    if (first) {
      first = false;
      return; // never answers
    }
    answer('<state>pause</state>')(req, res);
  };
  await withPlayer(
    handler,
    'live',
    async (client, requests) => {
      await assert.rejects(client.execute(planned({ kind: 'next' })), BluOsTimeoutError);
      const after = await client.execute(planned({ kind: 'pause' }));
      assert.equal(after.outcome, 'sent');
      assert.deepEqual(requests, ['GET /Skip', 'GET /Pause'], 'the skip was sent once');
    },
    150,
  );
});

test('bluos command client: an HTTP error and a redirect are failures, and the redirect is not followed', async () => {
  const handler: Handler = (req, res) => {
    if (req.url === '/Stop') {
      res.writeHead(500).end();
    } else if (req.url === '/Pause') {
      res.writeHead(302, { Location: '/Clear' }).end();
    } else {
      answer('<ok/>')(req, res);
    }
  };
  await withPlayer(handler, 'live', async (client, requests) => {
    await assert.rejects(client.execute(planned({ kind: 'stop' })), (err: unknown) => err instanceof BluOsHttpError && err.status === 500);
    await assert.rejects(client.execute(planned({ kind: 'pause' })));
    assert.deepEqual(requests, ['GET /Stop', 'GET /Pause']);
  });
});

test('bluos command client: a plan made by hand still meets the mode and the allow-list', async () => {
  await withPlayer(answer('<state>stop</state>'), 'disabled', async (client, requests) => {
    await assert.rejects(client.execute(manual('/Play')), BluOsCommandsDisabledError);
    assert.deepEqual(requests, []);
  });
  await withPlayer(answer('<state>play</state>'), 'live', async (client, requests) => {
    // /Play while stopped: the planner would refuse it, the client alone does not.
    const result = await client.execute(manual('/Play'));
    assert.ok(result.outcome === 'sent' && result.reply.root?.text === 'play');
    await assert.rejects(client.execute(manual('/Clear')), BluOsRequestRefusedError);
    await assert.rejects(client.execute(manual('/Volume', { level: '101' })), BluOsRequestRefusedError);
    assert.deepEqual(requests, ['GET /Play']);
  });
});

test('bluos command client: a URL to play is not written into logs', () => {
  const plan = planned({ kind: 'playUrl', url: 'http://192.0.2.20:7090/stream.flac?token=secret' }, { replace: true });
  assert.ok(plan.outcome === 'send');
  assert.equal(describeCommandRequest(plan.request), '/Play?url=<url>');
  assert.equal(describeCommandRequest({ path: '/Volume', params: { level: '20' }, origin: 'api' }), '/Volume?level=20');
});
