import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { inspect } from 'node:util';
import { connect, RconError } from '../src/index';
import type { ProtocolContext, ProtocolSession, Rcon, RconErrorCode, ReconnectFailure } from '../src/index';
import { FakeProtocol } from './fake-protocol';
import { until } from './helpers';
import type { ConnectOverrides } from './helpers';

const base = { host: '127.0.0.1', port: 27015, password: 'hunter2-secret' } as const;
const fast = { initialDelay: 5, maxDelay: 20 };

async function open(fake: FakeProtocol, options: ConnectOverrides = {}): Promise<Rcon> {
  return connect({ ...base, protocol: fake, reconnect: fast, ...options });
}

function isRconError(code: RconErrorCode, cause?: unknown) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code);
    if (cause !== undefined) assert.equal(error.cause, cause);
    return true;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a drop rejects in-flight commands with code closed and never re-sends them', async () => {
  const fake = new FakeProtocol({ maxInFlight: 2 });
  const rcon = await open(fake);
  const first = fake.session;
  const reconnected = once(rcon, 'reconnect');
  const a = rcon.send('a');
  const b = rcon.send('b');
  const error = first.dropNow('closed');
  await assert.rejects(a, isRconError('closed', error));
  await assert.rejects(b, isRconError('closed', error));
  await reconnected;
  const c = rcon.send('c');
  fake.session.reply('c', 'C');
  assert.equal(await c, 'C');
  assert.deepEqual(fake.sent, ['a', 'b', 'c']);
  assert.deepEqual(fake.session.sent, ['c']);
  assert.deepEqual(first.aborted.map((entry) => entry.command), ['a', 'b']);
  // The session's signal aborts with closed, whose cause is the drop's error.
  for (const entry of first.aborted) isRconError('closed', error)(entry.reason);
  assert.equal(first.closed, true, 'the dropped session is closed');
  await rcon.close();
});

test('queued commands wait for the reconnect and then run', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const reconnected = once(rcon, 'reconnect');
  const inFlight = assert.rejects(rcon.send('a'), isRconError('closed'));
  const queued = rcon.send('b');
  fake.session.dropNow('closed');
  await inFlight;
  const whileReconnecting = rcon.send('c');
  assert.equal(rcon.state, 'reconnecting');
  await reconnected;
  await until(() => fake.sessions.length === 2 && fake.session.pending.length === 1);
  fake.session.reply('b', 'B');
  assert.equal(await queued, 'B');
  await until(() => fake.session.pending.length === 1);
  fake.session.reply('c', 'C');
  assert.equal(await whileReconnecting, 'C');
  assert.deepEqual(fake.sent, ['a', 'b', 'c']);
  await rcon.close();
});

test('events: disconnect(error) then reconnect; state is reconnecting in between and open after', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const events: unknown[][] = [];
  rcon.on('disconnect', (error) => events.push(['disconnect', error, rcon.state]));
  rcon.on('reconnect', () => events.push(['reconnect', rcon.state]));
  rcon.on('close', (error) => events.push(['close', error]));
  const reconnected = once(rcon, 'reconnect');
  const error = fake.session.dropNow('closed');
  assert.equal(rcon.state, 'reconnecting');
  await reconnected;
  assert.equal(rcon.state, 'open');
  assert.deepEqual(events, [
    ['disconnect', error, 'reconnecting'],
    ['reconnect', 'open'],
  ]);
  assert.equal(fake.opened, 2);
  await rcon.close();
});

