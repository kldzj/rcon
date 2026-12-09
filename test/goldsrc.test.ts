import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { connect, goldsrc, RconError } from '../src/index';
import type { GoldSrcOptions, Rcon, RconErrorCode, ReconnectFailure } from '../src/index';
import { BAD_CHALLENGE, FRAGMENT, GoldSrcServer, HLDS_BAD_CHALLENGE, isMarker, MAX_RCON_LINE, NO_CHALLENGE, SPLIT } from './servers/goldsrc';
import type { GoldSrcServerOptions, Outgoing } from './servers/goldsrc';
import { assertNoSecret, echoTokens, runNode, until } from './helpers';
import type { ConnectOverrides } from './helpers';

const password = 'correct-horse-battery-staple';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The commands the server ran, without the client's echo markers. */
function ran(server: GoldSrcServer): string[] {
  return server.executed.filter((command) => !isMarker(command));
}

/** Matches the datagrams that answer `command`. */
const answers = (command: string) => (packet: Outgoing) => packet.command === command;

/** Matches the answer to the echo marker that follows `command`. */
function markerAfter(command: string) {
  let seen = false;
  return (packet: Outgoing) => {
    if (packet.command === command) seen = true;
    return seen && packet.command !== undefined && isMarker(packet.command);
  };
}

/** The command in an rcon packet's first line: what follows the quoted password. */
function commandOf(text: string): string {
  return text.slice(text.indexOf('" ') + 2);
}

/** Asserts that every command the server received came with its echo marker right after it. */
function assertEchoed(server: GoldSrcServer): void {
  const rcon = server.received.filter((packet) => packet.text.startsWith('rcon '));
  const commands = rcon.map((packet) => commandOf(packet.text));
  commands.forEach((command, i) => {
    if (!isMarker(command)) assert.ok(isMarker(commands[i + 1] ?? ''), `${command} came without its echo`);
  });
}

/** Waits until the server answered `count` challenge requests, and the client had time to read the last answer. */
async function challengesAnswered(server: GoldSrcServer, count: number): Promise<void> {
  await until(() => server.sent.filter((packet) => packet.kind === 'challenge').length >= count);
  await sleep(50);
}

async function freePort(): Promise<number> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
}

/** How many UDP sockets are open. A closed socket's handle goes on the event loop's next turn, so it waits for that. */
async function udpHandles(): Promise<number> {
  await sleep(5);
  return process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap').length;
}

type FixtureConnectOptions = ConnectOverrides & GoldSrcOptions;

/** Starts servers and connections that are closed when the test ends, connections first. */
function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
  });
  return {
    async server(options: Partial<GoldSrcServerOptions> = {}): Promise<GoldSrcServer> {
      const server = await GoldSrcServer.start({ password, ...options });
      closers.push(() => server.close());
      return server;
    },
    async connect(server: { port: number }, options: FixtureConnectOptions = {}): Promise<Rcon> {
      const { probeTimeout = 1_000, queryLimit, queryWindow, ...rest } = options;
      const rcon = await connect({
        host: '127.0.0.1',
        port: server.port,
        password,
        protocol: goldsrc({ probeTimeout, queryLimit, queryWindow }),
        reconnect: { initialDelay: 10, maxDelay: 50 },
        ...rest,
      });
      closers.push(() => rcon.close());
      return rcon;
    },
    /** A plain UDP server on 127.0.0.1 that hands each datagram to `onMessage`. */
    async raw(onMessage: (data: Buffer, reply: (data: Buffer) => void) => void) {
      const socket = createSocket('udp4');
      socket.on('error', () => {});
      socket.on('message', (data, rinfo: RemoteInfo) =>
        onMessage(data, (answer) => socket.send(answer, rinfo.port, rinfo.address)),
      );
      await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
      closers.push(() => new Promise<void>((resolve) => socket.close(resolve)));
      return { port: socket.address().port };
    },
  };
}

test("send returns exactly the command's output, including a 5 KB reply split across packets", async (t) => {
  const f = fixture(t);
  const big = Array.from({ length: 100 }, (_, i) => `line ${String(i).padStart(3, '0')} ${'.'.repeat(40)}\n`).join('');
  assert.equal(Buffer.byteLength(big), 5_000);
  const replies: Record<string, string> = { big, empty: '', lines: 'one\ntwo\n' };
  const server = await f.server({ reply: (command) => replies[command] ?? `ran ${command}` });
  const rcon = await f.connect(server, { protocol: 'goldsrc' });
  assert.equal(rcon.protocol, 'goldsrc');
  assert.equal(await rcon.send('status'), 'ran status');
  assert.equal(await rcon.send('big'), big);
  assert.equal(await rcon.send('empty'), '');
  assert.equal(await rcon.send('lines'), 'one\ntwo\n');
  assert.equal(await rcon.send('echo hi there'), 'hi there \n');
  assert.deepEqual(ran(server), ['status', 'big', 'empty', 'lines', 'echo hi there']);
  // 5,000 bytes are four packets; the three full ones are over 1,400 bytes and went out as split packets.
  const bigPackets = server.sent.filter((packet) => packet.command === 'big');
  assert.equal(bigPackets.filter((packet) => packet.fragment?.number === 0).length, 3);
  assert.equal(bigPackets.length, 7);
  assert.deepEqual(server.violations, []);
});

test('20 concurrent sends each get their own reply, and the server ran each exactly once', async (t) => {
  const f = fixture(t);
  const reply = (command: string) => `reply to ${command}\n`.repeat(Number(command.split(' ')[1]) % 7 === 0 ? 200 : 1);
  const server = await f.server({ reply });
  const rcon = await f.connect(server);
  const commands = Array.from({ length: 20 }, (_, i) => `command ${i}`);
  const replies = await Promise.all(commands.map((command) => rcon.send(command)));
  assert.deepEqual(replies, commands.map(reply));
  assert.deepEqual(ran(server), commands, 'each command ran once, in order');
  assert.deepEqual(server.violations, []);
});

test('wrong password → connect rejects auth; server without rcon password → auth with its own message', async (t) => {
  const f = fixture(t);
  const wrong = await f.server({ password: 'something else' });
  await assert.rejects(f.connect(wrong), (error) => {
    isRconError('auth')(error);
    assert.equal((error as Error).message, 'The server rejected the password');
    assertNoSecret(error, password);
    return true;
  });
  await sleep(50);
  // The login sent one echo, with the password, once; it never retried.
  assert.equal(wrong.failures, 1);
  assert.equal(wrong.received.filter((packet) => packet.text.startsWith('rcon')).length, 1);

  const none = await f.server({ password: '' });
  await assert.rejects(f.connect(none), (error) => {
    isRconError('auth')(error);
    assert.match((error as Error).message, /no rcon password set/);
    return true;
  });

  // The other ways ReHLDS turns rcon down.
  const banned = await f.server();
  banned.banned = true;
  await assert.rejects(f.connect(banned), (error) => {
    isRconError('auth')(error);
    assert.match((error as Error).message, /banned/);
    return true;
  });
  const unprivileged = await f.server();
  unprivileged.privileged = false;
  await assert.rejects(f.connect(unprivileged), (error) => {
    isRconError('auth')(error);
    assert.match((error as Error).message, /doesn't allow rcon from this address/);
    return true;
  });
});

test('password changed mid-session → that send rejects auth and the connection closes with auth', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('before'), 'ran before');
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  const closed = once(rcon, 'close');
  server.password = 'changed';
  const rejected = rcon.send('rejected');
  const queued = rcon.send('queued');
  await assert.rejects(rejected, isRconError('auth'));
  await assert.rejects(queued, isRconError('auth'));
  const [reason] = await closed;
  isRconError('auth')(reason);
  assert.equal(rcon.state, 'closed');
  assert.deepEqual(events, ['disconnect auth']);

  await sleep(50);
  // The command and its echo carried the old password; nothing was sent after the rejection, and no reconnect.
  assert.equal(server.failures, 2);
  assert.equal(server.challengeRequests, 1);
  assert.ok(!server.received.some((packet) => packet.text.endsWith('queued')), 'the queued command was sent');
  assert.deepEqual(ran(server), ['before']);
});

