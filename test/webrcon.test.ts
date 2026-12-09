import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { connect, RconError, webrcon } from '../src/index';
import type { Rcon, RconErrorCode, RconMessage, ReconnectFailure } from '../src/index';
import { MAX_REPLY_BYTES, PACKET_COST } from '../src/protocols/shared';
import { MARKER, REMEMBERED_ABANDONED, webrconWith } from '../src/protocols/webrcon';
import { rustReply, WebRconServer } from './servers/webrcon';
import type { WebRconServerOptions } from './servers/webrcon';
import { assertNoSecret, runNode, until } from './helpers';
import type { ConnectOverrides } from './helpers';

const password = 'correct horse battery staple';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isRconError(code: RconErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  };
}

/** Resolves with what `promise` rejects with; fails if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const sentinel = Symbol('resolved');
  const error = await promise.then(
    () => sentinel,
    (reason: unknown) => reason,
  );
  assert.notEqual(error, sentinel, 'expected a rejection');
  return error;
}

/** A promise and the function that resolves it, to hold a command's answer until the test lets it go. */
function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts servers and connections that are closed when the test ends, connections first. */
function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
  });
  return {
    async server(options: Partial<WebRconServerOptions> = {}): Promise<WebRconServer> {
      const server = await WebRconServer.start({ password, ...options });
      closers.push(() => server.close());
      return server;
    },
    /** Connects with fast reconnects. */
    async connect(server: { port: number }, options: ConnectOverrides = {}): Promise<Rcon> {
      const rcon = await connect({
        host: '127.0.0.1',
        port: server.port,
        password,
        protocol: 'webrcon',
        reconnect: { initialDelay: 10, maxDelay: 50 },
        ...options,
      });
      closers.push(() => rcon.close());
      return rcon;
    },
  };
}

/** The commands the server received, without the markers. */
function commands(server: WebRconServer): { identifier: unknown; message: unknown }[] {
  return server.received
    .filter(({ message }) => message !== MARKER)
    .map(({ identifier, message }) => ({ identifier, message }));
}

/** How many times the server received `command`. */
function received(server: WebRconServer, command: string): number {
  return server.received.filter(({ message }) => message === command).length;
}

/** Collects a connection's message events. */
function messages(rcon: Rcon): RconMessage[] {
  const seen: RconMessage[] = [];
  rcon.on('message', (message) => seen.push(message));
  return seen;
}