test("events of a drop that ends the connection: state is already 'closed' when disconnect comes, and close follows, for code auth (even with { reconnect: true }), reconnect: false and drop() with { reconnect: false }", async () => {
  const drops: [string, ConnectOverrides, (fake: FakeProtocol) => RconError][] = [
    ['code auth', {}, (fake) => fake.session.dropNow('auth')],
    ['code auth with { reconnect: true }', {}, (fake) => fake.session.dropNow('auth', { reconnect: true })],
    ['reconnect: false', { reconnect: false }, (fake) => fake.session.dropNow('closed')],
    ['drop() with { reconnect: false }', {}, (fake) => fake.session.dropNow('protocol', { reconnect: false })],
  ];
  for (const [name, options, drop] of drops) {
    const fake = new FakeProtocol();
    const rcon = await open(fake, options);
    const events: unknown[][] = [];
    rcon.on('disconnect', (error) => events.push(['disconnect', error, rcon.state]));
    rcon.on('reconnectFailed', () => events.push(['reconnectFailed']));
    rcon.on('reconnect', () => events.push(['reconnect']));
    rcon.on('close', (error) => events.push(['close', error, rcon.state]));
    const closed = once(rcon, 'close');
    const error = drop(fake);
    await closed;
    await sleep(30);
    assert.deepEqual(
      events,
      [
        ['disconnect', error, 'closed'],
        ['close', error, 'closed'],
      ],
      name,
    );
    assert.equal(fake.opened, 1, name);
  }
});

test('reconnect: false closes on the first drop with close(error)', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake, { reconnect: false });
  const events: unknown[][] = [];
  rcon.on('disconnect', (error) => events.push(['disconnect', error]));
  rcon.on('close', (error) => events.push(['close', error]));
  const closed = once(rcon, 'close');
  const inFlight = rcon.send('a');
  const queued = rcon.send('b');
  const error = fake.session.dropNow('closed');
  assert.equal(rcon.state, 'closed');
  await assert.rejects(inFlight, isRconError('closed', error));
  await assert.rejects(queued, isRconError('closed', error));
  await closed;
  assert.deepEqual(events, [
    ['disconnect', error],
    ['close', error],
  ]);
  await rcon.close();
  await sleep(30);
  assert.equal(fake.opened, 1);
  assert.equal(events.length, 2);
});

test('a rejected password while reconnecting closes with code auth; queued commands reject with auth', async () => {
  const fake = new FakeProtocol();
  fake.opens = ['ok', { fail: 'auth' }];
  const rcon = await open(fake);
  const closed = once(rcon, 'close');
  fake.session.dropNow('closed');
  const queued = assert.rejects(rcon.send('queued'), isRconError('auth'));
  const [reason] = await closed;
  isRconError('auth')(reason);
  await queued;
  assert.equal(rcon.state, 'closed');
  await sleep(30);
  assert.equal(fake.opened, 2, 'a rejected password is never retried');
});

test('a drop with code auth (a mid-session password change) closes without reconnecting', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const events: unknown[][] = [];
  rcon.on('disconnect', (error) => events.push(['disconnect', error]));
  rcon.on('close', (error) => events.push(['close', error]));
  const closed = once(rcon, 'close');
  const rejected = rcon.send('the rejected command');
  const queued = rcon.send('queued');
  const error = fake.session.dropNow('auth');
  await assert.rejects(rejected, (e) => e === error);
  await assert.rejects(queued, (e) => e === error);
  // The session's signal aborts with the drop's own error, not closed.
  assert.deepEqual(fake.session.aborted, [{ command: 'the rejected command', reason: error }]);
  await closed;
  assert.deepEqual(events, [
    ['disconnect', error],
    ['close', error],
  ]);
  await sleep(30);
  assert.equal(fake.opened, 1);
  assert.deepEqual(fake.sent, ['the rejected command']);
});

test("a session's send() that rejects with auth, without drop(), ends the session: no other command reaches it, and the connection closes with auth without reconnecting", async () => {
  // A custom protocol that rejects a command for a password the server no longer takes, and forgets to call drop().
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnectFailed', (failure) => events.push(`reconnectFailed ${failure.attempt}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  rcon.on('close', (error) => events.push(`close ${error?.code}`));
  const closed = once(rcon, 'close');
  const rejected = rcon.send('the rejected command');
  const queued = rcon.send('queued');
  fake.session.fail('the rejected command', 'auth');
  await assert.rejects(rejected, isRconError('auth'));
  await assert.rejects(queued, isRconError('auth'));
  const [reason] = await closed;
  isRconError('auth')(reason);
  assert.equal(rcon.state, 'closed');
  await sleep(30);
  assert.deepEqual(fake.sent, ['the rejected command'], 'a command went out after the password was rejected');
  assert.equal(fake.opened, 1, 'a rejected password was tried again');
  assert.equal(fake.session.closed, true);
  assert.deepEqual(events, ['disconnect auth', 'close auth']);
});

