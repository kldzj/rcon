import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { errorMonitor, getEventListeners, once } from 'node:events';
import type { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { connect, RconError } from '../src/index';
import type { Rcon, RconErrorCode } from '../src/index';
import { FakeProtocol } from './fake-protocol';
import { assertNoSecret, runNode, until } from './helpers';
import type { ConnectOverrides } from './helpers';

const password = 'hunter2-secret';
const base = { host: '127.0.0.1', port: 27015, password } as const;

async function open(fake = new FakeProtocol(), options: ConnectOverrides = {}): Promise<Rcon> {
  return connect({ ...base, protocol: fake, ...options });
}

function isRconError(code: RconErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

test('send resolves with the session\'s reply', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const reply = rcon.send('status');
  fake.session.reply('status', 'hostname: test');
  assert.equal(await reply, 'hostname: test');
  assert.deepEqual(fake.session.sent, ['status']);
  await rcon.close();
});

test('exposes state \'open\', host, port and the protocol\'s name; state is \'closed\' after close()', async () => {
  const rcon = await open();
  assert.equal(rcon.state, 'open');
  assert.equal(rcon.host, '127.0.0.1');
  assert.equal(rcon.port, 27015);
  assert.equal(rcon.protocol, 'fake');
  await rcon.close();
  assert.equal(rcon.state, 'closed');
});

test('20 concurrent sends with maxInFlight 3 never exceed 3 in flight and each gets its own reply', async () => {
  const fake = new FakeProtocol({ maxInFlight: 3 });
  const rcon = await open(fake);
  const commands = Array.from({ length: 20 }, (_, i) => `cmd ${i}`);
  const replies = Promise.all(commands.map((command) => rcon.send(command)));
  const session = fake.session;
  for (let answered = 0; answered < commands.length; answered++) {
    await until(() => session.pending.length > 0);
    assert.ok(session.pending.length <= 3, `${session.pending.length} in flight`);
    const newest = session.pending.at(-1)!; // answer out of order
    session.reply(newest, `reply to ${newest}`);
  }
  assert.deepEqual(await replies, commands.map((command) => `reply to ${command}`));
  assert.equal(session.peakInFlight, 3);
  assert.equal(session.sent.length, 20);
  await rcon.close();
});

test('timeout counts from send(), including queue time: a command queued behind a hanging one rejects with code timeout after its own timeout', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const hanging = assert.rejects(rcon.send('hang', { timeout: 5_000 }), isRconError('closed'));
  const started = performance.now();
  await assert.rejects(rcon.send('queued', { timeout: 100 }), isRconError('timeout'));
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 95 && elapsed < 1_000, `rejected after ${elapsed} ms`);
  assert.deepEqual(fake.session.sent, ['hang']);
  await rcon.close();
  await hanging;
});

test('a timed-out in-flight command\'s signal aborts with an RconError of code timeout', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake, { timeout: 30 });
  await assert.rejects(rcon.send('slow'), isRconError('timeout'));
  const [aborted] = fake.session.aborted;
  assert.equal(aborted?.command, 'slow');
  isRconError('timeout')(aborted?.reason);
  // The slot is free again: the next command is sent and answered.
  const next = rcon.send('next');
  await until(() => fake.session.pending.includes('next'));
  fake.session.reply('next', 'ok');
  assert.equal(await next, 'ok');
  await rcon.close();
});

