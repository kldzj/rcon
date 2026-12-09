import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createSocket, Socket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { battleye, connect, RconError } from '../src/index';
import type { BattlEyeOptions, Rcon, RconErrorCode, RconMessage } from '../src/index';
import { BattlEyeServer, bePacket } from './servers/battleye';
import type { BattlEyeServerOptions, Outgoing } from './servers/battleye';
import { assertNoSecret, runNode, until } from './helpers';
import type { ConnectOverrides } from './helpers';

const password = 'correct-horse-battery-staple';

// The module object itself, not a copy, so mocking its lookup reaches udp.ts.
const dns: typeof import('node:dns/promises') = require('node:dns/promises');

/** Two addresses for one host, both 127.0.0.1: each is tried on a socket of its own, and reaches the server. */
const twoAddresses = async () => [
  { address: '127.0.0.1', family: 4 },
  { address: '127.0.0.1', family: 4 },
];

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

/** A promise and the function that resolves it, to hold a command's answer until the test lets it go. */
function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

/** Matches the datagrams that answer `command`. */
const answers = (command: string) => (packet: Outgoing) => packet.kind === 'reply' && packet.command === command;

/** `0x01 <seq>` and `rest`: a command's answer as the server sends it, with a good CRC. */
function replyPacket(seq: number, ...rest: (number | string)[]): Buffer {
  const bytes = rest.map((item) => (typeof item === 'number' ? Buffer.of(item) : Buffer.from(item)));
  return bePacket(Buffer.concat([Buffer.of(0x01, seq), ...bytes]));
}

async function freePort(): Promise<number> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
}