/** Records the connection's lifecycle events as `name code`. */
function lifecycle(rcon: Rcon): string[] {
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnectFailed', ({ error }) => events.push(`reconnectFailed ${error.code}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  rcon.on('close', (error) => events.push(`close ${error?.code}`));
  return events;
}

test("drop() with { reconnect: false } ends the connection for good, as a rejected password does: no other login, close with its error; the commands sent fail with closed and that error as cause, those not sent yet with the error itself", async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const events = lifecycle(rcon);
  const closed = once(rcon, 'close');
  const sent = rcon.send('sent');
  const queued = rcon.send('queued');
  await until(() => fake.session.sent.length === 1);
  const error = fake.session.dropNow('protocol', { reconnect: false });
  await assert.rejects(sent, isRconError('closed', error));
  await assert.rejects(queued, (e) => e === error);
  assert.deepEqual(await closed, [error]);
  await sleep(100); // many times the backoff's waits
  assert.deepEqual(events, ['disconnect protocol', 'close protocol']);
  assert.equal(rcon.state, 'closed');
  assert.equal(fake.opened, 1);
  assert.deepEqual(fake.sent, ['sent']);
});

test('drop() with { reconnect: false } during a reconnect\'s login ends the reconnecting: no reconnectFailed, no other attempt, close with that error', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const events = lifecycle(rcon);
  const closed = once(rcon, 'close');
  fake.opens = ['hang'];
  fake.session.dropNow('closed');
  await until(() => fake.opened === 2);
  const waiting = rcon.send('waiting');
  const error = new RconError('protocol', 'the server speaks something else');
  fake.contexts[1]!.drop(error, { reconnect: false });
  assert.deepEqual(await closed, [error]);
  await assert.rejects(waiting, (e) => e === error);
  assert.equal(fake.signals[1]!.aborted, true, 'the login was cancelled');
  await sleep(100);
  assert.deepEqual(events, ['disconnect closed', 'close protocol']);
  assert.equal(fake.opened, 2);
});

test('any other drop reconnects as before, one with code protocol too; { reconnect: true } is the same as no options', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const events = lifecycle(rcon);
  for (const options of [undefined, {}, { reconnect: true }]) {
    const reconnected = once(rcon, 'reconnect');
    fake.session.dropNow('protocol', options);
    await reconnected;
  }
  assert.deepEqual(events, Array(3).fill(['disconnect protocol', 'reconnect']).flat());
  assert.equal(fake.opened, 4);
  await rcon.close();
});

test('a send() rejection with another code leaves the session as it is', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const disconnects: unknown[] = [];
  rcon.on('disconnect', (error) => disconnects.push(error));
  const failing = rcon.send('fails');
  const next = rcon.send('next');
  fake.session.fail('fails', 'protocol');
  await assert.rejects(failing, isRconError('protocol'));
  await until(() => fake.session.pending.length === 1);
  fake.session.reply('next', 'ran next');
  assert.equal(await next, 'ran next');
  assert.deepEqual(disconnects, []);
  assert.equal(fake.opened, 1);
  await rcon.close();
});

test('maxAttempts exhausted closes with the last error; queued commands reject with closed whose cause is that error', async () => {
  const fake = new FakeProtocol();
  fake.opens = ['ok', { fail: 'refused' }, { fail: 'timeout' }];
  const rcon = await open(fake, { reconnect: { ...fast, maxAttempts: 2 } });
  const closed = once(rcon, 'close');
  fake.session.dropNow('closed');
  let queuedError: unknown;
  const queued = rcon.send('queued').catch((error: unknown) => (queuedError = error));
  const [reason] = await closed;
  isRconError('timeout')(reason);
  await queued;
  isRconError('closed', reason)(queuedError);
  assert.equal(fake.opened, 3);
  assert.equal(rcon.state, 'closed');
  assert.deepEqual(fake.sent, []);
});