describe('webrcon', { concurrency: true }, () => {
  test('send returns the reply with the same Identifier; 30 concurrent sends each get theirs', async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => ((Number(command.split(' ')[1]) * 7) % 30) * 2 });
    const rcon = await f.connect(server);
    assert.equal(rcon.protocol, 'webrcon');
    const sent = Array.from({ length: 30 }, (_, i) => `command ${i}`);
    const replies = await Promise.all(sent.map((command) => rcon.send(command)));
    assert.deepEqual(
      replies,
      sent.map((command) => `ran ${command}`),
    );
    // Each command is followed by its marker, with the next Identifier: they start at 1 and grow by one.
    assert.deepEqual(
      server.received.map(({ identifier, message }) => [identifier, message]),
      sent.flatMap((command, i) => [
        [2 * i + 1, command],
        [2 * i + 2, MARKER],
      ]),
    );
    assert.ok(server.received.every(({ name }) => name === 'WebRcon'));
    assert.equal(server.clients, 1, 'all on one WebSocket');

    assert.equal(await rcon.send('grüße 🦀 "quoted" \\ \n'), 'ran grüße 🦀 "quoted" \\ \n');
    assert.deepEqual(commands(server).at(-1), { identifier: 61, message: 'grüße 🦀 "quoted" \\ \n' });
  });

  test("a reply is every message with the command's Identifier before its marker's answer, by newlines, without the empty ones", async (t) => {
    // As a real Rust server answers: the lines a command logs, then its return value, empty if it has none; nothing at
    // all for a command it doesn't know. Chat a command causes comes with an Identifier of its own.
    const f = fixture(t);
    let server: WebRconServer | undefined;
    server = await f.server({
      reply: (command) => {
        if (command.startsWith('say ')) server!.broadcast('{"Message": "hi"}', { type: 'Chat', identifier: -1 });
        return rustReply(command);
      },
    });
    const rcon = await f.connect(server);
    const seen = messages(rcon);
    const sent = ['server.save', 'echo hello there', 'status', 'no.such.command', '', 'say hi', 'echo'];
    assert.deepEqual(await Promise.all(sent.map((command) => rcon.send(command))), [
      'Invalidate Network Cache took 0.00 seconds\n' +
        'Saved 995 ents, cache(0.01), write(0.01), disk(0.00), navmesh(0.02).\n' +
        'Saving complete',
      'hello there',
      'ran status',
      '',
      '',
      '',
      '',
    ]);
    assert.deepEqual(seen, [{ text: '{"Message": "hi"}', type: 'Chat' }], "a marker's answer came out as a message");
    assert.equal(server.answered.length, 4 + 2 + 1 + 0 + 0 + 1 + 2 + sent.length);
  });

  test(`a reply over ${MAX_REPLY_BYTES} bytes, each message counted with ${PACKET_COST} more, ends the session with protocol`, async (t) => {
    const f = fixture(t);
    const mib = 'x'.repeat(1024 * 1024);
    // 15 messages of 1 MiB fit, with what each costs on top, and as many empty ones as the rest has room for; 16 of
    // 1 MiB don't, nor does one empty message more.
    const room = Math.floor((MAX_REPLY_BYTES - 15 * (mib.length + PACKET_COST)) / PACKET_COST);
    const floods: Record<string, string[]> = {
      fits: [...Array<string>(15).fill(mib), ...Array<string>(room).fill('')],
      over: Array<string>(16).fill(mib),
      empty: [...Array<string>(15).fill(mib), ...Array<string>(room + 1).fill('')],
    };
    const server = await f.server({ reply: (command) => floods[command] ?? `ran ${command}` });
    const rcon = await f.connect(server);
    const fits = await rcon.send('fits');
    assert.ok(fits === Array<string>(15).fill(mib).join('\n'), `a reply of ${fits.length} characters`);
    for (const flood of ['over', 'empty']) {
      const disconnected = once(rcon, 'disconnect');
      const reconnected = once(rcon, 'reconnect');
      const error = await rejection(rcon.send(flood));
      isRconError('closed')(error);
      const [dropped] = (await disconnected) as [RconError];
      isRconError('protocol')(dropped);
      const over = `The server at 127.0.0.1:${server.port} sent a reply over ${MAX_REPLY_BYTES} bytes`;
      assert.equal(dropped.message, over);
      assert.equal((error as RconError).cause, dropped);
      await reconnected;
    }
    assert.equal(await rcon.send('after'), 'ran after');
  });

  test('broadcasts arrive as message events with type', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server);
    const seen = messages(rcon);
    const chat = JSON.stringify({ Channel: 0, Message: 'hello', UserId: '76561198000000000', Username: 'Player' });
    server.broadcast(chat, { type: 'Chat', identifier: 0 });
    server.broadcast('Saved 9,145 ents, serialization(0.00), write(0.00)', { type: 'Generic', identifier: -1 });
    server.broadcast('a Type given as a number', { type: 3, identifier: 0 });
    server.inject(JSON.stringify({ Identifier: 0, Message: 'no Type at all' }));
    server.inject(JSON.stringify({ Identifier: -1, Message: null, Type: 'Warning', Stacktrace: null }));
    server.inject(JSON.stringify({ Identifier: 4242, Message: 'an Identifier never sent', Type: 'Generic' }));
    await until(() => seen.length === 6);
    assert.deepEqual(seen, [
      { text: chat, type: 'Chat' },
      { text: 'Saved 9,145 ents, serialization(0.00), write(0.00)', type: 'Generic' },
      { text: 'a Type given as a number', type: '3' },
      { text: 'no Type at all' },
      { text: '', type: 'Warning' },
      { text: 'an Identifier never sent', type: 'Generic' },
    ]);
    assert.equal(await rcon.send('still works'), 'ran still works');
  });

  test('wrong password → auth', async (t) => {
    const f = fixture(t);
    for (const reject of [401, 403, 'close-frame'] as const) {
      const server = await f.server({ password: 'not the one the client has', reject });
      const error = await rejection(f.connect(server));
      isRconError('auth')(error);
      assertNoSecret(error, password);
      assert.deepEqual(server.logins, [{ accepted: false }], `${reject}: connect() tried again`);
    }
  });

  test('a handshake the server closes without answering, as Rust does for a wrong password, is refused, and says when Rust does so', async (t) => {
    // Can't be told apart from a proxy whose server behind it is down: Docker's, for a port with nothing listening,
    // closes the connection the same way, as fast. A server that is down is `refused`, so this is too. Rust closes it
    // so for an address over its limits too, which a later attempt can pass: refused is right for those.
    const f = fixture(t);
    const server = await f.server({ password: 'not the one the client has', reject: 'hang-up' });
    const error = await rejection(f.connect(server));
    isRconError('refused')(error);
    assert.equal(
      (error as RconError).message,
      `The server at 127.0.0.1:${server.port} closed the connection without answering the WebSocket handshake, ` +
        'as Rust does for a wrong password, past 5 connections in 5 seconds, and for 5 minutes after 5 wrong passwords',
    );
    assertNoSecret(error, password);
    assert.deepEqual(server.logins, [{ accepted: false }], 'connect() tried again');
    // A port with nothing listening still says it couldn't connect.
    const nothing = await rejection(f.connect({ port: await freePort() }));
    isRconError('refused')(nothing);
    assert.match((nothing as RconError).message, /^Could not connect to 127\.0\.0\.1:\d+: ECONNREFUSED$/);
  });

  test('a password changed while connected: each reconnect attempt that Rust closes without a byte emits reconnectFailed with the refused message and never the password, and close() from it stops', async (t) => {
    const f = fixture(t);
    const server = await f.server({ reject: 'hang-up' });
    const rcon = await f.connect(server);
    const failures: ReconnectFailure[] = [];
    rcon.on('reconnectFailed', (failure) => {
      failures.push(failure);
      if (failure.attempt === 3) void rcon.close();
    });
    const closed = once(rcon, 'close');
    server.password = 'changed on the server';
    server.disconnect('tcp');
    const [reason] = (await closed) as [RconError | undefined];
    assert.equal(reason, undefined);
    assert.deepEqual(
      failures.map((failure) => failure.attempt),
      [1, 2, 3],
    );
    // The fixture's backoff: 10 ms doubled for each attempt, at most 50, ±20%.
    const bounds = [
      [16, 24],
      [32, 48],
      [40, 60],
    ];
    for (const [i, failure] of failures.entries()) {
      isRconError('refused')(failure.error);
      assert.equal(
        failure.error.message,
        `The server at 127.0.0.1:${server.port} closed the connection without answering the WebSocket handshake, ` +
          'as Rust does for a wrong password, past 5 connections in 5 seconds, and for 5 minutes after 5 wrong passwords',
      );
      const [low, high] = bounds[i]!;
      assert.ok(failure.delay >= low! && failure.delay <= high!, `attempt ${failure.attempt}: delay ${failure.delay}`);
      assertNoSecret(failure.error, password);
      const shown = inspect(failure, { depth: Infinity });
      for (const secret of [password, encodeURIComponent(password)]) assert.ok(!shown.includes(secret), shown);
    }
    await sleep(100);
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: false }, { accepted: false }, { accepted: false }]);
    assert.equal(rcon.state, 'closed');
  });

  test('server disconnect → disconnect → reconnect', async (t) => {
    const f = fixture(t);
    const held = gate();
    const server = await f.server({ delay: (command) => (command === 'held' ? held.promise : 0) });
    const rcon = await f.connect(server);

    for (const how of [1001, 'tcp'] as const) {
      const inFlight = rejection(rcon.send('held'));
      await until(() => server.executed.filter((command) => command === 'held').length === (how === 'tcp' ? 2 : 1));
      const disconnected = once(rcon, 'disconnect');
      const reconnected = once(rcon, 'reconnect');
      server.disconnect(how);
      const [error] = (await disconnected) as [RconError];
      isRconError('closed')(error);
      if (how === 'tcp') assert.match(error.message, /closed the connection$/);
      else assert.match(error.message, /\(code 1001\)/);
      assert.equal(rcon.state, 'reconnecting');
      const queued = rcon.send(`queued after ${how}`); // waits for the new connection
      const sent = (await inFlight) as RconError;
      isRconError('closed')(sent);
      assert.equal(sent.cause, error);
      await reconnected;
      assert.equal(await queued, `ran queued after ${how}`);
    }
    assert.deepEqual(
      server.executed.filter((command) => command === 'held'),
      ['held', 'held'],
      'a command sent before the drop ran again',
    );
    assert.deepEqual(server.closeCodes, [1001, 1006]);
    held.open();
  });

  test('password with spaces and unicode is URL-encoded and accepted', async (t) => {
    const f = fixture(t);
    for (const secret of ['pass word ünïcødé 🦀', '/?#%+&=;:@ ~!*\'()', '%20%2F', ' ', 'плохой пароль']) {
      const server = await f.server({ password: secret });
      const rcon = await f.connect(server, { password: secret });
      assert.equal(await rcon.send('status'), 'ran status');
      assert.deepEqual(server.logins, [{ accepted: true }]);
      const wrong = await f.server({ password: secret.slice(1) || 'other' });
      isRconError('auth')(await rejection(f.connect(wrong, { password: secret })));
    }
  });

  test('invalid JSON → disconnect with code protocol', async (t) => {
    const f = fixture(t);
    const held = gate();
    const server = await f.server({ delay: (command) => (command === 'held' ? held.promise : 0) });
    const rcon = await f.connect(server);
    const seen = messages(rcon);
    const notWebRcon = [
      'not JSON {',
      '',
      '[1, 2]',
      '"just a string"',
      'null',
      '{"Message": "no Identifier"}',
      '{"Identifier": "1", "Message": "an Identifier that is a string"}',
      '{"Identifier": 1.5, "Message": "not a whole number"}',
      '{"Identifier": 0, "Message": 42}',
      '{"Identifier": 0, "Message": {"text": "an object"}}',
    ];
    for (const text of [...notWebRcon, Buffer.from('a binary message')]) {
      const name = typeof text === 'string' ? JSON.stringify(text) : 'binary';
      const inFlight = rejection(rcon.send('held'));
      await until(() => server.clients === 1 && server.received.at(-2)?.message === 'held');
      const disconnected = once(rcon, 'disconnect');
      const reconnected = once(rcon, 'reconnect');
      server.inject(text);
      const [error] = (await disconnected) as [RconError];
      assert.ok(error instanceof RconError && error.code === 'protocol', `${name}: ${inspect(error)}`);
      const sent = (await inFlight) as RconError;
      isRconError('closed')(sent);
      assert.equal(sent.cause, error, name);
      await reconnected;
      server.received.length = 0;
    }
    assert.deepEqual(seen, []);
    held.open();
  });

  test("a timed-out command's late reply is discarded, and so is a cancelled one's", async (t) => {
    const f = fixture(t);
    const late = gate();
    const server = await f.server({ delay: (command) => (command.startsWith('slow') ? late.promise : 0) });
    const rcon = await f.connect(server);
    const seen = messages(rcon);

    isRconError('timeout')(await rejection(rcon.send('slow one', { timeout: 50 })));
    const controller = new AbortController();
    const cancelled = rcon.send('slow two', { signal: controller.signal });
    await until(() => received(server, 'slow two') === 1);
    const reason = new Error('never mind');
    const started = performance.now();
    controller.abort(reason);
    assert.equal(await rejection(cancelled), reason);
    assert.ok(performance.now() - started < 1_000, 'the cancelled send waited');

    late.open();
    await until(() => server.answered.length === 4); // each command's reply, and its marker's
    assert.equal(await rcon.send('next'), 'ran next');
    assert.deepEqual(seen, [], 'a late reply came out as a message');
    assert.equal(rcon.state, 'open');
  });

  test(`the late replies of the last ${REMEMBERED_ABANDONED} commands given up on are discarded; older ones arrive as messages`, async (t) => {
    const f = fixture(t);
    const held = gate();
    const server = await f.server({ delay: (command) => (command.startsWith('given up') ? held.promise : 0) });
    const rcon = await f.connect(server);
    const seen = messages(rcon);
    const total = REMEMBERED_ABANDONED + 6;
    // In rounds of what fits in flight at once: each round is sent, then cancelled, oldest first.
    for (let next = 0; next < total; ) {
      const controller = new AbortController();
      const round: Promise<unknown>[] = [];
      for (let i = 0; i < 32 && next < total; i++, next++) {
        round.push(rejection(rcon.send(`given up ${next}`, { signal: controller.signal })));
      }
      await until(() => commands(server).length === next);
      controller.abort(new Error('given up'));
      await Promise.all(round);
    }
    held.open();
    await until(() => server.answered.length === 2 * total);
    assert.equal(await rcon.send('next'), 'ran next'); // its answer comes after all the late ones
    assert.deepEqual(
      seen,
      Array.from({ length: 6 }, (_, i) => ({ text: `ran given up ${i}`, type: 'Generic' })),
    );
  });

  test("a second message with a finished command's Identifier arrives as a message", async (t) => {
    // Once its marker answered, the command's reply is complete: what comes with its Identifier later is a message.
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server);
    const seen = messages(rcon);
    assert.equal(await rcon.send('first'), 'ran first');
    server.inject(JSON.stringify({ Identifier: 1, Message: 'more output', Type: 'Generic' }));
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [{ text: 'more output', type: 'Generic' }]);
  });

  test("identifiers stay within Rust's int32: near the end the session drops while idle, and starts again at 1", async (t) => {
    const f = fixture(t);
    const server = await f.server();
    // Identifiers end at 9 here, and the session retires from 5 on. Each command takes two: its own, and its marker's.
    const rcon = await f.connect(server, { protocol: webrconWith({ last: 9, retireMargin: 4 }) });
    const events: string[] = [];
    rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
    rcon.on('reconnect', () => events.push('reconnect'));
    assert.equal(await rcon.send('a'), 'ran a');
    assert.equal(await rcon.send('b'), 'ran b');
    const reconnected = once(rcon, 'reconnect');
    const [c, d] = await Promise.all([rcon.send('c'), rcon.send('d')]); // 5 and 7: retiring, but busy
    assert.deepEqual([c, d], ['ran c', 'ran d']);
    await reconnected;
    assert.equal(await rcon.send('e'), 'ran e');
    assert.deepEqual(
      server.received.map(({ identifier }) => identifier),
      [1, 2, 3, 4, 5, 6, 7, 8, 1, 2],
    );
    assert.deepEqual(events, ['disconnect closed', 'reconnect']);
  });

  test('when no identifier is left, the session drops; what was in flight fails with closed and never runs twice', async (t) => {
    const f = fixture(t);
    const held = gate();
    const server = await f.server({ delay: (command) => (command.startsWith('held') ? held.promise : 0) });
    const rcon = await f.connect(server, { protocol: webrconWith({ last: 7, retireMargin: 0 }) });
    const pending = ['held 1', 'held 2', 'held 3'].map((command) => rejection(rcon.send(command)));
    await until(() => commands(server).length === 3);
    const disconnected = once(rcon, 'disconnect');
    const reconnected = once(rcon, 'reconnect');
    const fourth = rejection(rcon.send('held 4'));
    const [error] = (await disconnected) as [RconError];
    isRconError('closed')(error);
    for (const failed of await Promise.all([...pending, fourth])) isRconError('closed')(failed);
    await reconnected;
    assert.equal(await rcon.send('after'), 'ran after');
    held.open();
    // 7 would have been 'held 4''s, but its marker's would have been 8.
    assert.deepEqual(commands(server), [
      { identifier: 1, message: 'held 1' },
      { identifier: 3, message: 'held 2' },
      { identifier: 5, message: 'held 3' },
      { identifier: 1, message: 'after' },
    ]);
  });

  test('close() with a command in flight, and while reconnecting, resolves at once and closes the socket', async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => (command === 'hangs' ? Infinity : 0) });
    const rcon = await f.connect(server);
    const pending = rejection(rcon.send('hangs'));
    await until(() => server.executed.includes('hangs'));
    let started = performance.now();
    await rcon.close();
    assert.ok(performance.now() - started < 1_000, 'close() waited for the command, whose timeout is 10 s');
    isRconError('closed')(await pending);
    await until(() => server.clients === 0);
    assert.deepEqual(server.closeCodes, [1000]);
    await rcon.close(); // again: resolves

    const second = await f.connect(server, { reconnect: { initialDelay: 60_000 } });
    const disconnected = once(second, 'disconnect');
    server.disconnect('tcp');
    await disconnected;
    assert.equal(second.state, 'reconnecting');
    const queued = rejection(second.send('queued'));
    started = performance.now();
    await second.close();
    assert.ok(performance.now() - started < 1_000, 'close() waited for the reconnect, 60 s away');
    isRconError('closed')(await queued);
  });

  test('connectTimeout, or an aborted signal, during the handshake rejects at once and closes the socket', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    server.answering = false;
    const options = { host: '127.0.0.1', port: server.port, password, protocol: webrcon() };
    let started = performance.now();
    await assert.rejects(connect({ ...options, connectTimeout: 100 }), isRconError('timeout'));
    assert.ok(performance.now() - started < 1_000);
    await until(() => server.pending === 0);

    const controller = new AbortController();
    const connecting = connect({ ...options, signal: controller.signal });
    await until(() => server.pending === 1);
    const reason = new Error('stop');
    started = performance.now();
    controller.abort(reason);
    await assert.rejects(connecting, (error) => error === reason);
    assert.ok(performance.now() - started < 1_000);
    await until(() => server.pending === 0);
  });

  test('options and passwords are checked', async (t) => {
    const f = fixture(t);
    assert.equal(webrcon().name, 'webrcon');
    assert.equal(webrcon({}).name, 'webrcon');
    assert.throws(() => webrcon(null as never), TypeError);
    assert.throws(() => webrcon('fast' as never), TypeError);
    const server = await f.server();
    // A lone surrogate can't go in a URL.
    await assert.rejects(f.connect(server, { password: 'pass\ud800word' }), TypeError);
    assert.deepEqual(server.logins, []);
    await (await f.connect(server, { protocol: webrcon() })).close();
  });
});