test('send({ signal }) rejects with signal.reason, before sending if already aborted, and aborts the session\'s signal if in flight', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);

  const early = new Error('aborted before send');
  await assert.rejects(rcon.send('never', { signal: AbortSignal.abort(early) }), (error) => error === early);
  assert.deepEqual(fake.session.sent, []);

  const controller = new AbortController();
  const inFlight = rcon.send('in flight', { signal: controller.signal });
  const queued = rcon.send('queued', { signal: controller.signal });
  assert.deepEqual(fake.session.sent, ['in flight']);
  const reason = new Error('changed my mind');
  controller.abort(reason);
  await assert.rejects(inFlight, (error) => error === reason);
  await assert.rejects(queued, (error) => error === reason);
  assert.deepEqual(fake.session.aborted, [{ command: 'in flight', reason }]);
  assert.deepEqual(fake.session.sent, ['in flight'], 'the queued command was never sent');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const kept = new AbortController();
  const answered = rcon.send('answered', { signal: kept.signal });
  await until(() => fake.session.pending.includes('answered'));
  fake.session.reply('answered', 'ok');
  assert.equal(await answered, 'ok');
  assert.equal(getEventListeners(kept.signal, 'abort').length, 0, 'the listener is removed once the reply arrives');
  await rcon.close();
});

test('checkCommand\'s TypeError rejects send() before anything is queued', async () => {
  const fake = new FakeProtocol({
    maxInFlight: 1,
    checkCommand(command) {
      if (command.includes('\n')) throw new TypeError('A command can\'t contain a newline');
    },
  });
  const rcon = await open(fake);
  await assert.rejects(rcon.send('say hi\nquit'), { name: 'TypeError', message: 'A command can\'t contain a newline' });
  assert.deepEqual(fake.session.sent, []);
  const next = rcon.send('status');
  assert.deepEqual(fake.session.sent, ['status'], 'nothing was queued ahead of the next command');
  fake.session.reply('status', 'ok');
  assert.equal(await next, 'ok');
  await rcon.close();
});

test('checkPassword and checkCommand get the connection\'s encoding, and checkCommand its password', async () => {
  for (const encoding of [undefined, 'utf8', 'latin1'] as const) {
    const calls: string[] = [];
    const fake = new FakeProtocol({
      checkPassword: (value, used) => calls.push(`password ${value === password} ${used}`),
      checkCommand: (command, used, value) => calls.push(`command ${command} ${used} ${value === password}`),
    });
    const rcon = await open(fake, encoding === undefined ? {} : { encoding });
    const reply = rcon.send('status');
    fake.session.reply('status', 'ok');
    await reply;
    const expected = encoding ?? 'utf8';
    assert.deepEqual(calls, [`password true ${expected}`, `command status ${expected} true`]);
    await rcon.close();
  }
});

test('encoding latin1 rejects a password or command with a character above U+00FF, before the protocol\'s checks', async () => {
  const checked: string[] = [];
  const fake = new FakeProtocol({
    checkPassword: () => checked.push('password'),
    checkCommand: (command) => checked.push(`command ${command}`),
  });
  const secret = 'pass€word';
  const namesLatin1 = (error: unknown) => {
    assert.ok(error instanceof TypeError, inspect(error));
    assert.match(error.message, /'latin1'/);
    assertNoSecret(error, secret);
    return true;
  };
  await assert.rejects(connect({ ...base, password: secret, protocol: fake, encoding: 'latin1' }), namesLatin1);
  assert.equal(fake.opened, 0);
  assert.deepEqual(checked, []);

  const rcon = await open(fake, { encoding: 'latin1' });
  checked.length = 0;
  await assert.rejects(rcon.send('say 5 €'), namesLatin1);
  await assert.rejects(rcon.send('say 😀'), namesLatin1);
  assert.deepEqual(checked, [], 'the protocol\'s check ran first');
  assert.deepEqual(fake.session.sent, []);
  // Latin-1's own characters, up to U+00FF, are fine.
  const reply = rcon.send('say é ÿ');
  fake.session.reply('say é ÿ', 'ok');
  assert.equal(await reply, 'ok');
  await rcon.close();

  // UTF-8 carries every character.
  const other = new FakeProtocol();
  const utf8 = await open(other, { password: secret });
  const euro = utf8.send('say 5 € 😀');
  other.session.reply('say 5 € 😀', 'ok');
  assert.equal(await euro, 'ok');
  await utf8.close();
});

