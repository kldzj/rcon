import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { CLOCK_SLACK, QueryBudget, sharedBudget } from '../src/protocols/query-budget';

/** A budget on fake timers and a fake clock, which `t.mock.timers.tick()` moves together. */
function fakeBudget(t: TestContext, limit: number, span: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const state = { idle: 0 };
  const budget = new QueryBudget(limit, span, () => state.idle++, () => Date.now());
  const log: string[] = [];
  const take = (name: string, cost: number) => budget.take(cost, () => log.push(name));
  return { budget, log, take, state };
}

test('sends that fit go at once; the next one waits until enough sends are older than the span', (t) => {
  const { log, take } = fakeBudget(t, 3, 1_000);
  take('a', 1);
  t.mock.timers.tick(100);
  take('b', 2);
  assert.deepEqual(log, ['a', 'b']);
  take('c', 1);
  assert.deepEqual(log, ['a', 'b'], 'over the limit, so it waits');
  t.mock.timers.tick(899);
  assert.deepEqual(log, ['a', 'b']);
  t.mock.timers.tick(1); // `a` is now a full span old
  assert.deepEqual(log, ['a', 'b', 'c']);
});

test('a cost of 2 waits until both slots are free: a command never goes without its echo', (t) => {
  const { log, take } = fakeBudget(t, 3, 1_000);
  take('a', 1);
  t.mock.timers.tick(100);
  take('b', 1);
  t.mock.timers.tick(100);
  take('command and echo', 2); // one slot is free, but it needs two
  assert.deepEqual(log, ['a', 'b']);
  t.mock.timers.tick(799);
  assert.deepEqual(log, ['a', 'b']);
  t.mock.timers.tick(1);
  assert.deepEqual(log, ['a', 'b', 'command and echo']);
});

test('waiting takes go in order, and one that would fit waits behind them', (t) => {
  const { log, take } = fakeBudget(t, 2, 1_000);
  take('a', 2);
  take('b', 2);
  take('c', 1);
  assert.deepEqual(log, ['a']);
  t.mock.timers.tick(1_000);
  assert.deepEqual(log, ['a', 'b'], '`c` would fit beside `b` only if `b` took one slot');
  t.mock.timers.tick(1_000);
  assert.deepEqual(log, ['a', 'b', 'c']);
});

test('a cancelled take reserves nothing, and the next one goes when it would have; cancelling after it went does nothing', (t) => {
  const { log, take } = fakeBudget(t, 2, 1_000);
  const cancelA = take('a', 2);
  const cancelB = take('b', 2);
  take('c', 2);
  t.mock.timers.tick(500);
  cancelB();
  t.mock.timers.tick(500);
  assert.deepEqual(log, ['a', 'c'], '`c` took the slots `b` would have taken');
  cancelA(); // `a` went long ago: nothing to undo
  cancelB(); // twice is harmless
  take('d', 1);
  assert.deepEqual(log, ['a', 'c'], '`a` cancelled after it went still counts');
  t.mock.timers.tick(1_000);
  assert.deepEqual(log, ['a', 'c', 'd']);
});

test('a budget reports idle once its log is empty and nobody waits, and its timer never holds the process', (t) => {
  const { take, state } = fakeBudget(t, 2, 1_000);
  take('a', 1);
  t.mock.timers.tick(999);
  assert.equal(state.idle, 0);
  t.mock.timers.tick(1);
  assert.equal(state.idle, 1);

  take('b', 2);
  const cancel = take('c', 1);
  cancel();
  assert.equal(state.idle, 1, '`b` is still in the log');
  t.mock.timers.tick(1_000);
  assert.equal(state.idle, 2);
});

test('one shared budget per server and settings; a new one once the old one went idle', async () => {
  const window = 50;
  let sent = 0;
  /** The shared budget for these settings, after taking a slot from it, so that it goes idle later like any other. */
  const used = (key: string, limit: number, window: number) => {
    const shared = sharedBudget(key, limit, window);
    shared.take(1, () => sent++);
    return shared;
  };
  const budget = used('127.0.0.1:27015', 4, window);
  assert.equal(used('127.0.0.1:27015', 4, window), budget);
  assert.notEqual(used('127.0.0.1:27016', 4, window), budget, 'another port');
  assert.notEqual(used('127.0.0.1:27015', 5, window), budget, 'another limit');
  assert.notEqual(used('127.0.0.1:27015', 4, window + 1), budget, 'another window');
  assert.equal(sent, 5);
  // Kept while it remembers a send, past the window but within the slack: the server may still count it.
  await new Promise((resolve) => setTimeout(resolve, window + 100));
  assert.equal(sharedBudget('127.0.0.1:27015', 4, window), budget);
  // Gone once the sends are older than the window plus the slack, which ends about 1.9 s from here.
  await new Promise((resolve) => setTimeout(resolve, CLOCK_SLACK + 1_000));
  assert.notEqual(used('127.0.0.1:27015', 4, window), budget);
});