test('expired challenge → the command succeeds after one new challenge and ran once; a second Bad challenge → code protocol', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const rcon = await f.connect(server);
  assert.equal(server.challengeRequests, 1);

  server.expireChallenges(); // as a restarted server
  assert.equal(await rcon.send('after restart'), 'ran after restart');
  assert.equal(server.challengeRequests, 2);
  assert.deepEqual(ran(server), ['after restart']);

  // The command, its echo, and both again with a fresh challenge: all four are turned down.
  server.badChallenges = 4;
  await assert.rejects(rcon.send('never runs'), (error) => {
    isRconError('protocol')(error);
    assert.match((error as Error).message, /challenge/);
    return true;
  });
  assert.equal(server.badChallenges, 0);
  assert.deepEqual(ran(server), ['after restart']);
  // The session stays up: the next command works.
  assert.equal(rcon.state, 'open');
  assert.equal(await rcon.send('works again'), 'ran works again');
  assert.deepEqual(ran(server), ['after restart', 'works again']);
});

test('a Bad challenge answering the login echo fetches a new challenge once; a second one rejects connect with protocol', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.badChallenges = 1;
  const rcon = await f.connect(server);
  assert.equal(server.challengeRequests, 2);
  assert.equal(await rcon.send('status'), 'ran status');

  const stubborn = await f.server();
  stubborn.badChallenges = Infinity;
  await assert.rejects(f.connect(stubborn), isRconError('protocol'));
  assert.equal(stubborn.received.filter((packet) => packet.text.startsWith('rcon')).length, 2);
});

test('a server restarted while a command waits: that command times out; the next, sent with the old challenge, is sent again with a new one and runs once', async (t) => {
  const f = fixture(t);
  let restart!: () => void;
  const restarting = new Promise<void>((resolve) => (restart = resolve));
  const server = await f.server({ delay: (command) => (command === 'during restart' ? restarting : 0) });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  await assert.rejects(rcon.send('during restart', { timeout: 100 }), isRconError('timeout'));
  // The next command goes out at once, with the challenge the restarted server no longer knows.
  const next = rcon.send('next');
  await until(() => server.received.some((packet) => packet.text.endsWith('next')));
  server.expireChallenges();
  restart();
  assert.equal(await next, 'ran next');
  assert.deepEqual(ran(server), ['during restart', 'next']);
  assert.equal(await rcon.send('after'), 'ran after');
  assert.equal(disconnects, 0);
});

test('a lost reply packet → timeout, then the next command gets only its own output', async (t) => {
  const f = fixture(t);
  const long = 'y'.repeat(SPLIT * 2 + 100);
  const server = await f.server({ reply: (command) => (command.startsWith('long') ? long : `ran ${command}`) });
  const rcon = await f.connect(server, { timeout: 5_000 });

  // The only packet of the reply is lost. Every command gets at least one packet, so the echo's answer arriving
  // first means one was lost, without waiting for the timeout.
  server.fault(answers('lost'), { kind: 'drop' });
  const started = performance.now();
  await assert.rejects(rcon.send('lost'), isRconError('timeout'));
  assert.ok(performance.now() - started < 1_000, 'it waited for the timeout');
  assert.equal(await rcon.send('next'), 'ran next');

  // One fragment of a split packet is lost: its packet can't be put together, so the reply is incomplete.
  server.fault((packet) => packet.command === 'long 1' && packet.fragment?.number === 1, { kind: 'drop' });
  await assert.rejects(rcon.send('long 1'), isRconError('timeout'));
  assert.equal(await rcon.send('next 1'), 'ran next 1');
  // The last fragment of the last split packet is lost.
  let fragmentsLeft = 4;
  const lastFragment = (packet: Outgoing) =>
    packet.command === 'long 2' && packet.fragment !== undefined && --fragmentsLeft === 0;
  server.fault(lastFragment, { kind: 'drop' });
  await assert.rejects(rcon.send('long 2'), isRconError('timeout'));
  assert.equal(await rcon.send('long 3'), long);
  assert.deepEqual(ran(server), ['lost', 'next', 'long 1', 'next 1', 'long 2', 'long 3']);
  assert.equal(rcon.state, 'open');
});

test('a lost echo token followed by the next token → the waiting command rejects timeout, never mixed output', async (t) => {
  const f = fixture(t);
  const server = await f.server({ reply: (command) => `output of ${command}` });
  const rcon = await f.connect(server, { timeout: 5_000 });
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);

  server.fault(markerAfter('A'), { kind: 'drop' });
  // A's output arrives, but not the echo that ends it, so A times out.
  await assert.rejects(rcon.send('A', { timeout: 200 }), isRconError('timeout'));
  // B's output is discarded while the client waits for A's echo; B's own echo shows A's was lost.
  const started = performance.now();
  const b = await rejection(rcon.send('B'));
  isRconError('timeout')(b);
  assert.ok(performance.now() - started < 1_000, 'B waited for its timeout');
  assert.equal(await rcon.send('C'), 'output of C');
  assert.deepEqual(ran(server), ['A', 'B', 'C']);
  // The server still answered the probe after A's timeout.
  assert.equal(disconnects, 0);
  assert.equal(rcon.state, 'open');
});

test("a timed-out command's late output is discarded; the next command gets only its own", async (t) => {
  const f = fixture(t);
  const late = 'late output\n'.repeat(400); // several packets
  const server = await f.server({
    delay: (command) => (command === 'slow' ? 300 : 0),
    reply: (command) => (command === 'slow' ? late : `ran ${command}`),
  });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  await assert.rejects(rcon.send('slow', { timeout: 100 }), isRconError('timeout'));
  // Sent while the server is still busy with `slow`, so the late output arrives first.
  assert.equal(await rcon.send('next'), 'ran next');
  assert.equal(await rcon.send('after'), 'ran after');
  assert.deepEqual(ran(server), ['slow', 'next', 'after']);
  assert.equal(disconnects, 0);
});

test('send() cancelled through its own AbortSignal rejects with the reason at once; its late output is discarded', async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({
    delay: (command) => (command === 'held' ? held : 0),
    reply: (command) => (command === 'held' ? 'late output '.repeat(500) : `ran ${command}`),
  });
  const rcon = await f.connect(server);

  const controller = new AbortController();
  const cancelled = rcon.send('held', { signal: controller.signal });
  await until(() => server.executed.includes('held'));
  const reason = new Error('the user gave up');
  controller.abort(reason);
  await assert.rejects(cancelled, (error) => error === reason);

  const next = rcon.send('next');
  release();
  assert.equal(await next, 'ran next');

  // An already-aborted signal rejects before anything is sent.
  const before = server.received.length;
  await assert.rejects(rcon.send('never', { signal: AbortSignal.abort(reason) }), (error) => error === reason);
  assert.equal(server.received.length, before);
  assert.deepEqual(ran(server), ['held', 'next']);
});

test('server stops answering → probe fails → disconnect; server back → reconnect', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const rcon = await f.connect(server, { probeTimeout: 100 });
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  const disconnected = once(rcon, 'disconnect');

  server.answering = false;
  await assert.rejects(rcon.send('unanswered', { timeout: 100 }), isRconError('timeout'));
  const [error] = (await disconnected) as [RconError];
  isRconError('timeout')(error);
  assert.equal(rcon.state, 'reconnecting');

  // A command sent while reconnecting waits for the new session.
  const queued = rcon.send('queued', { timeout: 5_000 });
  await sleep(200);
  assert.equal(rcon.state, 'reconnecting');
  const reconnected = once(rcon, 'reconnect');
  server.answering = true;
  await reconnected;
  assert.equal(await queued, 'ran queued');
  assert.deepEqual(events, ['disconnect timeout', 'reconnect']);
  assert.deepEqual(ran(server), ['queued']);
});