test('send() argument errors are TypeErrors', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const bad: [string, () => Promise<string>][] = [
    ['a command that is not a string', () => rcon.send(42 as never)],
    ['options that are not an object', () => rcon.send('status', 'fast' as never)],
    ['timeout: 0', () => rcon.send('status', { timeout: 0 })],
    ['timeout: NaN', () => rcon.send('status', { timeout: Number.NaN })],
    ['timeout: Infinity', () => rcon.send('status', { timeout: Infinity })],
    ['a signal that is not an AbortSignal', () => rcon.send('status', { signal: {} as never })],
  ];
  for (const [name, call] of bad) await assert.rejects(call(), TypeError, name);
  assert.deepEqual(fake.session.sent, []);
  await rcon.close();
});

test('close() rejects queued and in-flight commands with code closed, closes the session, emits close(undefined) once, and resolves', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake);
  const closes: unknown[] = [];
  rcon.on('close', (error) => closes.push(error));
  const inFlight = assert.rejects(rcon.send('in flight'), isRconError('closed'));
  const queued = assert.rejects(rcon.send('queued'), isRconError('closed'));
  await rcon.close();
  await inFlight;
  await queued;
  assert.equal(fake.session.closed, true);
  assert.deepEqual(closes, [undefined]);
  assert.equal(fake.session.aborted.length, 1);
  isRconError('closed')(fake.session.aborted[0]?.reason);
  assert.deepEqual(fake.session.sent, ['in flight']);
});

test('close() stops waiting after connectTimeout when the protocol\'s close() never settles', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake, { connectTimeout: 50 });
  fake.session.close = () => new Promise<void>(() => {});
  const closes: unknown[] = [];
  rcon.on('close', (error) => closes.push(error));
  const started = performance.now();
  let deadline: NodeJS.Timeout | undefined;
  await Promise.race([
    rcon.close(),
    new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('close() still pending after 1 s')), 1_000);
    }),
  ]).finally(() => clearTimeout(deadline));
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 45, `close() resolved after ${elapsed} ms, before connectTimeout`);
  assert.equal(rcon.state, 'closed');
  assert.deepEqual(closes, [undefined]);
});

test('close() resolves when the protocol\'s close() rejects, and leaves no timer behind', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  fake.session.close = () => Promise.reject(new Error('the socket was already gone'));
  const closes: unknown[] = [];
  rcon.on('close', (error) => closes.push(error));
  await rcon.close();
  assert.equal(rcon.state, 'closed');
  assert.deepEqual(closes, [undefined]);
  assert.equal(timers(), before);
});

test('close() is idempotent: two concurrent calls resolve, one close event', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  let closes = 0;
  rcon.on('close', () => closes++);
  const first = rcon.close();
  const second = rcon.close();
  assert.equal(first, second);
  await Promise.all([first, second]);
  await rcon.close();
  assert.equal(closes, 1);
  assert.equal(fake.sessions.length, 1);
});

test('send after close rejects with code closed', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  await rcon.close();
  await assert.rejects(rcon.send('status'), isRconError('closed'));
  assert.deepEqual(fake.session.sent, []);
});

test('await using closes the connection', async () => {
  const fake = new FakeProtocol();
  let outside: Rcon | undefined;
  {
    await using rcon = await open(fake);
    outside = rcon;
    assert.equal(rcon.state, 'open');
  }
  assert.equal(outside.state, 'closed');
  assert.equal(fake.session.closed, true);
});

test('message events carry what the session reports', async () => {
  const fake = new FakeProtocol();
  const rcon = await open(fake);
  const messages: unknown[] = [];
  rcon.on('message', (message) => messages.push(message));
  fake.session.message('[Chat] hi', 'Chat');
  fake.session.message('a log line');
  assert.deepEqual(messages, [{ text: '[Chat] hi', type: 'Chat' }, { text: 'a log line' }]);
  await rcon.close();
  fake.session.message('after close');
  assert.equal(messages.length, 2);
});