/** Waits until `condition()` is true, by setImmediate, so it works while a test mocks setTimeout; up to `ms`. */
async function untilUnmocked(condition: () => boolean, ms = 2_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`still false after ${ms} ms: ${condition.toString()}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** How many UDP sockets are open. A closed socket's handle goes on the event loop's next turn, so it waits for that. */
async function udpHandles(): Promise<number> {
  await sleep(5);
  return process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap').length;
}

type FixtureConnectOptions = ConnectOverrides & BattlEyeOptions;

/** Starts servers and connections that are closed when the test ends, connections first. */
function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
  });
  return {
    async server(options: Partial<BattlEyeServerOptions> = {}): Promise<BattlEyeServer> {
      const server = await BattlEyeServer.start({ password, ...options });
      closers.push(() => server.close());
      return server;
    },
    /** Connects with fast reconnects; the keep-alive options go to battleye(). */
    async connect(server: { port: number }, options: FixtureConnectOptions = {}): Promise<Rcon> {
      const { keepAliveInterval, keepAliveTimeout, ...rest } = options;
      const rcon = await connect({
        host: '127.0.0.1',
        port: server.port,
        password,
        protocol: battleye({ keepAliveInterval, keepAliveTimeout }),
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

/**
 * Arma Reforger's own rcon, the `rcon` block of its server config, as a real one answered (scripts/verify-servers/
 * FINDINGS.md): BattlEye's packets and login answers; every command answered at once with `01 <seq>` and nothing else,
 * its output sent as messages; and after a login, the message `Logged In! Client ID: #N`. `greet` says when that
 * comes: right after the login's answer, as recorded, or right after the first command's empty answer, which no run
 * recorded but nothing rules out.
 */
async function reforgerBlock(f: ReturnType<typeof fixture>, greet: 'after the login' | 'after the first answer') {
  const commands: string[] = [];
  let clients = 0;
  let nextMessage = 0;
  let greeting: Buffer | undefined;
  const message = (text: string) => bePacket(Buffer.concat([Buffer.of(0x02, nextMessage++ % 256), Buffer.from(text)]));
  const raw = await f.raw((data, reply) => {
    const payload = data.subarray(7);
    if (payload[0] === 0x00) {
      const accepted = payload.subarray(1).toString() === password;
      reply(bePacket(Buffer.of(0x00, accepted ? 1 : 0)));
      if (!accepted) return;
      greeting = message(`Logged In! Client ID: #${++clients}`);
      if (greet === 'after the login') {
        reply(greeting);
        greeting = undefined;
      }
    } else if (payload[0] === 0x01 && payload.length >= 2) {
      const command = payload.subarray(2).toString();
      reply(bePacket(Buffer.of(0x01, payload[1]!)));
      if (greeting) reply(greeting);
      greeting = undefined;
      if (command === '') return;
      commands.push(command);
      reply(message(`Processing Command: ${command}`));
    }
  });
  return {
    port: raw.port,
    commands,
    /** How many logins the block took. */
    get logins() {
      return clients;
    },
  };
}

/** Asserts an RconError with code protocol that says the server is Reforger's rcon block, and which port to use. */
function namesReforgerBlock(error: unknown): boolean {
  isRconError('protocol')(error);
  const { message } = error as RconError;
  for (const words of ["Arma Reforger's own rcon", 'rcon block', 'not BattlEye RCon', 'RConPort', 'BEServer_x64.cfg']) {
    assert.ok(message.includes(words), `"${words}" is not in: ${message}`);
  }
  return true;
}

describe('battleye', { concurrency: true }, () => {
  test('login ok and wrong password → auth', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server);
    assert.equal(rcon.state, 'open');
    assert.equal(rcon.protocol, 'battleye');
    assert.equal(await rcon.send('players'), 'ran players');
    assert.equal(server.corrupt, 0, 'the server found a CRC that did not match');

    const wrong = 'wrong-horse-battery-staple';
    const options = { host: '127.0.0.1', port: server.port, password: wrong, protocol: 'battleye' } as const;
    const error = await rejection(connect(options));
    isRconError('auth')(error);
    assertNoSecret(error, wrong);
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: false }], 'the rejected password was tried again');
  });

  test('a server with RCon off never answers the login: connect() fails with timeout', async (t) => {
    const f = fixture(t);
    const server = await f.server({ password: '' });
    const started = performance.now();
    const error = await rejection(
      connect({ host: '127.0.0.1', port: server.port, password, protocol: battleye({ keepAliveTimeout: 100 }) }),
    );
    isRconError('timeout')(error);
    assert.match((error as Error).message, /RCon/);
    assert.ok(performance.now() - started < 2_000, 'the login waits keepAliveTimeout, not connectTimeout');
  });

  test('multipart reply with parts arriving out of order is joined by index', async (t) => {
    const f = fixture(t);
    // 'é' is two bytes in UTF-8, so some characters are split between two parts.
    const long = Array.from({ length: 40 }, (_, i) => `${i}: ${'é'.repeat(i % 7)} player`).join('\n');
    const server = await f.server({ reply: (command) => (command === 'bans' ? long : `ran ${command}`), partSize: 25 });
    server.partOrder = (count) => {
      const order = [...Array(count).keys()].reverse();
      [order[1], order[count - 2]] = [order[count - 2]!, order[1]!];
      return order;
    };
    server.fault((packet) => packet.part === 3, { kind: 'duplicate' });
    const rcon = await f.connect(server);
    assert.equal(await rcon.send('bans'), long);
    const parts = server.sent.filter(answers('bans')).map((packet) => packet.part);
    assert.ok(parts.length > 10, `only ${parts.length} parts`);
    assert.notDeepEqual(parts, [...parts].sort((a, b) => a! - b!));
    assert.equal(await rcon.send('players'), 'ran players');
  });

  test('one command goes at a time, the next once the reply before it is whole: BattlEye sends each part with the number of the last command it ran', async (t) => {
    const f = fixture(t);
    const long = (command: string) => `${command}: ${'b'.repeat(5_000)}`;
    const slow = gate();
    const server = await f.server({
      reply: (command) => (command.startsWith('bans') ? long(command) : `ran ${command}`),
      delay: (command) => (command === 'players' ? slow.promise : 0),
    });
    const rcon = await f.connect(server);
    const commands = ['bans 1', 'players', 'version', 'bans 2'];
    const replies = Promise.all(commands.map((command) => rcon.send(command, { timeout: 3_000 })));
    await until(() => server.executed.length >= 2);
    await sleep(50);
    assert.deepEqual(server.executed, ['bans 1', 'players'], 'nothing goes while a command waits for its reply');
    slow.open();
    assert.deepEqual(await replies, [long('bans 1'), 'ran players', 'ran version', long('bans 2')]);
    // Every part came with its own command's number, as nothing went while one was coming.
    const labels = server.sent
      .filter((packet) => packet.kind === 'reply')
      .map((packet) => `${packet.command}@${packet.seq}`);
    assert.deepEqual([...new Set(labels)], ['bans 1@0', 'players@1', 'version@2', 'bans 2@3']);
    assert.equal(labels.length, 2 * 5 + 2);
  });

  test('no keep-alive goes while a command waits for its reply, whose parts would carry the keep-alive\'s number', async (t) => {
    const f = fixture(t);
    const long = 'b'.repeat(5_000);
    const server = await f.server({ reply: () => long, delay: () => 300 });
    const rcon = await f.connect(server, { keepAliveInterval: 100 });
    assert.equal(await rcon.send('bans', { timeout: 2_000 }), long);
    const parts = server.sent.filter(answers('bans'));
    assert.deepEqual(
      parts.map((packet) => packet.seq),
      [0, 0, 0, 0, 0],
    );
    const done = parts.at(-1)!.at;
    assert.ok(server.keepAlives.every((packet) => packet.at > done), 'no keep-alive went while the command waited');
    await until(() => server.keepAlives.length > 0);
  });

  test('a server message is emitted once as message, acknowledged every time it repeats', async (t) => {
    const f = fixture(t);
    // The test sends the login notice itself, once it can count the acknowledgements.
    const server = await f.server({ messageInterval: 300, loginNotice: false });
    const rcon = await f.connect(server);
    const messages: RconMessage[] = [];
    rcon.on('message', (message) => messages.push(message));
    server.ignoreAcks = 2;
    server.message('RCon admin #0 (127.0.0.1:2304) logged in');
    await until(() => server.acks.length === 3);
    await sleep(400); // past another try: none comes, as the third acknowledgement was taken
    assert.deepEqual(messages, [{ text: 'RCon admin #0 (127.0.0.1:2304) logged in' }]);
    assert.deepEqual(server.acks, [0, 0, 0]);
    assert.equal(server.sent.filter((packet) => packet.kind === 'message').length, 3);

    server.message('(Global) Player: hi ✓');
    await until(() => messages.length === 2);
    assert.deepEqual(messages[1], { text: '(Global) Player: hi ✓' });
    await until(() => server.acks.length === 4);
    assert.equal(server.acks[3], 1);
    assert.deepEqual(server.loggedOut, []);
    assert.equal(await rcon.send('players'), 'ran players');
  });

  test('message repeats are dropped by the last 64 sequence numbers, which wrap after 255', async (t) => {
    const f = fixture(t);
    const server = await f.server({ loginNotice: false }); // the test's messages take the sequence numbers from 0
    const rcon = await f.connect(server);
    const texts: string[] = [];
    rcon.on('message', (message) => texts.push(message.text));
    for (let i = 0; i < 300; i++) server.message(`m${i}`);
    await until(() => texts.length === 300 && server.acks.length === 300);
    // m256 to m299 reuse sequence numbers 0 to 43: new messages, long after the first ones.
    assert.deepEqual(texts, Array.from({ length: 300 }, (_, i) => `m${i}`));
    // A copy of a recent one arrives: acknowledged again, not emitted again.
    server.inject(bePacket(Buffer.concat([Buffer.of(0x02, 299 % 256), Buffer.from('m299')])));
    await until(() => server.acks.length === 301);
    await sleep(20);
    assert.equal(texts.length, 300);
  });

  test('keep-alive keeps an idle session alive past the server\'s idle limit', async (t) => {
    const f = fixture(t);
    const server = await f.server({ idleTimeout: 1_000 });
    const rcon = await f.connect(server, { keepAliveInterval: 100, keepAliveTimeout: 1_000 });
    const disconnects: unknown[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await sleep(2_000);
    assert.deepEqual(server.loggedOut, []);
    assert.ok(server.keepAlives.length >= 5, `${server.keepAlives.length} keep-alives`);
    assert.equal(await rcon.send('status'), 'ran status');
    assert.deepEqual(disconnects, []);
    assert.equal(server.logins.length, 1);
    assert.deepEqual(server.executed, ['status']);
  });

  test('a keep-alive goes only when no command went out for keepAliveInterval', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server, { keepAliveInterval: 1_000 });
    const deadline = performance.now() + 1_500;
    while (performance.now() < deadline) {
      await rcon.send('players');
      await sleep(20);
    }
    assert.deepEqual(server.keepAlives, []);
    await until(() => server.keepAlives.length === 1, 3_000);
  });

  test('with no keep-alive the server logs the client out; a timed-out command leads to a reconnect', async (t) => {
    const f = fixture(t);
    const server = await f.server({ idleTimeout: 200 });
    const rcon = await f.connect(server, { keepAliveInterval: 45_000, keepAliveTimeout: 100 });
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await until(() => server.loggedOut.length === 1);
    isRconError('timeout')(await rejection(rcon.send('status', { timeout: 200 })));
    // The command that timed out ends the session.
    assert.equal(disconnects.length, 1);
    isRconError('timeout')(disconnects[0]);
    assert.equal(await rcon.send('status'), 'ran status');
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    assert.equal(server.unauthorized, 1, 'only the command went to a server that had logged it out');
  });

  test('server stops answering keep-alives → disconnect → reconnect logs in again', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server, { keepAliveInterval: 50, keepAliveTimeout: 250 });
    await until(() => server.sent.some(answers('')));
    server.answersKeepAlives = false;
    const unanswered = server.keepAlives.length;
    const [error] = (await once(rcon, 'disconnect')) as [RconError];
    isRconError('timeout')(error);
    assertNoSecret(error, password);
    // The keep-alive and its one retry, which takes its number.
    const missed = server.keepAlives.slice(unanswered);
    assert.equal(missed.length, 2);
    assert.equal(missed[0]!.seq, missed[1]!.seq);
    server.answersKeepAlives = true;
    await once(rcon, 'reconnect');
    assert.equal(rcon.state, 'open');
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    assert.equal(await rcon.send('status'), 'ran status');
  });

  test('a lost keep-alive answer gets one retry, and the session stays', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    server.fault(answers(''), { kind: 'drop' });
    const rcon = await f.connect(server, { keepAliveInterval: 50, keepAliveTimeout: 1_000 });
    const disconnects: unknown[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await until(() => server.keepAlives.length >= 4);
    assert.deepEqual(disconnects, []);
    const [first, retry, next] = server.keepAlives;
    assert.equal(first!.seq, retry!.seq);
    assert.equal(next!.seq, (retry!.seq + 1) % 256);
    assert.equal(await rcon.send('status'), 'ran status');
  });

  test('a packet with a bad CRC is ignored', async (t) => {
    const f = fixture(t);
    const slow = gate();
    // No login notice: the forged message takes its sequence number, 0, and no message may be acknowledged.
    const server = await f.server({ delay: (command) => (command === 'slow' ? slow.promise : 0), loginNotice: false });
    const rcon = await f.connect(server);
    const messages: RconMessage[] = [];
    rcon.on('message', (message) => messages.push(message));
    const reply = rcon.send('slow');
    await until(() => server.executed.length === 1);
    const seq = server.commands[0]!.seq;

    const badChecksum = replyPacket(seq, 'forged');
    badChecksum[2] ^= 0xff;
    const badPayload = replyPacket(seq, 'forged');
    badPayload[badPayload.length - 1] ^= 0x01;
    const badMessage = bePacket(Buffer.concat([Buffer.of(0x02, 0), Buffer.from('forged')]));
    badMessage[5] ^= 0x80;
    for (const packet of [badChecksum, badPayload, badMessage]) server.inject(packet);
    await sleep(50);

    slow.open();
    assert.equal(await reply, 'ran slow');
    assert.deepEqual(messages, []);
    assert.deepEqual(server.acks, [], 'a message with a bad CRC was acknowledged');
    assert.equal(rcon.state, 'open');
  });

  test('a packet that isn\'t BattlEye\'s fails the login, or drops the session, with protocol', async (t) => {
    const f = fixture(t);
    const raw = await f.raw((_data, reply) => reply(Buffer.from('\xff\xff\xff\xffprint\nRAW-PACKET-BYTES', 'latin1')));
    const error = await rejection(connect({ host: '127.0.0.1', port: raw.port, password, protocol: 'battleye' }));
    isRconError('protocol')(error);
    assertNoSecret(error, 'RAW-PACKET-BYTES');

    const held = gate();
    const server = await f.server({ delay: (command) => (command === 'held' ? held.promise : 0) });
    const rcon = await f.connect(server, { reconnect: false });
    const inFlight = rejection(rcon.send('held'));
    await until(() => server.executed.includes('held'));
    const closed = once(rcon, 'close');
    server.inject(Buffer.from('RAW-PACKET-BYTES'));
    const [reason] = (await closed) as [RconError];
    isRconError('protocol')(reason);
    isRconError('closed')(await inFlight);
    held.open();
  });

  test('reply parts past their count, or that disagree on it, drop the session with protocol', async (t) => {
    const f = fixture(t);
    const malformed = [
      [replyPacket(0, 0x00, 2, 2, 'past the count')],
      [replyPacket(0, 0x00, 0, 0, 'no parts')],
      [replyPacket(0, 0x00, 2)], // the part header cut short
      [replyPacket(0, 0x00, 3, 0, 'first of 3'), replyPacket(0, 0x00, 2, 1, 'second of 2')],
      [replyPacket(0, 0x00, 2, 0, 'a part'), replyPacket(0, 'then a whole reply')],
    ];
    for (const packets of malformed) {
      const held = gate();
      const server = await f.server({ delay: () => held.promise });
      const rcon = await f.connect(server, { reconnect: false });
      const inFlight = rejection(rcon.send('held'));
      await until(() => server.executed.includes('held'));
      const closed = once(rcon, 'close');
      for (const packet of packets) server.inject(packet);
      const [reason] = (await closed) as [RconError];
      isRconError('protocol')(reason);
      isRconError('closed')(await inFlight);
      held.open();
    }
  });

  test('a lost reply fails its command with timeout, and the command is never sent again', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    server.fault(answers('kick 1'), { kind: 'drop' });
    const rcon = await f.connect(server);
    isRconError('timeout')(await rejection(rcon.send('kick 1', { timeout: 200 })));
    await sleep(100);
    assert.equal(await rcon.send('players'), 'ran players');
    assert.deepEqual(server.executed, ['kick 1', 'players']);
    assert.equal(server.commands.filter((packet) => packet.command === 'kick 1').length, 1);
    // It ended the session, whose reconnect sent nothing again.
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    assert.equal(rcon.state, 'open');
  });

  test('a command lost on the way stalls nothing: it fails with timeout, the session starts afresh, and the next commands go in order on the new one', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    server.lose((packet) => packet.command === 'kick 1');
    const rcon = await f.connect(server, { keepAliveTimeout: 300 });
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    isRconError('timeout')(await rejection(rcon.send('kick 1', { timeout: 200 })));
    assert.equal(await rcon.send('players', { timeout: 1_000 }), 'ran players');
    assert.equal(await rcon.send('version', { timeout: 1_000 }), 'ran version');
    assert.equal(disconnects.length, 1);
    isRconError('timeout')(disconnects[0]);
    assert.equal(server.logins.length, 2);
    assert.deepEqual(server.outOfOrder, []);
    // The lost command never went again; the new session numbered from 0.
    assert.deepEqual(server.lost.map((packet) => [packet.seq, packet.command]), [[0, 'kick 1']]);
    assert.deepEqual(
      server.commands.map((packet) => [packet.seq, packet.command]),
      [
        [0, 'players'],
        [1, 'version'],
      ],
    );
    assert.deepEqual(server.executed, ['players', 'version']);
  });

  test('a lost keep-alive stalls nothing: its retry takes its number', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    server.lose((packet) => packet.command === '');
    const rcon = await f.connect(server, { keepAliveInterval: 100, keepAliveTimeout: 200 });
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await until(() => server.keepAlives.length >= 3);
    assert.deepEqual(disconnects, []);
    assert.equal(server.lost.length, 1);
    assert.equal(server.keepAlives[0]!.seq, server.lost[0]!.seq, 'the retry took the lost one\'s number');
    assert.deepEqual(server.outOfOrder, []);
    assert.equal(await rcon.send('status', { timeout: 1_000 }), 'ran status');
    assert.equal(server.logins.length, 1);
  });

  test('sequence numbers go in order, as BattlEye runs a command only after the one before; the session starts afresh before one whose answer may still come', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    // The first keep-alive's answer never comes; its retry, with its number, is answered.
    server.fault(answers(''), { kind: 'drop' });
    const rcon = await f.connect(server, { keepAliveInterval: 50, keepAliveTimeout: 100 });
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await until(() => server.sent.filter(answers('')).length === 2);
    const late = server.keepAlives[0]!.seq;

    for (let i = 0; i < 300; i += 4) {
      const batch = [i, i + 1, i + 2, i + 3].map((n) => `c${n}`);
      assert.deepEqual(await Promise.all(batch.map((command) => rcon.send(command))), batch.map((c) => `ran ${c}`));
    }
    // Not a number skipped, so the server dropped nothing; and the session started afresh, once, before the number of
    // the keep-alive whose first answer may still come came round again.
    assert.deepEqual(server.outOfOrder, []);
    assert.equal(disconnects.length, 1);
    isRconError('timeout')(disconnects[0]);
    assert.match(disconnects[0]!.message, /comes round again/);
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    const secondLogin = server.commands.findIndex((packet, i) => i > 0 && packet.seq === 0 && packet.command !== '');
    const session = server.commands.slice(0, secondLogin);
    assert.ok(session.length <= 257, `the first session sent ${session.length} command packets`);
    assert.equal(session.filter((packet) => packet.seq === late).length, 2, 'the keep-alive\'s number went again');
    assert.equal(new Set(session.map((packet) => packet.seq)).size, session.length - 1, 'a number was used twice');
  });

  test('a late answer that came frees its number: the numbers go round without a new session', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    // The first keep-alive's answer comes after its retry's.
    server.fault(answers(''), { kind: 'delay', ms: 300 });
    const rcon = await f.connect(server, { keepAliveInterval: 50, keepAliveTimeout: 100 });
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    await until(() => server.sent.filter(answers('')).length >= 2);
    const late = server.keepAlives[0]!.seq;
    await sleep(350);
    for (let i = 0; i < 600; i += 4) {
      const batch = [i, i + 1, i + 2, i + 3].map((n) => `c${n}`);
      assert.deepEqual(await Promise.all(batch.map((command) => rcon.send(command))), batch.map((c) => `ran ${c}`));
    }
    assert.deepEqual(disconnects, []);
    assert.deepEqual(server.outOfOrder, []);
    const reused = server.commands.filter((packet) => packet.seq === late).map((packet) => packet.command);
    assert.deepEqual(reused.slice(0, 2), ['', '']);
    assert.ok(reused.length > 2, 'the number stayed taken after its answer came');
  });

  test('each command never answered ends its session at once, and the next goes on a new one, numbered from 0', async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => (command.startsWith('lost') ? new Promise(() => {}) : 0) });
    const rcon = await f.connect(server);
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    for (let i = 0; i < 3; i++) {
      isRconError('timeout')(await rejection(rcon.send(`lost ${i}`, { timeout: 20 })));
      assert.equal(disconnects.length, i + 1);
      // Sent while the connection reconnects: it waits, and goes out on the new session.
      assert.equal(rcon.state, 'reconnecting');
      assert.equal(await rcon.send(`next ${i}`), `ran next ${i}`);
    }
    for (const error of disconnects) isRconError('timeout')(error);
    assert.deepEqual(
      server.commands.map((packet) => [packet.seq, packet.command]),
      [
        [0, 'lost 0'],
        [0, 'next 0'],
        [1, 'lost 1'],
        [0, 'next 1'],
        [1, 'lost 2'],
        [0, 'next 2'],
      ],
    );
    assert.deepEqual(server.outOfOrder, []);
    assert.equal(server.logins.length, 4);
  });

  test('a command cancelled before it went out takes no number and never goes; the one that went ends the session', async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => (command.startsWith('lost') ? new Promise(() => {}) : 0) });
    const rcon = await f.connect(server);
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    // One signal for 4: the first goes out, and the other 3 wait for it.
    const reason = new Error('cancelled');
    const controller = new AbortController();
    const batch = [0, 1, 2, 3].map((n) => rejection(rcon.send(`lost ${n}`, { signal: controller.signal })));
    await until(() => server.commands.length === 1);
    controller.abort(reason);
    assert.ok((await Promise.all(batch)).every((failure) => failure === reason), 'a command failed with something else');
    assert.equal(await rcon.send('next'), 'ran next');
    assert.equal(disconnects.length, 1);
    isRconError('closed')(disconnects[0]);
    assert.deepEqual(
      server.commands.map((packet) => [packet.seq, packet.command]),
      [
        [0, 'lost 0'],
        [0, 'next'],
      ],
    );
  });

  /** A server whose `bans` replies in 5 parts after 300 ms, and whose `players` takes 600 ms. */
  const partsServer = (f: ReturnType<typeof fixture>) => {
    const long = `bans: ${'b'.repeat(5_000)}`;
    const server = f.server({
      reply: (command) => (command === 'bans' ? long : `ran ${command}`),
      delay: (command) => (command === 'bans' ? 300 : command === 'players' ? 600 : 0),
    });
    return { server, long };
  };

  test('the parts of a reply given up on never reach the next command: the session starts afresh, as BattlEye sends them with the number of the last command it ran', async (t) => {
    const f = fixture(t);
    const { server: starting, long } = partsServer(f);
    const server = await starting;
    const rcon = await f.connect(server);
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    isRconError('timeout')(await rejection(rcon.send('bans', { timeout: 100 })));
    const players = await rcon.send('players', { timeout: 3_000 });
    assert.notEqual(players, long, 'players got the reply of bans, which timed out');
    assert.equal(players, 'ran players');
    // The parts of bans went out, to the socket of the session that ended.
    await until(() => server.sent.filter(answers('bans')).length === 5);
    assert.equal(disconnects.length, 1);
    isRconError('timeout')(disconnects[0]);
    assert.match(disconnects[0]!.message, /starts afresh/);
    assertNoSecret(disconnects[0], password);
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    assert.deepEqual(server.executed, ['bans', 'players']);
    assert.equal(rcon.state, 'open');
  });

  test('a command queued behind one given up on waits for the new session, and gets its own reply there', async (t) => {
    const f = fixture(t);
    const server = await partsServer(f).server;
    const rcon = await f.connect(server);
    const disconnects: RconError[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    const bans = rejection(rcon.send('bans', { timeout: 100 }));
    const players = rcon.send('players', { timeout: 3_000 });
    isRconError('timeout')(await bans);
    assert.equal(await players, 'ran players');
    assert.equal(disconnects.length, 1);
    assert.deepEqual(server.logins, [{ accepted: true }, { accepted: true }]);
    // It went once, as the new session's first command: never on the session that ended.
    assert.deepEqual(
      server.commands.filter((packet) => packet.command === 'players').map((packet) => packet.seq),
      [0],
    );
  });

  test('a command cancelled after it went out ends the session with closed; with reconnect: false the connection closes, and a queued command fails unsent', async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => (command === 'slow' ? new Promise(() => {}) : 0) });
    const rcon = await f.connect(server, { reconnect: false });
    const disconnects: RconError[] = [];
    const closes: unknown[] = [];
    rcon.on('disconnect', (error) => disconnects.push(error));
    rcon.on('close', (error) => closes.push(error));
    const controller = new AbortController();
    const slow = rejection(rcon.send('slow', { signal: controller.signal }));
    const queued = rejection(rcon.send('queued'));
    await until(() => server.executed.includes('slow'));
    const reason = new Error('stop');
    controller.abort(reason);
    assert.equal(await slow, reason);
    await until(() => closes.length === 1);
    assert.equal(disconnects.length, 1);
    isRconError('closed')(disconnects[0]);
    assert.match(disconnects[0]!.message, /cancelled/);
    assertNoSecret(disconnects[0], password);
    assert.equal(closes[0], disconnects[0]);
    isRconError('closed')(await queued);
    assert.deepEqual(server.executed, ['slow']);
    assert.equal(rcon.state, 'closed');
  });

  test('cancelling a command rejects at once with the signal\'s reason, and its late reply is dropped', async (t) => {
    const f = fixture(t);
    const slow = gate();
    const server = await f.server({ delay: (command) => (command === 'slow' ? slow.promise : 0) });
    const rcon = await f.connect(server);
    const controller = new AbortController();
    const sending = rcon.send('slow', { signal: controller.signal });
    await until(() => server.executed.includes('slow'));
    const reason = new Error('stop');
    const started = performance.now();
    controller.abort(reason);
    await assert.rejects(sending, (error) => error === reason);
    assert.ok(performance.now() - started < 1_000);
    const next = rcon.send('next');
    slow.open();
    assert.equal(await next, 'ran next');
    // The late reply went to the session that ended, which `next` never saw.
    await until(() => server.sent.some(answers('slow')));
    assert.equal(await rcon.send('after'), 'ran after');
    assert.equal(server.logins.length, 2);
  });

  test('options are checked', () => {
    assert.throws(() => battleye(null as never), TypeError);
    assert.throws(() => battleye({ keepAliveInterval: 0 }), TypeError);
    assert.throws(() => battleye({ keepAliveInterval: Number.NaN }), TypeError);
    assert.throws(() => battleye({ keepAliveTimeout: -1 }), TypeError);
    assert.throws(() => battleye({ keepAliveTimeout: Infinity }), TypeError);
    assert.throws(() => battleye({ keepAliveInterval: '30s' as never }), TypeError);
    // The server logs out a client that sent no command for 45 s.
    assert.throws(() => battleye({ keepAliveInterval: 45_001 }), RangeError);
    assert.equal(battleye({ keepAliveInterval: 45_000, keepAliveTimeout: 1 }).name, 'battleye');
    assert.equal(battleye().name, 'battleye');
  });

  test('commands and passwords are checked before anything is sent', async (t) => {
    const protocol = battleye();
    // BattlEye drops a datagram over 1,400 bytes unread; the header, the type and the sequence number take 9.
    protocol.checkCommand!('a'.repeat(1_391), 'utf8', password);
    assert.throws(() => protocol.checkCommand!('a'.repeat(1_392), 'utf8', password), RangeError);
    assert.throws(() => protocol.checkCommand!('é'.repeat(696), 'utf8', password), RangeError);
    protocol.checkCommand!('é'.repeat(696), 'latin1', password);
    assert.throws(() => protocol.checkCommand!('say -1 a\0b', 'utf8', password), TypeError);
    // BattlEye answers no login with a password over 32 bytes.
    protocol.checkPassword!('a'.repeat(32), 'utf8');
    assert.throws(() => protocol.checkPassword!('a'.repeat(33), 'utf8'), RangeError);
    assert.throws(() => protocol.checkPassword!('é'.repeat(17), 'utf8'), RangeError);
    protocol.checkPassword!('é'.repeat(17), 'latin1');
    assert.throws(() => protocol.checkPassword!('', 'utf8'), TypeError);
    assert.throws(() => protocol.checkPassword!('pass\0word', 'utf8'), TypeError);

    const f = fixture(t);
    const server = await f.server();
    await assert.rejects(f.connect(server, { password: '' }), TypeError);
    assert.deepEqual(server.logins, []);
    const rcon = await f.connect(server);
    await assert.rejects(rcon.send('a\0b'), TypeError);
    await assert.rejects(rcon.send('a'.repeat(1_392)), RangeError);
    assert.deepEqual(server.commands, []);
  });

  test('the longest command and password reach a server that drops longer ones; a longer RConPassword works with its first 32 bytes', async (t) => {
    const f = fixture(t);
    // BattlEye keeps only the first 32 bytes of its RConPassword.
    const long = 'a-password-of-forty-bytes-for-battleye!!';
    const server = await f.server({ password: long });
    await assert.rejects(f.connect(server, { password: long }), RangeError);
    const rcon = await f.connect(server, { password: long.slice(0, 32) });
    const command = `say -1 ${'x'.repeat(1_391 - 7)}`;
    assert.equal(await rcon.send(command), `ran ${command}`);
    assert.equal(server.oversize, 0);
  });

  test('a server that went away is noticed, and the session logs in again once it is back', async (t) => {
    const f = fixture(t);
    const first = await f.server();
    const port = first.port;
    const rcon = await f.connect(first, { keepAliveInterval: 50, keepAliveTimeout: 500 });
    const disconnected = once(rcon, 'disconnect');
    await first.close();
    const [error] = (await disconnected) as [RconError];
    // An ICMP port unreachable answer, where the system reports one; otherwise no answer to the keep-alive.
    assert.ok(error.code === 'refused' || error.code === 'timeout', error.message);
    const second = await f.server({ port });
    await until(() => rcon.state === 'open', 5_000);
    assert.equal(await rcon.send('status'), 'ran status');
    assert.deepEqual(second.logins, [{ accepted: true }]);
  });

  for (const greet of ['after the login', 'after the first answer'] as const) {
    test(`Reforger's rcon block: its greeting ends the session with protocol, which says what it is and which port to use, and no command resolves '' (greeting ${greet})`, async (t) => {
      const f = fixture(t);
      const block = await reforgerBlock(f, greet);
      const rcon = await f.connect(block, { reconnect: false });
      const closed = once(rcon, 'close');
      const sent = rejection(rcon.send('#players'));
      const [reason] = (await closed) as [RconError];
      namesReforgerBlock(reason);
      const failed = await sent;
      isRconError('closed')(failed);
      assert.equal((failed as RconError).cause, reason);
      if (greet === 'after the first answer') assert.deepEqual(block.commands, ['#players'], 'the answer came first');
    });
  }

  test("Reforger's rcon block with reconnecting on: the connection closes with the error and logs in no more, as each login takes one of the block's slots for 45 s", async (t) => {
    const f = fixture(t);
    const block = await reforgerBlock(f, 'after the login');
    const rcon = await f.connect(block); // reconnecting on, with short waits
    const events: string[] = [];
    rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
    rcon.on('reconnect', () => events.push('reconnect'));
    const closed = once(rcon, 'close');
    const queued = rejection(rcon.send('#players', { timeout: 5_000 }));
    const [reason] = (await closed) as [RconError];
    namesReforgerBlock(reason);
    // Sent before the greeting came, it fails with closed and the error as its cause; not sent yet, with the error.
    const failed = await queued;
    if (failed !== reason) {
      isRconError('closed')(failed);
      assert.equal((failed as RconError).cause, reason);
    }
    await new Promise((resolve) => setTimeout(resolve, 200)); // many times the backoff's waits
    assert.deepEqual(events, ['disconnect protocol']);
    assert.equal(block.logins, 1);
  });

  test("BattlEye's own messages never end the session, though one may hold the block's greeting; an empty reply resolves ''", async (t) => {
    const f = fixture(t);
    const server = await f.server({ reply: (command) => (command.startsWith('say') ? '' : `ran ${command}`) });
    const rcon = await f.connect(server);
    const texts: string[] = [];
    rcon.on('message', (message) => texts.push(message.text));
    // The server's own notice of the login comes first.
    await until(() => texts.length === 1);
    assert.match(texts.shift()!, /^RCon admin #\d+ \(127\.0\.0\.1:\d+\) logged in$/);
    const sent = [
      'RCon admin #4 (172.16.0.1:51798) logged in',
      '(Global) Player: Logged In! Client ID: #1',
      'RCon admin #0: (Global) Logged In! Client ID: #2',
      'Logged In! Client ID: #3 (a player named so)',
    ];
    for (const text of sent) server.message(text);
    await until(() => texts.length === sent.length);
    assert.deepEqual(texts, sent);
    assert.equal(await rcon.send('say -1 hi'), '');
    assert.equal(await rcon.send('players'), 'ran players');
    assert.equal(rcon.state, 'open');
    assert.equal(server.logins.length, 1);
  });
});

