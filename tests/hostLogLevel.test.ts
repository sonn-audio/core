import assert from 'node:assert/strict';
import { test } from './testHarness';
import { LOG_LEVEL_ENV, effectiveLogLevel, hostLogLevel } from '../src/shared/logging/logger';

// A program that runs the server has only its output to go by, and a fresh installation writes
// nothing: the saved level starts at `none`. The variable is that program's way to be told.

function withHostLevel(value: string | undefined, fn: () => void): void {
  const previous = process.env[LOG_LEVEL_ENV];
  if (value === undefined) delete process.env[LOG_LEVEL_ENV];
  else process.env[LOG_LEVEL_ENV] = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env[LOG_LEVEL_ENV];
    else process.env[LOG_LEVEL_ENV] = previous;
  }
}

test('without the variable the saved log level is the level', () => {
  withHostLevel(undefined, () => {
    assert.equal(hostLogLevel(), null);
    assert.equal(effectiveLogLevel('none'), 'none');
    assert.equal(effectiveLogLevel('debug'), 'debug');
  });
});

test('a host that asks for info gets it on an installation that saved none', () => {
  withHostLevel(' Info ', () => {
    assert.equal(hostLogLevel(), 'info');
    assert.equal(effectiveLogLevel('none'), 'info');
    assert.equal(effectiveLogLevel('error'), 'info');
  });
});

test('the saved level still applies when it asks for more than the host', () => {
  withHostLevel('info', () => {
    assert.equal(effectiveLogLevel('debug'), 'debug');
    assert.equal(effectiveLogLevel('spam'), 'spam');
  });
});

test('a value that is not a level is ignored', () => {
  withHostLevel('verbose', () => {
    assert.equal(hostLogLevel(), null);
    assert.equal(effectiveLogLevel('none'), 'none');
  });
});