test('connections made with one goldsrc() object, as with a preset, and each reconnect use echo tokens of their own', async (t) => {
  const f = fixture(t);
  // One protocol object for connections to two servers: neither server learns the tokens used with the other, which
  // would let anyone who can spoof that server's address forge an echo, nor how many commands went to it.
  const protocol = goldsrc({ probeTimeout: 100 });
  const [a, b] = await Promise.all([f.server(), f.server()]);
  const toA = await f.connect(a, { protocol });
  const toB = await f.connect(b, { protocol });
  assert.equal(await toA.send('status'), 'ran status');
  assert.equal(await toB.send('status'), 'ran status');

  // A reconnect is a session of its own, with tokens of its own; it works as before.
  const disconnected = once(toA, 'disconnect');
  a.answering = false;
  await assert.rejects(toA.send('unanswered', { timeout: 100 }), isRconError('timeout'));
  await disconnected;
  const reconnected = once(toA, 'reconnect');
  a.answering = true;
  await reconnected;
  assert.equal(await toA.send('again'), 'ran again');
  assert.deepEqual(ran(a), ['status', 'again']);

  // Each session's tokens share a prefix no other session has, and count from 1, the login check's.
  const seenByA = echoTokens(a.executed);
  const seenByB = echoTokens(b.executed);
  assert.deepEqual([...seenByA.values()], [[1, 2], [1, 2]]);
  assert.deepEqual([...seenByB.values()], [[1, 2]]);
  const prefixes = [...seenByA.keys(), ...seenByB.keys()];
  assert.equal(new Set(prefixes).size, 3, prefixes.join(' '));
});

test("the server's port closes → the ICMP answer drops the connection, and the command in flight rejects closed; back on the same port → reconnect", async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const { port } = server;
  const rcon = await f.connect(server, { probeTimeout: 300 });
  const disconnected = once(rcon, 'disconnect');
  const failures: ReconnectFailure[] = [];
  rcon.on('reconnectFailed', (failure) => failures.push(failure));
  await server.close();
  // The command's packets get an ICMP answer, and so does the probe that sets off.
  const inFlight = rejection(rcon.send('in flight', { timeout: 2_000 }));
  // Settled here: on one path below it fails with the drop, and nothing else would handle that.
  const queued = rcon.send('queued', { timeout: 10_000 }).then(
    (reply) => ({ reply }),
    (error: unknown) => ({ error }),
  );
  const [error] = (await disconnected) as [RconError];
  const rejected = await inFlight;
  // Linux reports each ICMP answer. Elsewhere an answer may go unreported. In CI, macOS reported the command's but not
  // the probe's, so the probe timed out; Windows reports none, so the command timed out first, then the probe.
  const linux = process.platform === 'linux';
  if (linux || error.code !== 'timeout') isRconError('refused')(error);
  else assert.match(error.message, /did not answer within 300 ms/);
  const commandTimedOut = !linux && (rejected as RconError).code === 'timeout';
  if (!commandTimedOut) {
    isRconError('closed')(rejected);
    assert.equal((rejected as RconError).cause, error);
  }
  // Each attempt while the port is closed fails, and says so; GoldSrc puts the password in every packet, and no event
  // carries it.
  await until(() => failures.length >= 2, 5_000);
  assert.deepEqual(
    failures.slice(0, 2).map((failure) => failure.attempt),
    [1, 2],
  );
  for (const failure of failures) {
    assert.ok(failure.error instanceof RconError);
    assertNoSecret(failure.error, password);
    assert.ok(!inspect(failure, { depth: Infinity }).includes(password));
  }

  const back = await GoldSrcServer.start({ password, port });
  t.after(() => back.close());
  await once(rcon, 'reconnect');
  if (commandTimedOut) {
    // GoldSrc sends the next command as soon as one times out, so `queued` went to the closed port before the drop,
    // and fails with it: as far as the library knows, it may have run.
    const { error: failed } = (await queued) as { error: unknown };
    isRconError('closed')(failed);
    assert.deepEqual(ran(back), []);
  } else {
    assert.deepEqual(await queued, { reply: 'ran queued' });
    assert.deepEqual(ran(back), ['queued']);
  }
});

test('a command over the limit, or containing a newline or a NUL, rejects before sending; a password with " is a TypeError at connect', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.nextChallenge = () => 2_147_483_647; // the longest challenge, ten digits
  const rcon = await f.connect(server);
  // 511 bytes after the header: `rcon <10 digits> "<password>" <command>`.
  const limit = MAX_RCON_LINE - 19 - Buffer.byteLength(password);
  const longest = 'x'.repeat(limit);
  assert.equal(await rcon.send(longest), `ran ${longest}`);
  assert.equal(server.received.find((packet) => packet.text.endsWith(longest))?.length, 4 + MAX_RCON_LINE);

  const received = server.received.length;
  const namesTheLimit = (error: unknown) => {
    assert.ok(error instanceof RangeError, `expected a RangeError, got ${inspect(error)}`);
    assert.match(error.message, /492 bytes/);
    // The limit for this password would tell the password's length.
    assert.doesNotMatch(error.message, new RegExp(`\\b${limit}\\b`));
    assertNoSecret(error, password);
    return true;
  };
  await assert.rejects(rcon.send('x'.repeat(limit + 1)), namesTheLimit);
  // One character short of the limit, but one byte over: the limit counts bytes.
  await assert.rejects(rcon.send(`${'x'.repeat(limit - 1)}é`), namesTheLimit);
  await assert.rejects(rcon.send('x'.repeat(493)), namesTheLimit);
  await assert.rejects(rcon.send('say a\nb'), TypeError);
  await assert.rejects(rcon.send('say a\0b'), TypeError);
  assert.equal(server.received.length, received, 'a rejected command was sent');
  assert.equal(rcon.state, 'open');
  assert.equal(await rcon.send('still works'), 'ran still works');
  assert.deepEqual(server.violations, []);

  // Passwords the rcon packet can't carry: TypeErrors at connect, before anything is sent.
  const unused = await f.server();
  for (const bad of ['pass"word', 'pass\nword', 'pass\0word']) {
    await assert.rejects(f.connect(unused, { password: bad }), (error) => {
      assert.ok(error instanceof TypeError, inspect(error));
      assertNoSecret(error, bad);
      return true;
    });
  }
  // A Latin-1 ÿ is the byte 0xFF, where ReHLDS stops reading the line.
  await assert.rejects(f.connect(unused, { password: 'passÿword', encoding: 'latin1' }), TypeError);
  const over453 = (error: unknown) => error instanceof RangeError && /453 bytes/.test(error.message);
  await assert.rejects(f.connect(unused, { password: 'p'.repeat(454) }), over453);
  assert.equal(unused.received.length, 0);
});

test('a command over the limit for this password rejects at once, also with a command in flight or while reconnecting', async (t) => {
  const f = fixture(t);
  const long = 'p'.repeat(400);
  const limit = 492 - 400;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ password: long, delay: (command) => (command === 'held' ? held : 0) });
  const rcon = await f.connect(server, { password: long });
  const atOnce = async (send: Promise<string>) => {
    const started = performance.now();
    await assert.rejects(send, (error) => {
      assert.ok(error instanceof RangeError, `expected a RangeError, got ${inspect(error)}`);
      assert.match(error.message, /492 bytes/);
      assert.doesNotMatch(error.message, new RegExp(`\\b${limit}\\b`));
      assertNoSecret(error, long);
      return true;
    });
    // Without the check before queueing, it would wait for the command in flight, or for the reconnect, which only
    // comes once the test lets them finish.
    const waited = performance.now() - started;
    assert.ok(waited < 1_000, `it waited ${waited} ms`);
  };

  const inFlight = rcon.send('held');
  await until(() => server.received.some((packet) => commandOf(packet.text) === 'held'));
  await atOnce(rcon.send('x'.repeat(limit + 1)));
  release();
  assert.equal(await inFlight, 'ran held');

  server.answering = false; // so that the reconnect's probes go unanswered
  server.inject(Buffer.from('not GoldSrc')); // drops the connection
  await until(() => rcon.state === 'reconnecting');
  await atOnce(rcon.send('x'.repeat(limit + 1)));
  server.answering = true;
  const longest = 'x'.repeat(limit);
  assert.equal(await rcon.send(longest), `ran ${longest}`);
  assert.deepEqual(server.violations, []);
});