// These mock what the whole process shares (setTimeout, the DNS lookup, sockets), so they run one at a time.

test('at the default options, RCon off fails the login with the hint, before connectTimeout', async (t) => {
  const f = fixture(t);
  const server = await f.server({ password: '' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled: { readonly error: unknown } | undefined;
  void connect({ host: '127.0.0.1', port: server.port, password, protocol: 'battleye' }).then(
    () => (settled = { error: undefined }),
    (error: unknown) => (settled = { error }),
  );
  await untilUnmocked(() => server.loginPackets === 1);
  // The login waits 5 s, as GoldSrc's and Quake 3's probes do; connectTimeout, 10 s by default, is still 5 s away.
  t.mock.timers.tick(5_000);
  await untilUnmocked(() => settled !== undefined);
  isRconError('timeout')(settled!.error);
  assert.match((settled!.error as Error).message, /RCon off/);
  assert.equal(server.loginPackets, 1, 'the login was sent again');
});

test('at the default options, an address that drops the login gives way to the next in time', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.dropLogins = 1;
  t.mock.method(dns, 'lookup', twoAddresses);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled: { readonly rcon?: Rcon; readonly error?: unknown } | undefined;
  void connect({ host: 'battleye.test', port: server.port, password, protocol: 'battleye' }).then(
    (rcon) => (settled = { rcon }),
    (error: unknown) => (settled = { error }),
  );
  await untilUnmocked(() => server.loginPackets === 1);
  t.mock.timers.tick(5_000);
  await untilUnmocked(() => settled !== undefined);
  assert.ok(settled!.rcon, `connect() failed: ${inspect(settled!.error)}`);
  assert.equal(server.loginPackets, 2);
  assert.deepEqual(server.logins, [{ accepted: true }]);
  await settled!.rcon.close();
});

test("an empty reply waits for the session's first message, at most 500 ms after the login, so that the greeting of Reforger's rcon block comes first; a reply with text never waits", async (t) => {
  const f = fixture(t);
  // A server that sends no login notice, which would end the wait at once.
  const server = await f.server({ reply: (command) => (command.startsWith('say') ? '' : `ran ${command}`), loginNotice: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened: Rcon[] = [];
  t.after(async () => {
    for (const rcon of opened) await rcon.close();
  });
  const open = async () => {
    let settled: { readonly rcon?: Rcon; readonly error?: unknown } | undefined;
    void connect({ host: '127.0.0.1', port: server.port, password, protocol: 'battleye' }).then(
      (rcon) => (settled = { rcon }),
      (error: unknown) => (settled = { error }),
    );
    await untilUnmocked(() => settled !== undefined);
    assert.ok(settled!.rcon, `connect() failed: ${inspect(settled!.error)}`);
    opened.push(settled!.rcon);
    return settled!.rcon;
  };
  const turns = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  // No message: the empty reply resolves once 500 ms passed since the login, and later ones at once.
  const quiet = await open();
  let reply: string | undefined;
  void quiet.send('say -1 hi').then((text) => (reply = text));
  await untilUnmocked(() => server.sent.some(answers('say -1 hi')));
  await turns();
  assert.equal(reply, undefined, 'the empty reply did not wait');
  t.mock.timers.tick(499);
  await turns();
  assert.equal(reply, undefined, 'the empty reply did not wait 500 ms');
  t.mock.timers.tick(1);
  await untilUnmocked(() => reply !== undefined);
  assert.equal(reply, '');
  assert.equal(await quiet.send('say -1 again'), '');

  // A message first: the empty reply resolves with it, before 500 ms.
  const told = await open();
  let toldReply: string | undefined;
  void told.send('say -1 hi').then((text) => (toldReply = text));
  await untilUnmocked(() => server.sent.filter(answers('say -1 hi')).length === 2);
  await turns();
  assert.equal(toldReply, undefined);
  server.message('RCon admin #1 (127.0.0.1:2304) logged in');
  await untilUnmocked(() => toldReply !== undefined);
  assert.equal(toldReply, '');

  // A reply with text resolves at once.
  const loud = await open();
  assert.equal(await loud.send('players'), 'ran players');

  // A command that times out while its empty reply waits fails with timeout, and the session stays: its answer came.
  const timed = await open();
  const disconnects: unknown[] = [];
  timed.on('disconnect', (error) => disconnects.push(error));
  const timedOut = rejection(timed.send('say -1 late', { timeout: 100 }));
  await untilUnmocked(() => server.sent.filter(answers('say -1 late')).length === 1);
  await turns(); // the answer reaches the client
  t.mock.timers.tick(100);
  isRconError('timeout')(await timedOut);
  t.mock.timers.tick(400);
  await turns();
  assert.deepEqual(disconnects, []);
  assert.equal(await timed.send('players'), 'ran players');
});

test("BattlEye's notice of the login, which it sends every admin, the new one included, ends the wait at once: an empty reply right after the login resolves without a timer firing", async (t) => {
  const f = fixture(t);
  const server = await f.server({ reply: (command) => (command.startsWith('say') ? '' : `ran ${command}`) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled: { readonly rcon?: Rcon; readonly error?: unknown } | undefined;
  void connect({ host: '127.0.0.1', port: server.port, password, protocol: 'battleye' }).then(
    (rcon) => (settled = { rcon }),
    (error: unknown) => (settled = { error }),
  );
  await untilUnmocked(() => settled !== undefined);
  const rcon = settled!.rcon;
  assert.ok(rcon, `connect() failed: ${inspect(settled!.error)}`);
  t.after(() => rcon.close());
  let reply: string | undefined;
  void rcon.send('say -1 hi').then(
    (text) => (reply = text),
    () => {}, // closed by t.after() if the reply never came, which the assertion below reports
  );
  // No timer moves: only the notice can release the empty reply.
  await untilUnmocked(() => reply !== undefined);
  assert.equal(reply, '');
  const messages = server.sent.filter((packet) => packet.kind === 'message').map((packet) => packet.text);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /^RCon admin #\d+ \(127\.0\.0\.1:\d+\) logged in$/);
});

test('a rejected password goes to one address only, though the host has more', async (t) => {
  const f = fixture(t);
  const server = await f.server({ password: 'not the one the client has' });
  t.mock.method(dns, 'lookup', twoAddresses);
  const error = await rejection(connect({ host: 'battleye.test', port: server.port, password, protocol: 'battleye' }));
  isRconError('auth')(error);
  assert.deepEqual(server.logins, [{ accepted: false }], 'the next address got the password too');
});

test('a command the system can\'t send rejects at once, and its number goes to the next command, as BattlEye runs them only in order', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  const rcon = await f.connect(server);
  // A datagram with `drop-me` in it fails with ENOBUFS, as when the system is out of buffers; one with `drop-later`
  // too, but only after 50 ms, so that the next command goes out before the failure is known.
  const send = Socket.prototype.send as (...args: unknown[]) => void;
  t.mock.method(Socket.prototype, 'send', function (this: Socket, ...args: unknown[]) {
    const [data] = args;
    const callback = args.at(-1);
    const now = Buffer.isBuffer(data) && data.includes('drop-me');
    const later = Buffer.isBuffer(data) && data.includes('drop-later');
    if (!(now || later) || typeof callback !== 'function') return send.apply(this, args);
    const error = Object.assign(new Error(`send ENOBUFS 127.0.0.1:${server.port}`), { code: 'ENOBUFS', syscall: 'send' });
    if (now) process.nextTick(callback as (error: Error) => void, error);
    else setTimeout(callback as (error: Error) => void, 50, error);
  });
  const disconnects: RconError[] = [];
  rcon.on('disconnect', (error) => disconnects.push(error));

  const started = performance.now();
  const unsent = await rejection(rcon.send('say drop-me', { timeout: 2_000 }));
  isRconError('refused')(unsent);
  assertNoSecret(unsent, password);
  assert.ok(performance.now() - started < 1_000, 'it waited for the command timeout');
  assert.equal(await rcon.send('players'), 'ran players');
  assert.equal(rcon.state, 'open');
  assert.deepEqual(server.executed, ['players']);
  // The server got 0 first, as a fresh login expects: the number the system didn't send.
  assert.deepEqual(server.commands.map((packet) => packet.seq), [0]);
  // Not counted as a command the server left unanswered: no keep-alive went to check on it.
  assert.deepEqual(server.keepAlives, []);

  // A failure known only later: the next command waits for it, one going at a time, and takes the number too.
  const failing = rejection(rcon.send('say drop-later', { timeout: 2_000 }));
  const after = rcon.send('version', { timeout: 2_000 });
  isRconError('refused')(await failing);
  assert.equal(await after, 'ran version');
  assert.deepEqual(disconnects, []);
  assert.deepEqual(server.executed, ['players', 'version']);
  assert.deepEqual(server.commands.map((packet) => packet.seq), [0, 1]);
  assert.deepEqual(server.outOfOrder, []);
});

test('a login the system can\'t send fails at once with refused', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  // As a firewall that blocks the packets out does.
  const send = Socket.prototype.send as (...args: unknown[]) => void;
  t.mock.method(Socket.prototype, 'send', function (this: Socket, ...args: unknown[]) {
    const [data] = args;
    const callback = args.at(-1);
    const login = Buffer.isBuffer(data) && data.includes(password);
    if (!login || typeof callback !== 'function') return send.apply(this, args);
    const error = Object.assign(new Error(`send EPERM 127.0.0.1:${server.port}`), { code: 'EPERM', syscall: 'send' });
    process.nextTick(callback as (error: Error) => void, error);
  });
  const started = performance.now();
  const error = await rejection(f.connect(server));
  isRconError('refused')(error);
  assert.match((error as Error).message, /EPERM/);
  assertNoSecret(error, password);
  assert.ok(performance.now() - started < 1_000, 'it waited for the login to time out');
  assert.equal(server.loginPackets, 0);
});

test('no password in any error', async (t) => {
  const f = fixture(t);
  const errors: unknown[] = [];
  const base = { host: '127.0.0.1', password, protocol: battleye({ keepAliveTimeout: 200 }) };

  // auth
  errors.push(await rejection(f.connect(await f.server({ password: 'not the one the client has' }))));
  // refused, by the port and by DNS
  errors.push(await rejection(connect({ ...base, port: await freePort() })));
  errors.push(await rejection(connect({ ...base, host: 'name.invalid', port: 2306 })));
  // timeout while connecting: RCon off
  errors.push(await rejection(connect({ ...base, port: (await f.server({ password: '' })).port })));
  // protocol while connecting
  errors.push(await rejection(f.connect(await f.raw((_data, reply) => reply(Buffer.from('RAW-PACKET-BYTES'))))));
  // a password that can't be sent
  errors.push(await rejection(f.connect(await f.server(), { password: `${password}\0` })));

  const held = gate();
  const server = await f.server({ delay: (command) => (command === 'held' ? held.promise : 0) });
  const rcon = await f.connect(server, { keepAliveInterval: 50, keepAliveTimeout: 250 });
  rcon.on('disconnect', (error) => errors.push(error));
  rcon.on('close', (error) => errors.push(error));
  errors.push(await rejection(rcon.send('x'.repeat(70_000))));
  // a command timeout
  errors.push(await rejection(rcon.send('held', { timeout: 50 })));
  // closed, and protocol: a packet that isn't BattlEye's drops the connection with a command in flight
  const reconnected = once(rcon, 'reconnect');
  const inFlight = rejection(rcon.send('held'));
  await until(() => server.executed.filter((command) => command === 'held').length === 2);
  server.inject(Buffer.from('RAW-PACKET-BYTES'));
  errors.push(await inFlight);
  await reconnected;
  // timeout: keep-alives unanswered
  server.answersKeepAlives = false;
  await once(rcon, 'disconnect');
  server.answersKeepAlives = true;
  await once(rcon, 'reconnect');
  // auth while reconnecting: the password changed on the server
  const closed = once(rcon, 'close');
  server.password = 'changed';
  server.answersKeepAlives = false;
  await closed;
  held.open();

  const codes = new Set(errors.map((error) => (error as RconError).code).filter((code) => code !== undefined));
  const expected = ['auth', 'closed', 'protocol', 'refused', 'timeout'];
  if (process.platform === 'win32') codes.add('refused'); // Windows may not report the closed port
  assert.deepEqual([...codes].sort(), expected);
  assert.ok(errors.some((error) => error instanceof TypeError));
  assert.ok(errors.some((error) => error instanceof RangeError));
  for (const error of errors) {
    assertNoSecret(error, password);
    assertNoSecret(error, 'RAW-PACKET-BYTES');
  }
});

test('connectTimeout, or an aborted signal, during the login rejects at once and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.answering = false;
  const before = await udpHandles();
  const options = { host: '127.0.0.1', port: server.port, password, protocol: battleye() };
  let started = performance.now();
  await assert.rejects(connect({ ...options, connectTimeout: 100 }), isRconError('timeout'));
  assert.ok(performance.now() - started < 1_000);
  assert.equal(await udpHandles(), before);

  const controller = new AbortController();
  const connecting = connect({ ...options, signal: controller.signal });
  await sleep(50); // the login is out
  const reason = new Error('stop');
  started = performance.now();
  controller.abort(reason);
  await assert.rejects(connecting, (error) => error === reason);
  assert.ok(performance.now() - started < 1_000);
  assert.equal(await udpHandles(), before);
});

test('close() with a command in flight, and while reconnecting, resolves at once and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0) });
  const before = await udpHandles();

  const rcon = await f.connect(server);
  const pending = rcon.send('hangs');
  await until(() => server.executed.includes('hangs'));
  let started = performance.now();
  await rcon.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the command, whose timeout is 10 s');
  await assert.rejects(pending, isRconError('closed'));
  assert.equal(await udpHandles(), before);
  await rcon.close(); // again: resolves

  const second = await f.connect(server, {
    keepAliveInterval: 50,
    keepAliveTimeout: 50,
    reconnect: { initialDelay: 60_000 },
  });
  const disconnected = once(second, 'disconnect');
  server.answering = false;
  await disconnected;
  assert.equal(second.state, 'reconnecting');
  const queued = second.send('queued');
  started = performance.now();
  await second.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the reconnect, 60 s away');
  await assert.rejects(queued, isRconError('closed'));
  assert.equal(await udpHandles(), before);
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
      const rcon = await connect({ ...options, protocol: 'battleye' });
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
  // The keep-alive timer must not hold the process: it would for 30 s.
  assert.ok(exited - closedAt < 2_000, `the child lived ${exited - closedAt} ms after close()`);
});