/** A FakeProtocol that notes when each open() began. */
class TimedFake extends FakeProtocol {
  readonly openedAt: number[] = [];

  override open(context: ProtocolContext, signal: AbortSignal): Promise<ProtocolSession> {
    this.openedAt.push(performance.now());
    return super.open(context, signal);
  }
}

test('every failed reconnect attempt emits reconnectFailed, with its number, its error and the delay before the next; the last of maxAttempts closes instead', async (t) => {
  t.mock.method(Math, 'random', () => 0.5); // no jitter: each delay is initialDelay doubled, up to maxDelay
  const fake = new TimedFake();
  fake.opens = ['ok', { fail: 'refused' }, { fail: 'timeout' }, { fail: 'refused' }, { fail: 'protocol' }];
  const rcon = await open(fake, { reconnect: { initialDelay: 10, maxDelay: 40, maxAttempts: 4 } });
  const events: string[] = [];
  const failures: { failure: ReconnectFailure; at: number; state: string }[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnectFailed', (failure) => {
    failures.push({ failure, at: performance.now(), state: rcon.state });
    events.push(`reconnectFailed ${failure.attempt} ${failure.error.code} ${failure.delay}`);
  });
  rcon.on('close', (error) => events.push(`close ${error?.code}`));
  const closed = once(rcon, 'close');
  fake.session.dropNow('closed');
  const [reason] = (await closed) as [RconError];
  assert.deepEqual(events, [
    'disconnect closed',
    'reconnectFailed 1 refused 20',
    'reconnectFailed 2 timeout 40',
    'reconnectFailed 3 refused 40',
    'close protocol',
  ]);
  isRconError('protocol')(reason);
  assert.equal(fake.opened, 5);
  for (const [i, { failure, at, state }] of failures.entries()) {
    // The error connect() would have rejected with: an RconError, with the attempt's own code and message.
    assert.ok(failure.error instanceof RconError);
    assert.equal(failure.error.message, `fake open failed with ${failure.error.code}`);
    assert.equal(state, 'reconnecting');
    // The next attempt began no sooner than the delay the event gave.
    const next = fake.openedAt[i + 2]!;
    assert.ok(next - at >= failure.delay - 1, `attempt ${i + 2} began ${next - at} ms after a delay of ${failure.delay}`);
  }
});