test('the longest password that fits leaves room for the echo marker', async (t) => {
  const f = fixture(t);
  const longest = 'p'.repeat(453);
  const server = await f.server({ password: longest });
  server.nextChallenge = () => 2_147_483_647;
  const rcon = await f.connect(server, { password: longest });
  assert.equal(await rcon.send('status'), 'ran status');
  assert.deepEqual(server.violations, []);
});

test('an emoji straddling a packet split decodes intact', async (t) => {
  const f = fixture(t);
  // The emoji's four bytes straddle the 1,399-byte split between two answer packets...
  const acrossPackets = `${'a'.repeat(SPLIT - 2)}😀${'b'.repeat(10)}`;
  // ...or the split of one packet into fragments: a fragment holds 1,391 bytes of the packet, whose first five are the
  // header and the `l`.
  const acrossFragments = `${'c'.repeat(FRAGMENT - 5 - 2)}😀${'d'.repeat(20)}`;
  const replies: Record<string, string> = { packets: acrossPackets, fragments: acrossFragments };
  const server = await f.server({ reply: (command) => replies[command]! });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('packets'), acrossPackets);
  assert.equal(await rcon.send('fragments'), acrossFragments);
});

test('a duplicated echo-token packet arriving late does not end the next command early', async (t) => {
  const f = fixture(t);
  const second = 'z'.repeat(SPLIT * 2 + 10); // three packets
  const server = await f.server({ reply: (command) => (command === 'second' ? second : `ran ${command}`) });
  const rcon = await f.connect(server);
  // The echo ending `first` arrives twice: on time, and again after the first packet of `second`'s reply.
  const firstPacketOfSecond = (packet: Outgoing) =>
    packet.command === 'second' &&
    (packet.fragment === undefined || packet.fragment.number === packet.fragment.count - 1);
  server.fault(markerAfter('first'), { kind: 'duplicate', after: firstPacketOfSecond });
  assert.equal(await rcon.send('first'), 'ran first');
  assert.equal(await rcon.send('second'), second);
  assert.equal(await rcon.send('third'), 'ran third');
  assert.equal(server.released.length, 1);
});

/** A fragment of a split packet, as NET_SendLong sends it, with a payload of `payload` (or 100 `x`s). */
function fragment(sequence: number, number: number, count: number, payload = Buffer.from('x'.repeat(100))): Buffer {
  const header = Buffer.alloc(9);
  header.writeInt32LE(-2, 0);
  header.writeInt32LE(sequence, 4);
  header[8] = (number << 4) | count;
  return Buffer.concat([header, payload]);
}

/** An answer packet with `text`, split into fragments numbered `sequence` as NET_SendLong splits it. */
function splitPrint(sequence: number, text: string): Buffer[] {
  const packet = Buffer.concat([Buffer.of(0xff, 0xff, 0xff, 0xff, 0x6c), Buffer.from(text), Buffer.of(0, 0)]);
  const count = Math.ceil(packet.length / FRAGMENT);
  return Array.from({ length: count }, (_, number) => {
    const header = Buffer.alloc(9);
    header.writeInt32LE(-2, 0);
    header.writeInt32LE(sequence, 4);
    header[8] = (number << 4) | count;
    return Buffer.concat([header, packet.subarray(number * FRAGMENT, (number + 1) * FRAGMENT)]);
  });
}

test("a stale copy of an earlier echo arriving between two fragments of a reply is ignored: the command gets all its output", async (t) => {
  const f = fixture(t);
  const second = 'z'.repeat(SPLIT); // one packet over 1,400 bytes: two fragments
  const server = await f.server({ reply: (command) => (command === 'second' ? second : `ran ${command}`) });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  const firstFragmentOfSecond = (packet: Outgoing) => packet.command === 'second' && packet.fragment?.number === 0;
  server.fault(markerAfter('first'), { kind: 'duplicate', after: firstFragmentOfSecond });
  assert.equal(await rcon.send('first'), 'ran first');
  assert.equal(await rcon.send('second'), second);
  assert.deepEqual(
    server.released.map((packet) => isMarker(packet.command ?? '')),
    [true],
    'the copy went out between the fragments',
  );
  assert.equal(await rcon.send('third'), 'ran third');
  assert.equal(disconnects, 0);
});

test('a stale copy of an older split fragment arriving mid-reply is ignored: the command gets all its output', async (t) => {
  const f = fixture(t);
  const first = 'a'.repeat(SPLIT * 2); // two split packets
  const second = 'b'.repeat(SPLIT); // one split packet
  const replies: Record<string, string> = { first, second };
  const server = await f.server({ reply: (command) => replies[command] ?? `ran ${command}` });
  const rcon = await f.connect(server);
  // The first fragment of `first`'s first split packet comes again, between the two fragments of `second`'s. Not
  // the last split packet's, which a client would recognize by remembering only the last.
  let firstSeen = false;
  const firstFragmentOfFirst = (packet: Outgoing) => {
    if (packet.command !== 'first' || packet.fragment?.number !== 0 || firstSeen) return false;
    return (firstSeen = true);
  };
  const firstFragmentOfSecond = (packet: Outgoing) => packet.command === 'second' && packet.fragment?.number === 0;
  server.fault(firstFragmentOfFirst, { kind: 'duplicate', after: firstFragmentOfSecond });
  assert.equal(await rcon.send('first'), first);
  assert.equal(await rcon.send('second'), second);
  assert.equal(server.released.length, 1);
  assert.equal(await rcon.send('third'), 'ran third');
});

test('a fragment that reuses a split packet\'s number with other bytes fails the reply as lost: it is never ignored', async (t) => {
  const f = fixture(t);
  const long = 'l'.repeat(SPLIT); // one split packet, the server's first: number 1
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({
    reply: (command) => (command === 'long' ? long : `ran ${command}`),
    delay: (command) => (command === 'second' ? held : 0),
  });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('long'), long);
  const second = rcon.send('second');
  await until(() => server.executed.includes('second'));
  // Not a copy of what arrived as number 1: part of a packet that never gets whole, which `second`'s reply can't be
  // told apart from.
  server.inject(splitPrint(1, 'n'.repeat(SPLIT))[0]!);
  await sleep(50);
  release();
  await assert.rejects(second, isRconError('timeout'));
  assert.equal(await rcon.send('third'), 'ran third');
});

test('a split packet arriving between commands is never part of the next reply, also when it gets whole during it', async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ delay: (command) => (command === 'third' ? held : 0) });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  assert.equal(await rcon.send('first'), 'ran first');
  // Half a packet between two commands is left behind by the next one, which it can't be part of.
  const [start, end] = splitPrint(1_000_000, 's'.repeat(SPLIT));
  server.inject(start!);
  await sleep(50);
  assert.equal(await rcon.send('second'), 'ran second');
  // Its other half, arriving during a reply, would make it whole: the reply fails rather than get output that isn't
  // its own.
  const third = rcon.send('third');
  await until(() => server.executed.includes('third'));
  server.inject(end!);
  await sleep(50);
  release();
  await assert.rejects(third, isRconError('timeout'));
  assert.equal(await rcon.send('fourth'), 'ran fourth');
  assert.equal(disconnects, 0);
});

test("a split fragment longer than NET_SendLong sends isn't GoldSrc's and drops the connection; one of exactly the most is put together", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ delay: (command) => (command === 'held' ? held : 0) });
  const rcon = await f.connect(server);
  const drops: unknown[] = [];
  rcon.on('disconnect', (error) => drops.push(error));
  const reconnected = once(rcon, 'reconnect');

  // The most: the first fragment of a print packet over 1,400 bytes is 1,400 bytes, 1,391 of them the packet's.
  const text = 'm'.repeat(SPLIT);
  const fragments = splitPrint(1_000_000, text);
  assert.deepEqual(
    fragments.map((datagram) => datagram.length),
    [9 + FRAGMENT, 9 + 5 + SPLIT + 2 - FRAGMENT],
  );
  const pending = rcon.send('held');
  await until(() => server.executed.includes('held'));
  for (const datagram of fragments) server.inject(datagram);
  await sleep(50);
  release();
  assert.equal(await pending, `${text}ran held`, 'the packet was not put together into the reply');
  assert.equal(drops.length, 0);

  // One byte more.
  const payload = Buffer.alloc(FRAGMENT + 1, 'OVERSIZE-PAYLOAD-');
  server.inject(fragment(1_000_001, 0, 2, payload));
  await until(() => drops.length === 1);
  const [error] = drops as [RconError];
  isRconError('protocol')(error);
  assertNoSecret(error, 'OVERSIZE-PAYLOAD');
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after');
});

