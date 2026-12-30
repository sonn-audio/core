import assert from 'node:assert/strict';
import { test } from './testHarness';
import { InputSignals } from '../src/application/inputs/inputSignals';

test('input signals: a player knows better than its sound, and only a change is told', () => {
  const told: unknown[] = [];
  const signals = new InputSignals((id, signal) => void told.push([id, signal]));
  assert.equal(signals.of('cd'), null);
  signals.tell('cd', 'sound', true);
  signals.tell('cd', 'sound', true);
  signals.tell('cd', 'player', false);
  signals.tell('cd', 'sound', null);
  signals.tell('cd', 'player', null);
  assert.deepEqual(told, [['cd', true], ['cd', false], ['cd', null]]);
});
