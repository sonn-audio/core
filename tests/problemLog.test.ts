import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ProblemLog, problemLog } from '../src/shared/logging/problemLog';
import { createLogger, logManager } from '../src/shared/logging/logger';
import { logBuffer } from '../src/shared/logging/logBuffer';

// The log starts at `none`, so a fresh installation writes nothing. What went wrong has to be
// kept all the same, or the admin screen has nothing to show the first time it is needed.

const quiet = { write: () => true } as unknown as NodeJS.WritableStream;

test('the same thing going wrong again is one problem with a count', () => {
  const log = new ProblemLog();
  log.record('warn', 'Output|AirPlay', 'device not reachable', { zoneId: 3 }, 'zoneId=3', 1000);
  log.record('warn', 'Output|AirPlay', 'device not reachable', { zoneId: 3 }, 'zoneId=3', 2000);
  log.record('warn', 'Output|AirPlay', 'device not reachable', { zoneId: 4 }, 'zoneId=4', 3000);
  const all = log.list();
  assert.equal(all.length, 2);
  assert.equal(all[0]!.zoneId, 4);
  assert.deepEqual(
    { count: all[1]!.count, firstAt: all[1]!.firstAt, at: all[1]!.at },
    { count: 2, firstAt: 1000, at: 2000 },
  );
});

test('problems are told per zone and since a moment', () => {
  const log = new ProblemLog();
  log.record('error', 'Audio|Engine', 'ffmpeg exited', { zoneId: '5' }, '', 1000);
  log.record('warn', 'Mqtt', 'broker refused', undefined, '', 5000);
  assert.deepEqual(log.list({ zoneId: 5 }).map((entry) => entry.message), ['ffmpeg exited']);
  assert.deepEqual(log.list({ since: 4000 }).map((entry) => entry.message), ['broker refused']);
  assert.equal(log.latestByZone(0).get(5)?.message, 'ffmpeg exited');
  assert.equal(log.latestByZone(2000).has(5), false);
});

test('only so many problems are remembered, the oldest go first', () => {
  const log = new ProblemLog();
  for (let index = 0; index < 260; index += 1) log.record('warn', 'Test', `problem ${index}`, undefined, '', index);
  const all = log.list();
  assert.equal(all.length, 200);
  assert.equal(all[0]!.message, 'problem 259');
  assert.equal(all[199]!.message, 'problem 60');
});

test('a warning is kept as a problem when the log level is none', () => {
  problemLog.clear();
  logManager.configure({ level: 'none', stdout: quiet, stderr: quiet });
  try {
    createLogger('Output', 'Cast').warn('connect failed', { zoneId: 2, err: new Error('timed out') });
    const [problem] = problemLog.list();
    assert.equal(problem?.scope, 'Output|Cast');
    assert.equal(problem?.zoneId, 2);
    assert.match(problem?.detail ?? '', /timed out/);
  } finally {
    logManager.configure({ level: 'info', stdout: process.stdout, stderr: process.stderr });
    problemLog.clear();
  }
});

test('the log keeps what the server did when nothing is written, and everything while someone reads along', () => {
  const lines: string[] = [];
  const unsubscribe = logBuffer.subscribe((entry) => lines.push(entry.line));
  const written: string[] = [];
  const console = { write: (chunk: string) => (written.push(chunk), true) } as unknown as NodeJS.WritableStream;
  logManager.configure({ level: 'none', stdout: console, stderr: console });
  try {
    const log = createLogger('Test', 'Kept');
    log.info('told');
    log.debug('noise');
    assert.equal(log.isEnabled('debug'), false);
    const release = logManager.watch();
    assert.equal(log.isEnabled('spam'), true);
    log.debug('noise for the reader');
    release();
    release();
    log.debug('noise again');
    assert.deepEqual(lines.map((line) => line.replace(/^.*\] /, '')), ['told', 'noise for the reader']);
    assert.deepEqual(written, []);
  } finally {
    unsubscribe();
    logManager.configure({ level: 'info', stdout: process.stdout, stderr: process.stderr });
    problemLog.clear();
  }
});