test('a session remembers its last 16 split packets: a copy of a fragment of an older one is taken as new', async (t) => {
  const f = fixture(t);
  const held: Record<string, Promise<void>> = {};
  const release: Record<string, () => void> = {};
  for (const command of ['second', 'third']) held[command] = new Promise<void>((resolve) => (release[command] = resolve));
  const server = await f.server({ delay: (command) => held[command] ?? 0 });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('first'), 'ran first');
  // Seventeen split packets, each missing its second fragment, between two commands: the first is forgotten. (Their
  // bytes are 'A', 'B', …: a first fragment whose byte 9 were under its count would read as Sven Co-op's header.)
  const copies = Array.from({ length: 17 }, (_, i) => fragment(1_000_000 + i, 0, 2, Buffer.alloc(FRAGMENT, 0x41 + i)));
  for (const datagram of copies) server.inject(datagram);
  await sleep(50);

  // The oldest packet remembered: a copy of its fragment is ignored.
  const second = rcon.send('second');
  await until(() => server.executed.includes('second'));
  server.inject(copies[1]!);
  await sleep(50);
  release.second!();
  assert.equal(await second, 'ran second');

  // The one before: forgotten, so its fragment is part of a new packet that never gets whole.
  const third = rcon.send('third');
  await until(() => server.executed.includes('third'));
  server.inject(copies[0]!);
  await sleep(50);
  release.third!();
  await assert.rejects(third, isRconError('timeout'));
  assert.equal(await rcon.send('fourth'), 'ran fourth');
});

test("a server that prints Bad challenge after each reject packet, as ReHLDS's source reads: at the login and mid-session, the command goes again once, its output is clean, and a lone reject packet mid-reply changes nothing", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ printsBadChallenge: true, delay: (command) => (command === 'held' ? held : 0) });
  server.badChallenges = 1; // the login's echo
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  server.expireChallenges(); // the command and its echo
  assert.equal(await rcon.send('cmd'), 'ran cmd');
  assert.equal(server.received.filter((packet) => commandOf(packet.text) === 'cmd').length, 2, 'sent again once');
  assert.equal(server.challengeRequests, 3, 'the login probe, then one new challenge for each Bad challenge');

  // Each Bad challenge came right after a reject packet.
  const rejects = server.sent.filter((packet) => packet.kind === 'reject');
  assert.equal(rejects.length, 3);
  for (const reject of rejects) {
    assert.equal(reject.text, NO_CHALLENGE);
    assert.equal(server.sent[reject.index]!.text, BAD_CHALLENGE); // `index` counts from 1: the next datagram
  }
  // A lone reject packet, in Valve HLDS's form, in the middle of a reply: a stray copy, which changes nothing.
  const pending = rcon.send('held');
  await until(() => server.executed.includes('held'));
  server.inject(Buffer.concat([Buffer.of(0xff, 0xff, 0xff, 0xff), Buffer.from('9Bad challenge.\n'), Buffer.of(0)]));
  await sleep(50);
  release();
  assert.equal(await pending, 'ran held');
  assert.deepEqual(ran(server), ['cmd', 'held']);
  assert.equal(disconnects, 0);
});

test('Valve HLDS answers a forgotten challenge with the reject packet alone: the login, and the first command after a restart, go again once with a new challenge and run once', async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ flavor: 'hlds', delay: (command) => (command === 'held' ? held : 0) });
  server.badChallenges = 1; // the login's echo
  const rcon = await f.connect(server, { timeout: 2_000 });
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);

  server.restart(); // the command and its echo each get the reject packet, and nothing else
  assert.equal(await rcon.send('cmd'), 'ran cmd');
  assert.equal(await rcon.send('next'), 'ran next');
  assert.equal(server.received.filter((packet) => commandOf(packet.text) === 'cmd').length, 2, 'sent again once');
  assert.equal(server.challengeRequests, 3, 'the login probe, then one new challenge for each Bad challenge');
  const rejects = server.sent.filter((packet) => packet.kind === 'reject');
  assert.equal(rejects.length, 3, 'the login echo, then the command and its echo');
  assert.ok(rejects.every((packet) => packet.text === HLDS_BAD_CHALLENGE));
  assert.ok(!server.sent.some((packet) => packet.text === BAD_CHALLENGE), 'Valve HLDS prints no Bad challenge');

  // One reject packet alone, as a stray copy, while a command runs: the command isn't sent again, and runs once.
  const pending = rcon.send('held');
  await until(() => server.executed.includes('held'));
  server.inject(Buffer.concat([Buffer.of(0xff, 0xff, 0xff, 0xff), Buffer.from(`9${HLDS_BAD_CHALLENGE}`), Buffer.of(0)]));
  await sleep(50);
  release();
  assert.equal(await pending, 'ran held');
  assert.deepEqual(ran(server), ['cmd', 'next', 'held']);
  assert.equal(disconnects, 0);
});

test('Valve HLDS: after a command timed out while the server was down, the first command after its restart, which only reject packets answer, goes again once and runs', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'hlds' });
  const rcon = await f.connect(server, { timeout: 300 });
  server.answersRcon = false; // down: its rcon packets get no answer, but challenge requests do
  await assert.rejects(rcon.send('lost'), isRconError('timeout'));
  await until(() => server.challengeRequests === 2); // the probe after the timeout: the same challenge
  await sleep(50);
  server.restart();
  server.answersRcon = true;
  // Sent with the challenge from before the restart, while the timed-out command's echo is still awaited.
  assert.equal(await rcon.send('next', { timeout: 2_000 }), 'ran next');
  assert.equal(server.received.filter((packet) => commandOf(packet.text) === 'next').length, 2, 'sent again once');
  assert.deepEqual(ran(server), ['next']);
  assert.equal(await rcon.send('after'), 'ran after');
});

test("Sven Co-op's split header (a byte with the count, then one with the number): long replies arrive whole, also in a burst and with fragments delivered twice", async (t) => {
  const f = fixture(t);
  const long = 'l'.repeat(SPLIT * 3 + 500); // four answer packets, three of them split in two
  const server = await f.server({ splitHeader: 'sven', reply: (command) => (command.startsWith('long') ? long : `ran ${command}`) });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('long'), long);
  const fragments = server.sent.filter((packet) => packet.fragment !== undefined);
  assert.equal(fragments.length, 6, 'three split packets of two fragments');
  server.fault((packet) => packet.fragment?.number === 1, { kind: 'duplicate' });
  const replies = await Promise.all(['long 1', 'short', 'long 2'].map((command) => rcon.send(command)));
  assert.deepEqual(replies, [long, 'ran short', long]);
  assert.deepEqual(ran(server), ['long', 'long 1', 'short', 'long 2']);
});