test('the password is not reachable through the connection object', async () => {
  const rcon = await open();
  assert.ok(!inspect(rcon, { depth: Infinity, showHidden: true }).includes(password));
  await rcon.close();
});

/**
 * Records, by name, every event the connection emits: each of RconEvents', and 'error', whether it would come through
 * emit() (which also calls errorMonitor listeners) or not.
 */
function recordEvents(rcon: Rcon): string[] {
  const names: string[] = [];
  const emitter = rcon as EventEmitter;
  for (const name of ['message', 'disconnect', 'reconnectFailed', 'reconnect', 'close', 'error']) {
    emitter.on(name, () => names.push(name));
  }
  emitter.on(errorMonitor, () => names.push('errorMonitor'));
  return names;
}

test('no \'error\' event is ever emitted', async () => {
  const fake = new FakeProtocol({
    maxInFlight: 2,
    checkCommand(command) {
      if (command === 'bad') throw new TypeError('bad command');
    },
  });
  fake.opens = ['ok', { fail: 'refused' }, { fail: 'timeout' }];
  const rcon = await open(fake, { timeout: 20, reconnect: { initialDelay: 1, maxDelay: 2, maxAttempts: 2 } });
  const names = recordEvents(rcon);

  await assert.rejects(rcon.send('times out'), isRconError('timeout'));
  const failing = rcon.send('fails');
  fake.session.fail('fails', 'protocol');
  await assert.rejects(failing, isRconError('protocol'));
  await assert.rejects(rcon.send('aborted', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(rcon.send('bad'), TypeError);

  const closed = once(rcon, 'close');
  const inFlight = assert.rejects(rcon.send('in flight', { timeout: 5_000 }), isRconError('closed'));
  fake.session.dropNow('closed');
  const queued = assert.rejects(rcon.send('queued', { timeout: 5_000 }), isRconError('closed'));
  const [reason] = await closed;
  isRconError('timeout')(reason);
  await inFlight;
  await queued;
  await rcon.close();

  assert.deepEqual(names, ['disconnect', 'reconnectFailed', 'close']);

  // A rejected password mid-session, and a connect() that fails.
  const auth = new FakeProtocol();
  const second = await open(auth);
  const secondNames = recordEvents(second);
  const authClosed = once(second, 'close');
  auth.session.dropNow('auth');
  await authClosed;
  assert.deepEqual(secondNames, ['disconnect', 'close']);
  const refused = new FakeProtocol();
  refused.opens = [{ fail: 'refused' }];
  await assert.rejects(open(refused), isRconError('refused'));
});

test("no 'error' event either with EventEmitter.captureRejections set process-wide: a listener's rejected promise stays unhandled, as without it", async () => {
  // In a child process: the rejection is meant to go unhandled, which would fail this test's own process.
  const result = await runNode(
    `
    const { EventEmitter } = require('node:events');
    const { connect } = require(${JSON.stringify(join(__dirname, '../src/index.js'))});
    const { FakeProtocol } = require(${JSON.stringify(join(__dirname, 'fake-protocol.js'))});
    const seen = [];
    process.on('unhandledRejection', (reason) => seen.push('unhandledRejection: ' + reason.message));
    process.on('uncaughtException', (error) => seen.push('uncaughtException: ' + error.message));
    (async () => {
      for (const capture of [false, true]) {
        EventEmitter.captureRejections = capture;
        const fake = new FakeProtocol();
        const rcon = await connect({ host: '127.0.0.1', port: 27015, password: 'x', protocol: fake });
        rcon.on('error', (error) => seen.push('error event: ' + error.message));
        rcon.on('message', async ({ text }) => {
          throw new Error('the listener failed on ' + text);
        });
        fake.session.message('captureRejections ' + capture);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await rcon.close();
      }
      console.log(JSON.stringify(seen));
    })();
    `,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    'unhandledRejection: the listener failed on captureRejections false',
    'unhandledRejection: the listener failed on captureRejections true',
  ]);
});

test("no 'error' event from emit() called from outside either, with EventEmitter.captureRejections set process-wide: the listener's rejected promise stays unhandled", async () => {
  // The connection's own events don't go through emit(); someone else's emit() does, and Node then hands a rejected
  // listener promise to the connection's captureRejectionSymbol method, or else emits 'error'. In a child process, as
  // the rejection is meant to go unhandled.
  const result = await runNode(
    `
    const { EventEmitter } = require('node:events');
    const { connect } = require(${JSON.stringify(join(__dirname, '../src/index.js'))});
    const { FakeProtocol } = require(${JSON.stringify(join(__dirname, 'fake-protocol.js'))});
    const seen = [];
    process.on('unhandledRejection', (reason) => seen.push('unhandledRejection: ' + reason.message));
    process.on('uncaughtException', (error) => seen.push('uncaughtException: ' + error.message));
    EventEmitter.captureRejections = true;
    (async () => {
      const rcon = await connect({ host: '127.0.0.1', port: 27015, password: 'x', protocol: new FakeProtocol() });
      rcon.on('error', (error) => seen.push('error event: ' + error.message));
      rcon.on('message', async ({ text }) => {
        throw new Error('the listener failed on ' + text);
      });
      rcon.emit('message', { text: 'an outside emit()' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await rcon.close();
      console.log(JSON.stringify(seen));
    })();
    `,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['unhandledRejection: the listener failed on an outside emit()']);
});

test("a throwing listener stops neither the listeners after it, which run in order with the connection as this, nor what the connection was doing; its error is thrown again as uncaught", async () => {
  // In a child process: the listener's error is meant to be uncaught, which would fail this test's own process.
  const result = await runNode(
    `
    const { connect } = require(${JSON.stringify(join(__dirname, '../src/index.js'))});
    const { FakeProtocol } = require(${JSON.stringify(join(__dirname, 'fake-protocol.js'))});
    const thrown = [];
    process.on('uncaughtException', (error) => thrown.push(error.message));
    (async () => {
      const fake = new FakeProtocol();
      const rcon = await connect({
        host: '127.0.0.1', port: 27015, password: 'x', protocol: fake, reconnect: { initialDelay: 1, maxDelay: 1 },
      });
      const calls = [];
      rcon.on('message', function ({ text }) {
        calls.push('first ' + text + (this === rcon ? '' : ' (wrong this)'));
        throw new Error('first failed on ' + text);
      });
      rcon.once('message', ({ text }) => calls.push('once ' + text));
      rcon.on('message', function ({ text }) {
        calls.push('third ' + text + (this === rcon ? '' : ' (wrong this)'));
      });
      rcon.prependListener('message', ({ text }) => calls.push('prepended ' + text));
      fake.session.message('a');
      fake.session.message('b');
      const messageListeners = rcon.listenerCount('message');

      // A throwing disconnect listener: the next one still runs, and the connection still logs in again.
      rcon.on('disconnect', () => {
        throw new Error('disconnect listener failed');
      });
      rcon.once('disconnect', (error) => calls.push('disconnect ' + error.code));
      const reconnected = new Promise((resolve) => rcon.once('reconnect', resolve));
      fake.session.dropNow('closed');
      await reconnected;
      await new Promise((resolve) => setTimeout(resolve, 10));
      console.log(JSON.stringify({ calls, thrown, messageListeners, state: rcon.state }));
      await rcon.close();
    })();
    `,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    calls: ['prepended a', 'first a', 'once a', 'third a', 'prepended b', 'first b', 'third b', 'disconnect closed'],
    thrown: ['first failed on a', 'first failed on b', 'disconnect listener failed'],
    messageListeners: 3,
    state: 'open',
  });
});

