import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RconError } from '../src/errors';

test('RconError has code, name and cause', () => {
  const cause = new Error('socket hang up');
  const err = new RconError('auth', 'x', { cause });
  assert.equal(err.code, 'auth');
  assert.equal(err.name, 'RconError');
  assert.equal(err.message, 'x');
  assert.equal(err.cause, cause);
  assert.ok(err instanceof Error);
  assert.ok(err instanceof RconError);
});

test('RconError rejects unknown codes', () => {
  assert.throws(() => new RconError('nope' as never, 'x'), TypeError);
});