test("a Sven Co-op split packet of 16 fragments or more, whose header reads as GoldSrc's, fails the reply: it never lands in one", async (t) => {
  // Such a fragment's byte 8, the count, is 16 or more, so it reads as GoldSrc's header: the count in the low nibble,
  // and the fragment's number, at least 1, in the high one. The fragments put together would be a print packet.
  const svenFragments = (sequence: number, count: number): Buffer[] => {
    const size = 1_390;
    const text = 'i'.repeat(count * size - 7);
    const packet = Buffer.concat([Buffer.of(0xff, 0xff, 0xff, 0xff, 0x6c), Buffer.from(text), Buffer.of(0, 0)]);
    return Array.from({ length: count }, (_, number) => {
      const header = Buffer.alloc(10);
      header.writeInt32LE(-2, 0);
      header.writeInt32LE(sequence, 4);
      header[8] = count;
      header[9] = number;
      return Buffer.concat([header, packet.subarray(number * size, (number + 1) * size)]);
    });
  };
  // 16 reads as a count of 0, and 17 as fragment 1 of 1: neither is GoldSrc's, which drops the connection. 18 and 40
  // read as fragments 1 of 2 and 2 of 8, again and again, so the packet never gets whole and the reply fails as lost.
  for (const [count, dropped] of [[16, true], [17, true], [18, false], [40, false]] as const) {
    const f = fixture(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({ delay: (command) => (command === 'second' ? held : 0) });
    const rcon = await f.connect(server);
    const disconnects: RconErrorCode[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error.code));
    const second = rejection(rcon.send('second')); // a drop rejects it at once
    await until(() => server.executed.includes('second'));
    for (const data of svenFragments(5_000 + count, count)) server.inject(data);
    await sleep(50);
    release();
    const error = await second;
    if (dropped) {
      isRconError('closed')(error);
      assert.deepEqual(disconnects, ['protocol'], `${count} fragments`);
    } else {
      isRconError('timeout')(error);
      assert.match(`${error}`, /Part of the reply was lost on the network/, `${count} fragments`);
      assert.deepEqual(disconnects, [], `${count} fragments`);
    }
    assert.equal(await rcon.send('third'), 'ran third', `${count} fragments`);
  }
});

test('a reply marked lost before a Bad challenge is not lost once the command is sent again', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const rcon = await f.connect(server);
  // The command and its echo get Bad challenge, held back for a moment; meanwhile a split packet arrives that never
  // gets whole, which marks the waiting reply as missing a fragment.
  server.badChallenges = 2;
  const isBadChallenge = (packet: Outgoing) => packet.kind === 'reject';
  server.fault(isBadChallenge, { kind: 'delay', ms: 300 });
  server.fault(isBadChallenge, { kind: 'delay', ms: 300 });
  const sending = rcon.send('target');
  await until(() => server.sent.filter(isBadChallenge).length === 2);
  server.inject(fragment(1_000_000, 0, 2));
  server.inject(fragment(1_000_001, 0, 2)); // a new split packet: the one before lost a fragment
  assert.equal(await sending, 'ran target');
  assert.deepEqual(ran(server), ['target']);
});

test('after a restart, which numbers split packets from the start again, long replies still arrive whole', async (t) => {
  const f = fixture(t);
  const long = 'l'.repeat(SPLIT * 3); // three split packets
  const server = await f.server({ reply: (command) => (command.startsWith('long') ? long : `ran ${command}`) });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('long 1'), long);
  assert.equal(await rcon.send('long 2'), long);
  server.restart(); // the next command gets Bad challenge, and the next split packet is numbered 1 again
  // The same text in packets with the same numbers: only the new challenge tells them from copies of the old ones.
  assert.equal(await rcon.send('long 3'), long);
  assert.deepEqual(ran(server), ['long 1', 'long 2', 'long 3']);
});

test('a restart learnt only through the probe after a timeout: long replies still arrive whole, never cut short', async (t) => {
  const f = fixture(t);
  const long = 'l'.repeat(SPLIT * 3); // three split packets
  const tail = `${'a'.repeat(SPLIT)}${'b'.repeat(SPLIT)}tail`; // two split packets, then a short one
  const replies: Record<string, string> = { long, tail };
  const server = await f.server({ reply: (command) => replies[command] ?? `ran ${command}` });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  assert.equal(await rcon.send('long'), long);
  // The server hangs, and A dies with it; it comes back restarted, and the probe after A's timeout gets its new
  // challenge. No Bad challenge ever arrives.
  server.answering = false;
  const a = rcon.send('A', { timeout: 200 });
  await until(() => server.received.some((packet) => commandOf(packet.text) === 'A'));
  server.restart();
  server.answering = true;
  await assert.rejects(a, isRconError('timeout'));
  await challengesAnswered(server, 2);
  // B's output is discarded while the client waits for A's echo, which died with the old process; B's own echo shows
  // that, and B fails rather than risk mixed output.
  await assert.rejects(rcon.send('B'), isRconError('timeout'));
  assert.equal(await rcon.send('tail'), tail);
  assert.equal(await rcon.send('long'), long); // the same text and numbers as before the restart
  assert.ok(!server.sent.some((packet) => packet.text === BAD_CHALLENGE), 'the restart showed as a Bad challenge');
  assert.equal(server.violations.length, 0);
  assert.equal(disconnects, 0);
});

test('a restart between a command and its echo: the echo gets Bad challenge after the output, and later long replies still arrive whole', async (t) => {
  const f = fixture(t);
  const long = 'l'.repeat(SPLIT * 3); // three split packets
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({
    reply: (command) => (command === 'long' ? long : `ran ${command}`),
    delay: (command) => (command === 'held' ? held : 0),
  });
  const rcon = await f.connect(server);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  assert.equal(await rcon.send('long'), long);
  const heldReply = rcon.send('held', { timeout: 500 });
  await until(() => server.executed.includes('held'));
  server.restart(); // `held` was let in; its echo, still queued, gets Bad challenge
  release();
  await assert.rejects(heldReply, isRconError('timeout')); // its echo never came back
  await challengesAnswered(server, 2); // the probe after the timeout got the new challenge
  // As after any lost echo, the next command's own echo shows its output was discarded with `held`'s.
  await assert.rejects(rcon.send('next'), isRconError('timeout'));
  assert.equal(await rcon.send('long'), long); // the same text and numbers as before the restart
  assert.deepEqual(ran(server), ['long', 'held', 'next', 'long']);
  const answers = server.sent.filter((packet) => packet.kind === 'print' || packet.kind === 'reject');
  const afterHeld = answers[answers.findIndex((packet) => packet.text === 'ran held') + 1];
  assert.deepEqual([afterHeld?.kind, afterHeld?.text], ['reject', NO_CHALLENGE], "the Bad challenge didn't follow the output");
  assert.equal(server.sent.filter((packet) => packet.kind === 'reject').length, 1);
  assert.equal(disconnects, 0);
});

test('latin1 encoding decodes 0xE9 as é', async (t) => {
  const f = fixture(t);
  const server = await f.server({ encoding: 'latin1', reply: (command) => `${command} café` });
  const rcon = await f.connect(server, { encoding: 'latin1' });
  assert.equal(await rcon.send('say é'), 'say é café');
  assert.deepEqual(ran(server), ['say é']);
  // A character Latin-1 can't carry is a TypeError, never a silently changed byte.
  await assert.rejects(rcon.send('say 5 €'), (error) => error instanceof TypeError && /'latin1'/.test(error.message));
});

test("host: 'localhost' with the server on 127.0.0.1 works", async (t) => {
  const f = fixture(t);
  const server = await f.server({ host: '127.0.0.1' });
  const rcon = await f.connect(server, { host: 'localhost' });
  assert.equal(await rcon.send('status'), 'ran status');
});

test('connect: nothing listening → refused; no answer → timeout; a name that does not resolve → refused', async (t) => {
  const f = fixture(t);
  const base = { host: '127.0.0.1', password, protocol: goldsrc({ probeTimeout: 200 }) };
  const before = await udpHandles();
  await assert.rejects(connect({ ...base, port: await freePort() }), (error) => {
    if (process.platform === 'win32' && (error as RconError).code === 'timeout') return true;
    return isRconError('refused')(error);
  });
  const silent = await f.server();
  silent.answering = false;
  await assert.rejects(connect({ ...base, port: silent.port }), isRconError('timeout'));
  await assert.rejects(connect({ ...base, host: 'name.invalid', port: 27015 }), isRconError('refused'));
  assert.equal(await udpHandles(), before + 1, 'a socket was left open'); // + the silent server's
});

test('connectTimeout, or an aborted signal, during the login rejects at once and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.answersRcon = false; // answers the challenge request, never the login's echo
  const before = await udpHandles();
  const options = { host: '127.0.0.1', port: server.port, password, protocol: goldsrc() };
  const started = performance.now();
  await assert.rejects(connect({ ...options, connectTimeout: 100 }), isRconError('timeout'));
  assert.ok(performance.now() - started < 1_000);
  assert.equal(await udpHandles(), before);

  const controller = new AbortController();
  const connecting = connect({ ...options, signal: controller.signal });
  const rconPackets = () => server.received.filter((packet) => packet.text.startsWith('rcon')).length;
  await until(() => rconPackets() === 2); // the second login's echo is out
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(connecting, (error) => error === reason);
  assert.equal(await udpHandles(), before);
});

