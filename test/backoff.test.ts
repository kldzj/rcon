import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { backoffDelay } from '../src/backoff';

const options = { initialDelay: 1000, maxDelay: 30_000, maxAttempts: Infinity };

test('doubles from initialDelay up to maxDelay', () => {
  const delays = [1, 2, 3, 4, 5, 6, 7].map((attempt) => backoffDelay(attempt, options, () => 0.5));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
});

test('jitter stays within ±20%', () => {
  for (const attempt of [1, 3, 10]) {
    const base = Math.min(options.maxDelay, options.initialDelay * 2 ** (attempt - 1));
    assert.equal(backoffDelay(attempt, options, () => 0), base * 0.8);
    const high = backoffDelay(attempt, options, () => 0.999999);
    assert.ok(high < base * 1.2 && high > base * 1.19, `${high} for base ${base}`);
  }
});

test('stays finite for very large attempt numbers', () => {
  assert.ok(Number.isFinite(backoffDelay(5000, options, () => 0.5)));
});