/** Waits until `condition()` holds, by setImmediate, so it works while setTimeout is mocked; up to `turns` turns. */
async function untilImmediate(condition: () => boolean, turns = 10_000): Promise<void> {
  for (let turn = 0; !condition(); turn++) {
    if (turn === turns) throw new Error(`still false after ${turns} turns: ${condition.toString()}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Fake timers and a fake clock for the connection: setTimeout, Date and performance.now() move together with
 * `t.mock.timers.tick()`. No jitter: each wait is initialDelay doubled, up to maxDelay.
 */
function fakeClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  t.mock.method(Math, 'random', () => 0.5);
}

/**
 * Drops the session and checks each wait before the next attempt, to the millisecond: none comes a millisecond before
 * it, and one comes at it. `waits` has one wait per attempt, as the protocol's `opens` script them; the last logs in.
 */
async function dropAndWait(t: TestContext, fake: FakeProtocol, rcon: Rcon, waits: number[]): Promise<void> {
  const opened = fake.opened;
  fake.session.dropNow('closed');
  for (const wait of waits) {
    const before = fake.opened;
    t.mock.timers.tick(wait - 1);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.opened, before, `an attempt came before ${wait} ms`);
    t.mock.timers.tick(1);
    await untilImmediate(() => fake.opened === before + 1);
  }
  await untilImmediate(() => rcon.state === 'open');
  assert.equal(fake.opened, opened + waits.length);
}

test('a server that takes the login and drops at once is tried less and less often: the waits go on growing from one reconnect to the next; attempts still count from 1 at each drop', async (t) => {
  fakeClock(t);
  const fake = new FakeProtocol();
  const rcon = await open(fake, { reconnect: { initialDelay: 100, maxDelay: 1_000, maxAttempts: 1 } });
  const failures: ReconnectFailure[] = [];
  rcon.on('reconnectFailed', (failure) => failures.push(failure));
  // Each reconnect logs in, and the session drops at once: maxAttempts 1 still never closes the connection, as no
  // attempt failed.
  for (const wait of [100, 200, 400, 800, 1_000, 1_000]) await dropAndWait(t, fake, rcon, [wait]);
  assert.deepEqual(failures, []);
  assert.equal(rcon.state, 'open');
  await rcon.close();

  // An attempt that fails after a short session: attempt 1 of this drop, and the wait after it goes on growing.
  const failing = new FakeProtocol();
  const second = await open(failing, { reconnect: { initialDelay: 100, maxDelay: 1_000 } });
  const secondFailures: ReconnectFailure[] = [];
  second.on('reconnectFailed', (failure) => secondFailures.push(failure));
  await dropAndWait(t, failing, second, [100]);
  failing.opens = [{ fail: 'refused' }];
  await dropAndWait(t, failing, second, [200, 400]);
  assert.deepEqual(
    secondFailures.map(({ attempt, delay }) => ({ attempt, delay })),
    [{ attempt: 1, delay: 400 }],
  );
  await second.close();
});

test('a session that stayed up for maxDelay starts the backoff afresh at initialDelay; one shorter by a millisecond goes on where it was', async (t) => {
  fakeClock(t);
  const fake = new FakeProtocol();
  const rcon = await open(fake, { reconnect: { initialDelay: 100, maxDelay: 1_000 } });
  for (const wait of [100, 200, 400]) await dropAndWait(t, fake, rcon, [wait]);
  t.mock.timers.tick(999);
  await dropAndWait(t, fake, rcon, [800]);
  t.mock.timers.tick(1_000);
  await dropAndWait(t, fake, rcon, [100]);
  await dropAndWait(t, fake, rcon, [200]);
  // The first session, from connect(), counts the same way.
  const fresh = new FakeProtocol();
  const other = await open(fresh, { reconnect: { initialDelay: 100, maxDelay: 1_000 } });
  t.mock.timers.tick(5_000);
  await dropAndWait(t, fresh, other, [100]);
  await rcon.close();
  await other.close();
});

test('a rejected password while reconnecting emits no reconnectFailed: it closes with auth', async () => {
  const fake = new FakeProtocol();
  fake.opens = ['ok', { fail: 'refused' }, { fail: 'auth' }];
  const rcon = await open(fake);
  const events: string[] = [];
  rcon.on('reconnectFailed', (failure) => events.push(`reconnectFailed ${failure.attempt} ${failure.error.code}`));
  rcon.on('close', (error) => events.push(`close ${error?.code}`));
  const closed = once(rcon, 'close');
  fake.session.dropNow('closed');
  await closed;
  assert.deepEqual(events, ['reconnectFailed 1 refused', 'close auth']);
});

test('close() from a reconnectFailed listener stops reconnecting at once; queued commands fail with closed', async () => {
  const fake = new FakeProtocol();
  fake.opens = ['ok', { fail: 'refused' }, { fail: 'refused' }, 'ok'];
  const rcon = await open(fake, { reconnect: { initialDelay: 5, maxDelay: 5 } });
  const events: string[] = [];
  let closing: Promise<void> | undefined;
  rcon.on('reconnectFailed', (failure) => {
    events.push(`reconnectFailed ${failure.attempt}`);
    if (failure.attempt === 2) closing = rcon.close();
  });
  rcon.on('reconnect', () => events.push('reconnect'));
  rcon.on('close', (error) => events.push(`close ${String(error)}`));
  fake.session.dropNow('closed');
  const queued = assert.rejects(rcon.send('queued'), isRconError('closed'));
  await until(() => closing !== undefined);
  await closing;
  await queued;
  assert.equal(rcon.state, 'closed');
  await sleep(40);
  assert.deepEqual(events, ['reconnectFailed 1', 'reconnectFailed 2', 'close undefined']);
  assert.equal(fake.opened, 3, 'an attempt followed close()');
  assert.deepEqual(fake.sent, []);
});

test('close() during the backoff wait stops reconnecting and aborts a pending open()', async () => {
  // During the wait: close() returns at once and no open() follows.
  const waiting = new FakeProtocol();
  const slow = await open(waiting, { reconnect: { initialDelay: 1_000, maxDelay: 1_000 } });
  waiting.session.dropNow('closed');
  assert.equal(slow.state, 'reconnecting');
  const queued = assert.rejects(slow.send('queued'), isRconError('closed'));
  const started = performance.now();
  await slow.close();
  assert.ok(performance.now() - started < 500);
  await queued;
  assert.equal(slow.state, 'closed');
  assert.equal(waiting.opened, 1);

  // During open(): close() aborts its signal with code closed.
  const hanging = new FakeProtocol();
  hanging.opens = ['ok', 'hang'];
  const rcon = await open(hanging);
  const events: string[] = [];
  rcon.on('reconnect', () => events.push('reconnect'));
  rcon.on('close', (error) => events.push(`close ${String(error)}`));
  hanging.session.dropNow('closed');
  await until(() => hanging.opened === 2);
  await rcon.close();
  const signal = hanging.signals[1];
  assert.equal(signal?.aborted, true);
  isRconError('closed')(signal?.reason);
  assert.deepEqual(events, ['close undefined']);
  await sleep(40);
  assert.equal(hanging.opened, 2);
});

test('drop() from an old session after a reconnect is ignored', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const old = fake.session;
  const disconnects: unknown[] = [];
  rcon.on('disconnect', (error) => disconnects.push(error));
  const messages: unknown[] = [];
  rcon.on('message', (message) => messages.push(message));
  const reconnected = once(rcon, 'reconnect');
  const first = old.dropNow('closed');
  old.dropNow('refused'); // the first call wins
  await reconnected;
  assert.deepEqual(disconnects, [first]);

  old.dropNow('closed');
  old.dropNow('auth');
  old.message('from the old session');
  assert.equal(rcon.state, 'open');
  assert.deepEqual(disconnects, [first]);
  assert.deepEqual(messages, []);
  const reply = rcon.send('status');
  fake.session.reply('status', 'still connected');
  assert.equal(await reply, 'still connected');
  assert.equal(fake.opened, 2);
  await rcon.close();
});

test('50 drop/reconnect cycles leak nothing', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake, { reconnect: { initialDelay: 1, maxDelay: 1 } });
  const signal = new AbortController().signal; // an app-wide signal, passed to every send()
  rcon.on('message', () => {});
  const snapshot = () => ({
    resources: process.getActiveResourcesInfo().sort(),
    signalListeners: getEventListeners(signal, 'abort').length,
    listeners: rcon.eventNames().map((name) => [name, rcon.listenerCount(name)]),
  });
  const before = snapshot();
  for (let i = 0; i < 50; i++) {
    const reconnected = once(rcon, 'reconnect');
    const inFlight = assert.rejects(rcon.send(`a${i}`, { signal }), isRconError('closed'));
    const queued = rcon.send(`b${i}`, { signal });
    fake.session.dropNow('closed');
    await inFlight;
    await reconnected;
    await until(() => fake.session.pending.length === 1);
    fake.session.reply(`b${i}`, `B${i}`);
    assert.equal(await queued, `B${i}`);
  }
  await sleep(5);
  assert.deepEqual(snapshot(), before);
  assert.equal(fake.opened, 51);
  for (const session of fake.sessions.slice(0, -1)) assert.equal(session.closed, true);
  await rcon.close();
});