test('the process exits at once after close', async () => {
  const fakePath = join(__dirname, 'fake-protocol.js');
  const started = Date.now();
  const result = await runNode(
    `
    const { connect } = require('@kldzj/rcon');
    const { FakeProtocol } = require(${JSON.stringify(fakePath)});
    (async () => {
      const fake = new FakeProtocol({ maxInFlight: 1 });
      const rcon = await connect({ host: '127.0.0.1', port: 27015, password: 'x', protocol: fake, timeout: 60000 });
      const reply = rcon.send('status');
      fake.session.reply('status', 'pong');
      console.log(await reply);
      // One command in flight and one queued, each with a 60 s timer, while close() runs.
      const pending = [rcon.send('waits'), rcon.send('queued')].map((p) => p.catch((error) => error.code));
      await rcon.close();
      console.log((await Promise.all(pending)).join(','));
      console.log('closed at', Date.now());
    })();
    `,
    15_000,
  );
  const exited = Date.now();
  assert.equal(result.signal, null, `killed; stderr: ${result.stderr}`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const [reply, codes, closedLine] = result.stdout.trim().split('\n');
  assert.equal(reply, 'pong');
  assert.equal(codes, 'closed,closed');
  const closedAt = Number(closedLine?.replace('closed at ', ''));
  assert.ok(closedAt >= started, result.stdout);
  assert.ok(exited - closedAt < 2_000, `the child lived ${exited - closedAt} ms after close()`);
});

test('re-entrant calls', async () => {
  const fake = new FakeProtocol({ maxInFlight: 1 });
  const rcon = await open(fake, { reconnect: { initialDelay: 5, maxDelay: 20 } });

  // send() inside a disconnect listener queues for the reconnect, then runs.
  let fromDisconnect: Promise<string> | undefined;
  rcon.once('disconnect', () => {
    assert.equal(rcon.state, 'reconnecting');
    fromDisconnect = rcon.send('from disconnect');
  });
  const reconnected = once(rcon, 'reconnect');
  fake.session.dropNow('closed');
  await reconnected;
  await until(() => fake.sessions.length === 2 && fake.session.pending.length === 1);
  fake.session.reply('from disconnect', 'ran after the reconnect');
  assert.equal(await fromDisconnect, 'ran after the reconnect');

  // close() inside a reconnect listener closes; a command queued while reconnecting is rejected, never sent.
  let queuedDuringReconnect: Promise<void> | undefined;
  rcon.once('disconnect', () => {
    queuedDuringReconnect = assert.rejects(rcon.send('queued'), isRconError('closed'));
  });
  let closing: Promise<void> | undefined;
  rcon.once('reconnect', () => {
    closing = rcon.close();
  });
  const closed = once(rcon, 'close');
  fake.session.dropNow('closed');
  const [reason] = await closed;
  assert.equal(reason, undefined);
  await closing;
  await queuedDuringReconnect;
  assert.equal(rcon.state, 'closed');
  assert.equal(fake.sessions.length, 3);
  assert.equal(fake.session.closed, true);
  assert.deepEqual(fake.session.sent, []);

  // send() inside a close listener rejects; close() inside a disconnect listener stops reconnecting.
  const other = new FakeProtocol();
  const second = await open(other, { reconnect: { initialDelay: 5, maxDelay: 20 } });
  let fromClose: Promise<void> | undefined;
  second.once('close', () => {
    fromClose = assert.rejects(second.send('too late'), isRconError('closed'));
  });
  let closingInDisconnect: Promise<void> | undefined;
  second.once('disconnect', () => {
    closingInDisconnect = second.close();
  });
  other.session.dropNow('closed');
  assert.equal(second.state, 'closed');
  await closingInDisconnect;
  await fromClose;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(other.opened, 1, 'no reconnect after close() in a disconnect listener');
});