test('close() with a command in flight, while reconnecting, during a reconnect\'s probe and during its login resolves at once', async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0) });
  const before = await udpHandles();

  // A command in flight.
  const rcon = await f.connect(server);
  const pending = rcon.send('hangs');
  await until(() => server.executed.includes('hangs'));
  let started = performance.now();
  await rcon.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the command, whose timeout is 10 s');
  await assert.rejects(pending, isRconError('closed'));
  assert.equal(await udpHandles(), before);

  // Waiting to reconnect.
  const other = await f.server();
  const sockets = await udpHandles();
  const second = await f.connect(other, { probeTimeout: 100, reconnect: { initialDelay: 60_000 } });
  const disconnected = once(second, 'disconnect');
  other.answering = false;
  await assert.rejects(second.send('unanswered', { timeout: 50 }), isRconError('timeout'));
  await disconnected;
  assert.equal(second.state, 'reconnecting');
  const queued = second.send('queued');
  started = performance.now();
  await second.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the reconnect, 60 s away');
  await assert.rejects(queued, isRconError('closed'));
  assert.equal(await udpHandles(), sockets);

  // Reconnecting, with each attempt's probe waiting 10 s for an answer that never comes.
  other.answering = true;
  const third = await f.connect(other, { probeTimeout: 10_000, reconnect: { initialDelay: 1, maxDelay: 1 } });
  const dropped = once(third, 'disconnect');
  other.answering = false;
  other.inject(Buffer.from('not GoldSrc')); // drops the connection
  await dropped;
  const probes = other.received.length;
  await until(() => other.received.length > probes); // dropped silently by the server, but received
  started = performance.now();
  await third.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the probe');
  assert.equal(await udpHandles(), sockets);

  // Reconnecting, with the new challenge answered but the login's echo never.
  other.answering = true;
  const fourth = await f.connect(other, { probeTimeout: 100, reconnect: { initialDelay: 1, maxDelay: 1 } });
  const lost = once(fourth, 'disconnect');
  other.answering = false;
  await assert.rejects(fourth.send('unanswered', { timeout: 50 }), isRconError('timeout'));
  await lost;
  const rconPackets = () => other.received.filter((packet) => packet.text.startsWith('rcon')).length;
  const sent = rconPackets();
  other.answersRcon = false;
  other.answering = true;
  await until(() => rconPackets() > sent); // the reconnect's login echo
  assert.equal(fourth.state, 'reconnecting');
  started = performance.now();
  await fourth.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the login, which has 10 s'); // connectTimeout
  assert.equal(await udpHandles(), sockets);
});

test("a packet that isn't GoldSrc's: at the login, connect rejects code protocol; mid-session, the connection drops with protocol", async (t) => {
  const f = fixture(t);
  const junk = await f.raw((_data, reply) => reply(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')));
  await assert.rejects(f.connect(junk), isRconError('protocol'));

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ delay: (command) => (command === 'held' ? held : 0) });
  const rcon = await f.connect(server);
  const disconnected = once(rcon, 'disconnect');
  const reconnected = once(rcon, 'reconnect');
  const pending = rejection(rcon.send('held'));
  await until(() => server.executed.includes('held'));
  server.inject(Buffer.from('RAW-PACKET-BYTES'));
  const [error] = (await disconnected) as [RconError];
  isRconError('protocol')(error);
  const rejected = await pending;
  isRconError('closed')(rejected);
  assert.equal((rejected as RconError).cause, error);
  assertNoSecret(error, 'RAW-PACKET-BYTES');
  release();
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after');
});

test('a reply that fails to decode ends the session with code protocol, and nothing escapes the socket listener', async (t) => {
  const f = fixture(t);
  // Two packets: the server never decodes a buffer of this length, the client joins them into one.
  const odd = 2_222;
  const server = await f.server({ reply: (command) => (command === 'odd' ? 'z'.repeat(odd) : `ran ${command}`) });
  const rcon = await f.connect(server);
  const disconnected = once(rcon, 'disconnect');
  const reconnected = once(rcon, 'reconnect');
  const toString = Buffer.prototype.toString;
  const decode = t.mock.method(Buffer.prototype, 'toString', function (this: Buffer, ...args: unknown[]) {
    if (this.length === odd) throw new Error('decoding failed');
    return (toString as (...args: unknown[]) => string).apply(this, args);
  });
  const rejected = await rejection(rcon.send('odd'));
  decode.mock.restore();
  const [error] = (await disconnected) as [RconError];
  isRconError('protocol')(error);
  isRconError('closed')(rejected);
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after');
});

test('goldsrc() options are checked', () => {
  assert.equal(goldsrc().name, 'goldsrc');
  assert.equal(goldsrc({ probeTimeout: 100 }).name, 'goldsrc');
  for (const probeTimeout of [0, -1, Number.NaN, Infinity, '100']) {
    assert.throws(() => goldsrc({ probeTimeout: probeTimeout as number }), TypeError, String(probeTimeout));
  }
  assert.throws(() => goldsrc(null as unknown as {}), TypeError);
  assert.equal(goldsrc({ queryLimit: 2, queryWindow: 1 }).name, 'goldsrc');
  assert.equal(goldsrc({ queryLimit: Infinity }).name, 'goldsrc');
  for (const queryLimit of [0, 1, 2.5, -1, Number.NaN, -Infinity, '180', null]) {
    assert.throws(() => goldsrc({ queryLimit: queryLimit as number }), TypeError, String(queryLimit));
  }
  for (const queryWindow of [0, -1, Number.NaN, Infinity, '60000', null]) {
    assert.throws(() => goldsrc({ queryWindow: queryWindow as number }), TypeError, String(queryWindow));
  }
});

test('pacing: a burst over the query budget waits instead of going out, so the server drops nothing and every command keeps its echo', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.rateLimit = { limit: 8, window: 100 }; // ReHLDS's limit, scaled down
  const started = performance.now();
  const rcon = await f.connect(server, { queryLimit: 8, queryWindow: 100 });
  // The connect took 2 packets, the probe and the login's echo. Three commands of 2 packets fit beside them; the
  // fourth waits until the connect's packets are older than the window plus the 2 s clock slack.
  const sends = ['one', 'two', 'three', 'four'].map((command) => rcon.send(command));
  assert.deepEqual(await Promise.all(sends.slice(0, 3)), ['ran one', 'ran two', 'ran three']);
  await sleep(300);
  assert.equal(server.received.length, 8);
  assert.equal(await sends[3], 'ran four');
  const waited = performance.now() - started;
  assert.ok(waited >= 2_050, `the fourth command went after ${waited} ms`);
  assert.deepEqual(ran(server), ['one', 'two', 'three', 'four']);
  assert.deepEqual(server.rateLimited, []);
  assertEchoed(server);
});

test('pacing: a reconnect waits for the budget instead of resetting it', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.rateLimit = { limit: 6, window: 100 };
  const started = performance.now();
  const rcon = await f.connect(server, { queryLimit: 6, queryWindow: 100 });
  assert.equal(await rcon.send('a'), 'ran a');
  assert.equal(await rcon.send('b'), 'ran b'); // 2 + 2 × 2: the budget is used up
  const reconnected = once(rcon, 'reconnect');
  server.inject(Buffer.from('not GoldSrc')); // drops the connection
  await until(() => rcon.state === 'reconnecting');
  const received = server.received.length;
  await sleep(500);
  assert.equal(server.received.length, received, 'the reconnect sent a probe before the budget allowed it');
  await reconnected;
  const waited = performance.now() - started;
  assert.ok(waited >= 2_050, `reconnected after ${waited} ms`);
  assert.equal(await rcon.send('c'), 'ran c');
  assert.deepEqual(server.rateLimited, []);
});

