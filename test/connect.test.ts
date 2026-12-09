import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { inspect } from 'node:util';
import { battleye, connect, goldsrc, quake3, RconError, source, webrcon } from '../src/index';
import type { ConnectOptions, ProtocolSession, RconErrorCode, RconProtocol } from '../src/index';
import { FakeProtocol } from './fake-protocol';
import { assertNoSecret, until } from './helpers';

const password = 'hunter2-secret';
const base = { host: '::1', port: 27015, password } as const;

function isRconError(code: RconErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

test('connect resolves after the protocol\'s open() and passes host, port, password and encoding (default utf8)', async () => {
  const fake = new FakeProtocol();
  let release!: () => void;
  fake.opens = [{ after: new Promise<void>((resolve) => (release = resolve)) }];
  let resolved = false;
  const connecting = connect({ ...base, protocol: fake }).then((rcon) => {
    resolved = true;
    return rcon;
  });
  await until(() => fake.opened === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(resolved, false, 'connect() resolved before open() did');
  release();
  const rcon = await connecting;
  assert.equal(rcon.state, 'open');
  const [context] = fake.contexts;
  assert.equal(context?.host, '::1');
  assert.equal(context?.port, 27015);
  assert.equal(context?.password, password);
  assert.equal(context?.encoding, 'utf8');
  await rcon.close();

  const latin1 = new FakeProtocol();
  const legacy = await connect({ ...base, protocol: latin1, encoding: 'latin1' });
  assert.equal(latin1.contexts[0]?.encoding, 'latin1');
  await legacy.close();
});

test('connect rejects with the open() error and does not retry', async () => {
  for (const code of ['refused', 'auth', 'protocol'] as const) {
    const fake = new FakeProtocol();
    fake.opens = [{ fail: code }];
    await assert.rejects(connect({ ...base, protocol: fake }), (error) => {
      isRconError(code)(error);
      assertNoSecret(error, password);
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fake.opened, 1, code);
  }
});

test('connectTimeout rejects with code timeout and aborts open()\'s signal', async () => {
  const fake = new FakeProtocol();
  fake.opens = ['hang'];
  const started = performance.now();
  await assert.rejects(connect({ ...base, protocol: fake, connectTimeout: 50 }), (error) => {
    isRconError('timeout')(error);
    assertNoSecret(error, password);
    return true;
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 45 && elapsed < 1_000, `rejected after ${elapsed} ms`);
  const [signal] = fake.signals;
  assert.equal(signal?.aborted, true);
  isRconError('timeout')(signal?.reason);
  assert.equal(fake.opened, 1);
});

test('connect({ signal }) rejects with signal.reason', async () => {
  const fake = new FakeProtocol();
  const early = new Error('cancelled before connecting');
  await assert.rejects(connect({ ...base, protocol: fake, signal: AbortSignal.abort(early) }), (error) => error === early);
  assert.equal(fake.opened, 0);

  fake.opens = ['hang'];
  const controller = new AbortController();
  const connecting = connect({ ...base, protocol: fake, signal: controller.signal });
  await until(() => fake.opened === 1);
  const reason = new Error('cancelled while connecting');
  controller.abort(reason);
  await assert.rejects(connecting, (error) => error === reason);
  assert.equal(fake.signals[0]?.reason, reason);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  // The signal only covers connecting: once connected, it is no longer listened to.
  const kept = new AbortController();
  const rcon = await connect({ ...base, protocol: fake, signal: kept.signal });
  assert.equal(getEventListeners(kept.signal, 'abort').length, 0);
  kept.abort();
  assert.equal(rcon.state, 'open');
  await rcon.close();
});

test('option errors are TypeErrors', async () => {
  const fake = new FakeProtocol();
  const good: ConnectOptions = { ...base, protocol: fake };
  const cases: [string, unknown][] = [
    ['missing host', { ...good, host: undefined }],
    ['missing port', { ...good, port: undefined }],
    ['a non-string password', { ...good, password: 1234 }],
    ['an unknown protocol name', { ...good, protocol: 'nope' }],
    ['the password given as the protocol name', { ...good, protocol: password }],
    ['a protocol name from Object.prototype', { ...good, protocol: 'toString' }],
    ['timeout: 0', { ...good, timeout: 0 }],
    ['timeout: -1', { ...good, timeout: -1 }],
    ['timeout: NaN', { ...good, timeout: Number.NaN }],
    ['an unknown encoding', { ...good, encoding: 'utf16le' }],
    ['reconnect: { maxAttempts: 0 }', { ...good, reconnect: { maxAttempts: 0 } }],
  ];
  for (const [name, options] of cases) {
    await assert.rejects(
      connect(options as ConnectOptions),
      (error) => {
        assert.ok(error instanceof TypeError, `${name}: ${inspect(error)}`);
        assertNoSecret(error, password);
        return true;
      },
      name,
    );
  }
  assert.equal(fake.opened, 0);

  const strict = new FakeProtocol({
    checkPassword(value) {
      if (value.includes(' ')) throw new TypeError('This protocol can\'t carry a password with a space');
    },
  });
  await assert.rejects(connect({ ...base, password: 'has space', protocol: strict }), TypeError, 'checkPassword throwing');
  assert.equal(strict.opened, 0);
});

test('null is a wrong value, never "not given": every option of connect() and of each protocol rejects it with a TypeError', async () => {
  const fake = new FakeProtocol();
  const good: ConnectOptions = { ...base, protocol: fake };
  // A game with a default port and none of its own encoding: without the checks, its connection would be tried.
  const game = { host: '::1', password, game: 'minecraft', connectTimeout: 1_000 } as const;
  const cases: [string, unknown][] = [
    ['host', { ...good, host: null }],
    ['password', { ...good, password: null }],
    ['protocol', { ...good, protocol: null }],
    ['port', { ...good, port: null }],
    ['port, with a game', { ...game, port: null }],
    ['game', { ...base, game: null }],
    ['protocol, with a game', { ...game, protocol: null }],
    ['timeout', { ...good, timeout: null }],
    ['connectTimeout', { ...good, connectTimeout: null }],
    ['reconnect', { ...good, reconnect: null }],
    ['reconnect.initialDelay', { ...good, reconnect: { initialDelay: null } }],
    ['reconnect.maxDelay', { ...good, reconnect: { maxDelay: null } }],
    ['reconnect.maxAttempts', { ...good, reconnect: { maxAttempts: null } }],
    ['encoding', { ...good, encoding: null }],
    ['encoding, with a game', { ...game, encoding: null }],
    ['signal', { ...good, signal: null }],
  ];
  for (const [name, options] of cases) {
    await assert.rejects(
      connect(options as ConnectOptions),
      (error) => {
        assert.ok(error instanceof TypeError, `${name}: null gave ${inspect(error)}`);
        assertNoSecret(error, password);
        return true;
      },
      name,
    );
  }
  assert.equal(fake.opened, 0);

  const factories: [string, () => unknown][] = [
    ['source()', () => source(null as never)],
    ['source({ mode })', () => source({ mode: null as never })],
    ['goldsrc()', () => goldsrc(null as never)],
    ['goldsrc({ probeTimeout })', () => goldsrc({ probeTimeout: null as never })],
    ['goldsrc({ queryLimit })', () => goldsrc({ queryLimit: null as never })],
    ['goldsrc({ queryWindow })', () => goldsrc({ queryWindow: null as never })],
    ['quake3()', () => quake3(null as never)],
    ['quake3({ replyEnd })', () => quake3({ replyEnd: null as never })],
    ['quake3({ quietPeriod })', () => quake3({ replyEnd: 'quiet', quietPeriod: null as never })],
    ['quake3({ burst })', () => quake3({ burst: null as never })],
    ['quake3({ refillInterval })', () => quake3({ refillInterval: null as never })],
    ['quake3({ gap })', () => quake3({ gap: null as never })],
    ['quake3({ probeTimeout })', () => quake3({ probeTimeout: null as never })],
    ['quake3({ rejections })', () => quake3({ rejections: null as never })],
    ['battleye()', () => battleye(null as never)],
    ['battleye({ keepAliveInterval })', () => battleye({ keepAliveInterval: null as never })],
    ['battleye({ keepAliveTimeout })', () => battleye({ keepAliveTimeout: null as never })],
    ['webrcon()', () => webrcon(null as never)],
  ];
  for (const [name, make] of factories) assert.throws(make, TypeError, name);
});

test('an unknown protocol name is never quoted back; the message lists the built-in ones instead', async () => {
  // A CLI or a config that mixes up its arguments can pass the password, or anything else, as the protocol.
  for (const protocol of ['nope', password, 'toString']) {
    await assert.rejects(connect({ ...base, protocol } as unknown as ConnectOptions), (error) => {
      assert.ok(error instanceof TypeError, inspect(error));
      if (protocol !== 'toString') assertNoSecret(error, protocol);
      for (const name of ['source', 'goldsrc', 'quake3', 'battleye', 'webrcon']) {
        assert.ok(error.message.includes(name), error.message);
      }
      return true;
    });
  }
});

/**
 * Connects through a protocol whose open() resolves to `session`, and asserts that connect() fails promptly with code
 * protocol and that nothing escapes as an unhandled rejection.
 */
async function assertInvalidSession(name: string, session: unknown): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const protocol: RconProtocol = { name: 'broken', open: async () => session as ProtocolSession };
    const started = performance.now();
    await assert.rejects(connect({ ...base, protocol, connectTimeout: 1_000 }), isRconError('protocol'), name);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `${name}: connect() took ${elapsed} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20)); // unhandled rejections are reported after a tick
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], `${name}: unhandled rejection`);
}

test('open() resolving to undefined fails connect() promptly with code protocol', async () => {
  await assertInvalidSession('undefined', undefined);
  await assertInvalidSession('null', null);
  await assertInvalidSession('a number', 42);
});

test('open() resolving to an unusable session fails connect() promptly with code protocol and closes it', async () => {
  let closed = 0;
  const close = async () => void closed++;
  await assertInvalidSession('an object without send', { maxInFlight: 1, close });
  await assertInvalidSession('maxInFlight 0', { maxInFlight: 0, send: async () => '', close });
  await assertInvalidSession('a fractional maxInFlight', { maxInFlight: 1.5, send: async () => '', close });
  assert.equal(closed, 3, 'each invalid session with a close() was closed');
  await assertInvalidSession('an object without close', { maxInFlight: 1, send: async () => '' });
});