test('no password in any error', async (t) => {
  const f = fixture(t);
  const errors: unknown[] = [];
  const base = { host: '127.0.0.1', password, protocol: webrcon() };

  // auth, both ways a server can say so
  errors.push(await rejection(f.connect(await f.server({ password: 'not the one the client has' }))));
  errors.push(await rejection(f.connect(await f.server({ password: 'not the one', reject: 'close-frame' }))));
  // refused, as Rust turns down a wrong password: the connection closed without an answer
  errors.push(await rejection(f.connect(await f.server({ password: 'not the one', reject: 'hang-up' }))));
  // refused, by the port and by DNS
  errors.push(await rejection(connect({ ...base, port: await freePort() })));
  errors.push(await rejection(connect({ ...base, host: 'name.invalid', port: 28016 })));
  // timeout during the handshake
  const silent = await f.server();
  silent.answering = false;
  errors.push(await rejection(connect({ ...base, port: silent.port, connectTimeout: 100 })));

  const held = gate();
  const server = await f.server({ delay: (command) => (command === 'held' ? held.promise : 0) });
  const rcon = await f.connect(server);
  rcon.on('disconnect', (error) => errors.push(error));
  rcon.on('close', (error) => errors.push(error));
  // a command timeout
  errors.push(await rejection(rcon.send('held', { timeout: 50 })));
  // closed, and protocol: JSON that echoes the password drops the connection with a command in flight
  let reconnected = once(rcon, 'reconnect');
  let inFlight = rejection(rcon.send('held'));
  await until(() => received(server, 'held') === 2);
  server.inject(`RAW-PACKET-BYTES ${password} {`);
  errors.push(await inFlight);
  await reconnected;
  // protocol from the WebSocket: a binary message, with the password in it
  reconnected = once(rcon, 'reconnect');
  inFlight = rejection(rcon.send('held'));
  await until(() => received(server, 'held') === 3);
  server.inject(Buffer.from(`RAW-PACKET-BYTES ${password}`));
  errors.push(await inFlight);
  await reconnected;
  // auth while reconnecting: the password changed on the server
  const closed = once(rcon, 'close');
  server.password = 'changed';
  server.disconnect(1001);
  await closed;
  held.open();

  const codes = new Set(errors.map((error) => (error as RconError).code).filter((code) => code !== undefined));
  assert.deepEqual([...codes].sort(), ['auth', 'closed', 'protocol', 'refused', 'timeout']);
  for (const error of errors) {
    assertNoSecret(error, password);
    assertNoSecret(error, encodeURIComponent(password));
    assertNoSecret(error, 'RAW-PACKET-BYTES');
  }
});

test('process exits at once after close', async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? Infinity : 0) });
  const started = Date.now();
  const result = await runNode(
    `
    const { connect } = require('@kldzj/rcon');
    (async () => {
      const options = { host: '127.0.0.1', port: ${server.port}, password: ${JSON.stringify(password)} };
      const rcon = await connect({ ...options, protocol: 'webrcon' });
      rcon.on('message', () => {});
      console.log(await rcon.send('one'));
      // A command in flight while close() runs.
      const pending = rcon.send('hangs').catch((error) => error.code);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await rcon.close();
      console.log(await pending);
      console.log('closed at', Date.now());
    })();
    `,
    15_000,
  );
  const exited = Date.now();
  assert.equal(result.signal, null, `killed; stderr: ${result.stderr}`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const [reply, code, closedLine] = result.stdout.trim().split('\n');
  assert.equal(reply, 'ran one');
  assert.equal(code, 'closed');
  const closedAt = Number(closedLine?.replace('closed at ', ''));
  assert.ok(closedAt >= started, result.stdout);
  assert.ok(exited - closedAt < 2_000, `the child lived ${exited - closedAt} ms after close()`);
});