test('pacing: connections to one server share its budget; ones with other settings have their own', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const started = performance.now();
  const first = await f.connect(server, { queryLimit: 6, queryWindow: 100 });
  const second = await f.connect(server, { queryLimit: 6, queryWindow: 100 });
  assert.equal(await first.send('first'), 'ran first'); // 2 + 2 + 2: the budget is used up
  const waiting = second.send('second');
  await sleep(300);
  assert.deepEqual(ran(server), ['first']);
  const other = await f.connect(server, { queryLimit: 7, queryWindow: 100 });
  assert.equal(await other.send('other'), 'ran other');
  assert.equal(await waiting, 'ran second');
  const waited = performance.now() - started;
  assert.ok(waited >= 2_050, `the second connection's command went after ${waited} ms`);
  assert.deepEqual(ran(server), ['first', 'other', 'second']);
});

test('pacing: a command waiting for budget settles at once when its signal aborts or it times out, never goes out, and gives up its turn', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  // The budget frees 5 s after the connect (the window and 2 s of slack), far later than what is timed below.
  const pacing = { queryLimit: 5, queryWindow: 3_000 };
  const rcon = await f.connect(server, pacing);
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  assert.equal(await rcon.send('a'), 'ran a'); // 2 + 2 of 5: one slot is left, and a command needs 2
  const controller = new AbortController();
  const cancelled = rcon.send('cancelled', { signal: controller.signal });
  // Another connection to the same server: its probe needs only the slot that is left, but waits its turn behind
  // the waiting command.
  const stopSecond = new AbortController();
  const options = { host: '127.0.0.1', port: server.port, password, signal: stopSecond.signal };
  const second = rejection(connect({ ...options, protocol: goldsrc({ ...pacing, probeTimeout: 1_000 }) }));
  await sleep(100);
  assert.equal(server.challengeRequests, 1, "the second connection's probe went ahead of the waiting command");

  const reason = new Error('stop');
  const aborted = performance.now();
  controller.abort(reason);
  await assert.rejects(cancelled, (error) => error === reason);
  const waited = performance.now() - aborted;
  assert.ok(waited < 1_000, `it settled ${waited} ms after the abort`);
  // The cancelled command took nothing, and its turn passes on at once.
  await until(() => server.challengeRequests === 2);
  assert.ok(performance.now() - aborted < 1_000, 'the probe waited for the budget, which frees in 5 s');

  // The wait counts against the command's timeout, and a timeout spent waiting asked the server nothing.
  await assert.rejects(rcon.send('timed out', { timeout: 100 }), isRconError('timeout'));
  stopSecond.abort(new Error('done')); // its login waits for the budget too
  assert.equal(((await second) as Error).message, 'done');
  const received = server.received.length;
  await sleep(300);
  assert.equal(server.received.length, received, 'something went out after all');
  assert.deepEqual(ran(server), ['a']);
  // Nothing given up holds the budget: once the connect's packets leave the window, the next command goes out.
  assert.equal(await rcon.send('b', { timeout: 20_000 }), 'ran b');
  assert.deepEqual(ran(server), ['a', 'b']);
  assert.equal(disconnects, 0);
  assert.equal(rcon.state, 'open');
});

test('pacing: a Bad challenge for a timed-out command while the next one waits for the budget: the next one still runs once', async (t) => {
  const f = fixture(t);
  let restart!: () => void;
  const restarting = new Promise<void>((resolve) => (restart = resolve));
  const server = await f.server({ delay: (command) => (command === 'during restart' ? restarting : 0) });
  const rcon = await f.connect(server, { queryLimit: 6, queryWindow: 100 });
  let disconnects = 0;
  rcon.on('disconnect', () => disconnects++);
  await assert.rejects(rcon.send('during restart', { timeout: 100 }), isRconError('timeout'));
  // 2 for the connect, 2 for that command and 1 for the probe after its timeout: `next` waits for the budget.
  const next = rcon.send('next');
  await until(() => server.challengeRequests === 2);
  server.expireChallenges(); // so the timed-out command's echo gets a Bad challenge, and its token never comes
  restart();
  assert.equal(await next, 'ran next');
  assert.deepEqual(ran(server), ['during restart', 'next']);
  assert.equal(disconnects, 0);
});

test('pacing: queryLimit: Infinity sends at once, and a server with the limit then drops what is over it', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.rateLimit = { limit: 6, window: 10_000 };
  const rcon = await f.connect(server, { queryLimit: Infinity, timeout: 300 });
  const results = await Promise.allSettled([rcon.send('a'), rcon.send('b'), rcon.send('c')]);
  assert.deepEqual(results.slice(0, 2), [
    { status: 'fulfilled', value: 'ran a' },
    { status: 'fulfilled', value: 'ran b' },
  ]);
  assert.equal(results[2]!.status, 'rejected');
  isRconError('timeout')((results[2] as PromiseRejectedResult).reason);
  assert.deepEqual(ran(server), ['a', 'b']);
  const dropped = server.rateLimited.slice(0, 2).map((packet) => commandOf(packet.text));
  assert.equal(dropped[0], 'c');
  assert.ok(isMarker(dropped[1] ?? ''), inspect(dropped));
});

test('no password in any error', async (t) => {
  const f = fixture(t);
  const errors: unknown[] = [];
  const base = { password, protocol: goldsrc({ probeTimeout: 200 }) };

  // auth: a wrong password, and no password on the server
  errors.push(await rejection(f.connect(await f.server({ password: 'not the one the client has' }))));
  errors.push(await rejection(f.connect(await f.server({ password: '' }))));
  // refused, by the port and by DNS
  errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: await freePort() })));
  errors.push(await rejection(connect({ ...base, host: 'name.invalid', port: 27015 })));
  // timeout while connecting
  const silent = await f.server();
  silent.answering = false;
  errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: silent.port })));
  // protocol while connecting
  errors.push(await rejection(f.connect(await f.raw((_data, reply) => reply(Buffer.from('RAW-PACKET-BYTES'))))));
  // a password with a quote, and a command too long
  errors.push(await rejection(f.connect(silent, { password: `"${password}"` })));

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = await f.server({ delay: (command) => (command === 'slow' ? 200 : command === 'held' ? held : 0) });
  const rcon = await f.connect(server);
  rcon.on('disconnect', (error) => errors.push(error));
  rcon.on('close', (error) => errors.push(error));
  errors.push(await rejection(rcon.send('x'.repeat(480))));
  // a command timeout
  errors.push(await rejection(rcon.send('slow', { timeout: 50 })));
  assert.equal(await rcon.send('in step'), 'ran in step'); // after `slow`, so the server is done with it
  // protocol: a second Bad challenge
  server.badChallenges = 4;
  errors.push(await rejection(rcon.send('rejected')));
  // closed, and protocol: a packet that isn't GoldSrc's drops the connection with a command in flight
  const reconnected = once(rcon, 'reconnect');
  const inFlight = rejection(rcon.send('held'));
  await until(() => server.executed.includes('held'));
  server.inject(Buffer.from('RAW-PACKET-BYTES'));
  errors.push(await inFlight);
  release();
  await reconnected;
  // auth mid-session
  const closed = once(rcon, 'close');
  server.password = 'changed';
  errors.push(await rejection(rcon.send('rejected password')));
  await closed;

  const codes = new Set(errors.map((error) => (error as RconError).code).filter((code) => code !== undefined));
  assert.deepEqual([...codes].sort(), ['auth', 'closed', 'protocol', 'refused', 'timeout']);
  assert.ok(errors.some((error) => error instanceof TypeError));
  assert.ok(errors.some((error) => error instanceof RangeError));
  for (const error of errors) {
    assertNoSecret(error, password);
    assertNoSecret(error, 'RAW-PACKET-BYTES');
  }
});

test('process exits at once after close', async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0) });
  const started = Date.now();
  const result = await runNode(
    `
    const { connect } = require('@kldzj/rcon');
    (async () => {
      const options = { host: '127.0.0.1', port: ${server.port}, password: ${JSON.stringify(password)} };
      const rcon = await connect({ ...options, protocol: 'goldsrc' });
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
