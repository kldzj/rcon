import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { inspect } from 'node:util';
import { connect, RconError, source } from '../src/index';
import { MAX_REPLY_BYTES, PACKET_COST } from '../src/protocols/shared';
import type { Rcon, RconErrorCode } from '../src/index';
import { SourceServer, SPLIT } from './servers/source';
import type { SourceFlavor, SourceServerOptions, WriteMode } from './servers/source';
import { assertNoSecret, runNode, until } from './helpers';
import type { ConnectOverrides } from './helpers';

const password = 'correct-horse-battery-staple';
type Mode = 'marker' | 'minecraft' | 'single' | 'cs2';
/** Each flavor with the mode it needs. */
const pairs = [
  ['srcds', 'marker'],
  ['minecraft', 'minecraft'],
  ['factorio', 'single'],
  ['cs2', 'cs2'],
] as const satisfies [SourceFlavor, Mode][];

/** The modes that have one packet on the wire at a time; the others pipeline. */
const oneAtATime = (mode: Mode): boolean => mode === 'minecraft' || mode === 'cs2';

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

/** A size field that no Source packet may have, followed by bytes that must never show up in an error. */
const brokenPacket = Buffer.concat([Buffer.of(5, 0, 0, 0), Buffer.from('RAW-PACKET-BYTES')]);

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
    async server(options: Partial<SourceServerOptions> & { flavor: SourceFlavor }): Promise<SourceServer> {
      const server = await SourceServer.start({ password, ...options });
      closers.push(() => server.close());
      return server;
    },
    async connect(server: { port: number }, mode: Mode, options: ConnectOverrides = {}): Promise<Rcon> {
      const rcon = await connect({
        host: '127.0.0.1',
        port: server.port,
        password,
        protocol: source({ mode }),
        reconnect: { initialDelay: 10, maxDelay: 50 },
        ...options,
      });
      closers.push(() => rcon.close());
      return rcon;
    },
    /** A plain TCP server that hands each connection to `onConnection`. */
    async raw(onConnection: (socket: Socket) => void) {
      const sockets = new Set<Socket>();
      let accepted = 0;
      const server = createServer((socket) => {
        accepted++;
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        socket.resume(); // reads what arrives, so the client's FIN is seen and the socket closes
        onConnection(socket);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      closers.push(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      });
      return {
        port: (server.address() as AddressInfo).port,
        get accepted() {
          return accepted;
        },
        get open() {
          return sockets.size;
        },
      };
    },
  };
}

for (const flavor of ['srcds', 'minecraft', 'sponge'] as const) {
  test(`login: correct password connects; wrong password rejects code auth (${flavor})`, async (t) => {
    const f = fixture(t);
    const mode = flavor === 'srcds' ? 'marker' : 'minecraft';
    const server = await f.server({ flavor });
    // The bare name 'source' is marker mode.
    const rcon = await f.connect(server, mode, flavor === 'srcds' ? { protocol: 'source' } : {});
    assert.equal(rcon.protocol, 'source');
    assert.equal(await rcon.send('status'), 'ran status');
    // The login is the first packet, with id 1; every id is positive.
    assert.deepEqual(server.received[0], { id: 1, type: 3, body: password });
    assert.ok(server.received.every((packet) => packet.id > 0));

    const wrong = await f.server({ flavor, password: 'something else' });
    await assert.rejects(f.connect(wrong, mode), (error) => {
      isRconError('auth')(error);
      assertNoSecret(error, password);
      return true;
    });
    await until(() => wrong.openConnections === 0); // the client closed its socket
    await sleep(30);
    assert.equal(wrong.connections, 1, 'the login was retried');
  });
}

for (const writes of ['whole', 'coalesce', 'bytes'] as const satisfies WriteMode[]) {
  test(`marker mode: 50 concurrent sends against srcds each get their own reply, including a 100 KB reply split by the server (${writes} writes)`, async (t) => {
    const f = fixture(t);
    const big = 'é'.repeat(25_000) + 'x'.repeat(50_000);
    assert.equal(Buffer.byteLength(big), 100_000);
    const reply = (command: string) => (command === 'big' ? big : `reply to ${command}`);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const delay = (command: string) => (command === 'command 0' ? held : 0);
    const server = await f.server({ flavor: 'srcds', writes, reply, delay });
    const rcon = await f.connect(server, 'marker');
    const commands = Array.from({ length: 50 }, (_, i) => (i === 20 ? 'big' : `command ${i}`));
    const sending = Promise.all(commands.map((command) => rcon.send(command)));
    // Pipelined: while the server holds the first command, 16 are written, and no more.
    const written = () => server.received.filter((packet) => packet.type === 2).length;
    await until(() => written() === 16);
    await sleep(30);
    assert.equal(written(), 16);
    release();
    const replies = await sending;
    assert.deepEqual(replies, commands.map(reply));
    assert.deepEqual(server.executed, commands, 'each command ran once, in order');
    assert.deepEqual(server.violations, []);
  });
}

test('marker mode against sponge fails: the server drops the connection', async (t) => {
  // This is why the minecraft mode exists: Sponge (and Minecraft) can't take the marker.
  const f = fixture(t);
  const server = await f.server({ flavor: 'sponge' });
  const rcon = await f.connect(server, 'marker', { reconnect: false });
  const closed = once(rcon, 'close');
  await assert.rejects(rcon.send('list'), isRconError('closed'));
  const [reason] = await closed;
  isRconError('closed')(reason);
  assert.ok(server.violations.length > 0, 'the server did not object');
});

test('minecraft mode against sponge works', async (t) => {
  const f = fixture(t);
  const long = 'y'.repeat(SPLIT * 2);
  const server = await f.server({ flavor: 'sponge', reply: (command) => (command === 'long' ? long : `ran ${command}`) });
  const rcon = await f.connect(server, 'minecraft');
  assert.equal(await rcon.send('list'), 'ran list');
  assert.equal(await rcon.send('long'), long);
  assert.equal(await rcon.send('list'), 'ran list');
  assert.deepEqual(server.violations, []);
});

/** A reply of exactly `size` bytes that is different for each `i`. */
function sized(size: number, i: number): string {
  return `<${i}>${'.'.repeat(size)}`.slice(0, size);
}

const burstRuns = [
  ['minecraft', 'whole'],
  ['minecraft', 'coalesce'],
  ['minecraft', 'bytes'],
  ['sponge', 'whole'],
] as const satisfies [SourceFlavor, WriteMode][];

for (const [flavor, writes] of burstRuns) {
  test(`minecraft mode: replies of 0, 4095, 4096, 8192 and 10000 bytes come back exactly, under a burst of 20 concurrent sends, and the server never sees two packets in one read (${flavor}, ${writes} writes)`, async (t) => {
    const f = fixture(t);
    const sizes = [0, 4095, 4096, 8192, 10_000];
    const reply = (command: string) => {
      const [, size, i] = command.split(' ');
      return sized(Number(size), Number(i));
    };
    const server = await f.server({ flavor, writes, reply });
    const rcon = await f.connect(server, 'minecraft');
    const commands = Array.from({ length: 20 }, (_, i) => `size ${sizes[i % sizes.length]} ${i}`);
    const replies = await Promise.all(commands.map((command) => rcon.send(command)));
    for (const [i, command] of commands.entries()) {
      assert.equal(replies[i], reply(command), `${command}: got ${replies[i]?.length} bytes`);
    }
    assert.deepEqual(server.violations, []);
    assert.deepEqual(server.executed, commands, 'each command ran once, in order');
  });
}

test('the factorio preset against the simulated Factorio, which never answers the empty packet: 20 concurrent sends each get their reply, sent as one packet however long', async (t) => {
  const f = fixture(t);
  // 100,000 bytes, which Factorio sends as one packet; and an empty reply for a command that prints nothing.
  const big = 'é'.repeat(25_000) + 'x'.repeat(50_000);
  const reply = (command: string) => (command === 'big' ? big : command === 'quiet' ? '' : `reply to ${command}`);
  const server = await f.server({ flavor: 'factorio', reply, delay: (command) => (command === 'slow' ? 50 : 0) });
  const rcon = await connect({ game: 'factorio', host: '127.0.0.1', port: server.port, password, reconnect: false, timeout: 2_000 });
  t.after(() => rcon.close());
  const kinds = ['big', 'quiet', 'slow', '/sc rcon.print(1)'];
  const commands = Array.from({ length: 20 }, (_, i) => kinds[i % kinds.length]!);
  const replies = await Promise.all(commands.map((command) => rcon.send(command)));
  for (const [i, command] of commands.entries()) assert.equal(replies[i], reply(command), `#${i} ${command}`);
  assert.deepEqual(server.executed, commands, 'each command ran once, in order');
  assert.deepEqual(server.violations, []);
});

/** Asserts an RconError with code protocol that says the server answers as CS2 does, and names both ways to fix it. */
function namesCs2Mode(error: unknown): boolean {
  isRconError('protocol')(error);
  const { message } = error as RconError;
  assert.match(message, /Counter-Strike 2/);
  assert.ok(message.includes("game: 'cs2'"), message);
  assert.ok(message.includes("source({ mode: 'cs2' })"), message);
  return true;
}

test("plain protocol: 'source' against the simulated CS2 closes the connection with protocol, naming the cs2 mode, and doesn't reconnect: the command and its marker come in one frame, so the output comes with the marker's id", async (t) => {
  // CS2 answers everything of one server frame with the id of the frame's last packet, which is why the cs2 preset has
  // a mode of its own. Marker mode used to take the output for the marker's answer and resolve ''.
  const f = fixture(t);
  const server = await f.server({ flavor: 'cs2' });
  const rcon = await f.connect(server, 'marker', { protocol: 'source' }); // reconnecting on, with short waits
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  const closed = once(rcon, 'close');
  const one = rejection(rcon.send('status'));
  const queued = rejection(rcon.send('queued')); // marker mode sends it at once; the server never answers it
  const [error] = (await closed) as [RconError];
  namesCs2Mode(error);
  const rejected = await one;
  isRconError('closed')(rejected);
  assert.equal((rejected as RconError).cause, error, 'the command fails with the session');
  isRconError('closed')(await queued);
  assert.deepEqual(server.executed, ['status', 'queued'], 'the commands ran');
  await new Promise((resolve) => setTimeout(resolve, 200)); // many times the backoff's waits
  assert.deepEqual(events, ['disconnect protocol']);
  assert.equal(server.connections, 1, 'no other login');
  assert.equal(rcon.state, 'closed');

  // A burst: all of it comes in one frame, under the last marker's id. None resolves, and none times out: each fails
  // with the session.
  const again = await f.connect(server, 'marker', { protocol: 'source', reconnect: false });
  const againClosed = once(again, 'close');
  const burst = ['a', 'b', 'c'].map((command) => rejection(again.send(command, { timeout: 5_000 })));
  const [reason] = (await againClosed) as [RconError];
  namesCs2Mode(reason);
  for (const failed of await Promise.all(burst)) {
    isRconError('closed')(failed);
    assert.equal((failed as RconError).cause, reason);
  }
  assert.deepEqual(server.executed.slice(2), ['a', 'b', 'c'], 'the burst ran');
});

/** A command marker mode sent, with the id of the empty packet it sent after it. */
interface Sent {
  readonly id: number;
  readonly body: string;
  readonly marker: number;
}

/**
 * A plain TCP server that answers as a real one did, from its recorded run (scripts/verify-servers/FINDINGS.md): the
 * login with AUTH_RESPONSE, and each command, written with its marker as marker mode does, with `answer`'s packets,
 * written together or one by one. It reads packets with a parser of its own, not the library's.
 */
async function recorded(
  f: ReturnType<typeof fixture>,
  answer: (command: { id: number; body: string }, marker: number) => [id: number, body: string | Buffer][],
  writes: 'together' | 'apart',
) {
  return replayed(f, 1, ([sent]) => answer(sent!, sent!.marker), writes);
}

/**
 * As recorded(), for a burst: it waits until `count` commands came, each with its marker, then answers them all at
 * once with `answer`'s packets, in the order the real server sent them.
 */
async function replayed(
  f: ReturnType<typeof fixture>,
  count: number,
  answer: (burst: Sent[]) => [id: number, body: string | Buffer][],
  writes: 'together' | 'apart',
) {
  const packet = (id: number, type: number, body: string | Buffer) => {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    const data = Buffer.alloc(14 + bytes.length);
    data.writeInt32LE(10 + bytes.length, 0);
    data.writeInt32LE(id, 4);
    data.writeInt32LE(type, 8);
    bytes.copy(data, 12);
    return data;
  };
  return f.raw((socket) => {
    let stream = Buffer.alloc(0);
    let command: { id: number; body: string } | undefined;
    let burst: Sent[] = [];
    socket.on('data', (chunk: Buffer) => {
      stream = Buffer.concat([stream, chunk]);
      while (stream.length >= 4 && stream.length >= stream.readInt32LE(0) + 4) {
        const size = stream.readInt32LE(0);
        const [id, type, body] = [stream.readInt32LE(4), stream.readInt32LE(8), stream.subarray(12, size + 2)];
        stream = stream.subarray(size + 4);
        if (type === 3) socket.write(packet(id, 2, ''));
        else if (type === 2) command = { id, body: body.toString() };
        else if (type === 0 && command) {
          burst.push({ ...command, marker: id });
          command = undefined;
          if (burst.length < count) continue;
          const packets = answer(burst).map(([answerId, text]) => packet(answerId, 0, text));
          burst = [];
          if (writes === 'together') socket.write(Buffer.concat(packets));
          else for (const each of packets) socket.write(each);
        }
      }
    });
  });
}

/** srcds's second answer to the empty packet. */
const TRAILER = Buffer.of(0x00, 0x01, 0x00, 0x00);

for (const writes of ['together', 'apart'] as const) {
  test(`marker mode against recorded runs: Counter-Strike: Source and Project Zomboid answer as before; CS2's answer, in one frame, ends the session with protocol (${writes})`, async (t) => {
    const f = fixture(t);
    // Counter-Strike: Source: the output with the command's id, then an empty packet and 00 01 00 00 with the marker's.
    const css = await recorded(
      f,
      ({ id, body }, marker) => [[id, body === 'quiet' ? '' : `${body} \n`], [marker, ''], [marker, TRAILER]],
      writes,
    );
    const rcon = await f.connect(css, 'marker', { reconnect: false });
    assert.equal(await rcon.send('echo rcon-marker'), 'echo rcon-marker \n');
    assert.equal(await rcon.send('quiet'), '', 'a command that prints nothing, which srcds answers with its own id');
    // Project Zomboid: the output with the command's id, then two empty packets with the marker's.
    const zomboid = await recorded(f, ({ id }, marker) => [[id, 'Players connected (0): \n'], [marker, ''], [marker, '']], writes);
    const pz = await f.connect(zomboid, 'marker', { reconnect: false });
    const replies = await Promise.all(['players', 'players', 'players'].map((command) => pz.send(command)));
    assert.deepEqual(replies, Array(3).fill('Players connected (0): \n'));
    // A server that answers with the marker's id before anything with the command's, even an empty packet, ends the
    // session: srcds and Project Zomboid always answer with the command's id first.
    const silent = await recorded(f, (_command, marker) => [[marker, ''], [marker, '']], writes);
    const answersFirst = await f.connect(silent, 'marker', { reconnect: false });
    const silentClosed = once(answersFirst, 'close');
    isRconError('closed')(await rejection(answersFirst.send('status')));
    namesCs2Mode(((await silentClosed) as [RconError])[0]);
    // CS2: the command and its marker, written together, come back in one frame, both with the marker's id.
    const cs2 = await recorded(f, (_command, marker) => [[marker, 'rcon-marker\n'], [marker, TRAILER]], writes);
    const wrong = await f.connect(cs2, 'marker', { reconnect: false });
    const closed = once(wrong, 'close');
    const failed = await rejection(wrong.send('echo rcon-marker'));
    const [reason] = (await closed) as [RconError];
    namesCs2Mode(reason);
    isRconError('closed')(failed);
    assert.equal((failed as RconError).cause, reason);
  });
}

for (const writes of ['together', 'apart'] as const) {
  test(`marker mode against Counter-Strike: Source's recorded answers to commands that print nothing: an empty packet with the command's own id comes first, alone and in a burst, so each resolves '' and the session stays (${writes})`, async (t) => {
    // scripts/verify-servers/FINDINGS.md, css, "raw: commands that print nothing, each followed by the empty marker
    // packet": srcds 11003710 answered each with an empty packet with its own id, then the marker's empty packet and
    // 00 01 00 00, written together or apart.
    const f = fixture(t);
    const quiet = ['sv_gravity 800', 'alias rcontest ""', 'sv_rcon_banpenalty 0', 'wait'];
    const alone = await recorded(f, ({ id }, marker) => [[id, ''], [marker, ''], [marker, TRAILER]], writes);
    const rcon = await f.connect(alone, 'marker', { reconnect: false });
    for (const command of quiet) assert.equal(await rcon.send(command), '', command);
    assert.equal(rcon.state, 'open');

    // The burst sv_gravity 800, status, alias rcontest "", each with its marker, in one write: srcds answered every
    // packet in order, and sent the three markers' 00 01 00 00 last. status's 294 bytes start as recorded; the rest
    // stands in for what wasn't.
    const status = 'hostname: Counter-Strike'.padEnd(294, '.');
    const server = await replayed(
      f,
      3,
      ([gravity, shown, alias]) => [
        [gravity!.id, ''],
        [gravity!.marker, ''],
        [shown!.id, status],
        [shown!.marker, ''],
        [alias!.id, ''],
        [alias!.marker, ''],
        [gravity!.marker, TRAILER],
        [shown!.marker, TRAILER],
        [alias!.marker, TRAILER],
      ],
      writes,
    );
    const burst = await f.connect(server, 'marker', { reconnect: false });
    const commands = ['sv_gravity 800', 'status', 'alias rcontest ""'];
    assert.deepEqual(await Promise.all(commands.map((command) => burst.send(command))), ['', status, '']);
    assert.equal(burst.state, 'open');
  });
}

for (const writes of ['whole', 'coalesce', 'bytes'] as const satisfies WriteMode[]) {
  test(`marker mode against srcds: a command that prints nothing resolves '', alone and in a burst (${writes} writes)`, async (t) => {
    const f = fixture(t);
    const server = await f.server({ flavor: 'srcds', writes, reply: (command) => (command.startsWith('quiet') ? '' : `ran ${command}`) });
    const rcon = await f.connect(server, 'marker', { reconnect: false });
    assert.equal(await rcon.send('quiet'), '');
    // Led by two commands that print nothing, as a burst that CS2 would answer with the last marker's id only.
    const commands = Array.from({ length: 12 }, (_, i) => (i % 3 === 2 ? `loud ${i}` : `quiet ${i}`));
    assert.deepEqual(await Promise.all(commands.map((command) => rcon.send(command))), commands.map(server.reply));
    assert.equal(rcon.state, 'open');
  });
}

test("plain protocol: 'source' against the simulated CS2: no command of a burst resolves, whichever prints nothing; the first answer, with a marker's id, ends the session and fails them all", async (t) => {
  const f = fixture(t);
  const reply = (command: string) => (command === 'quiet' ? '' : `reply to ${command}`);
  const server = await f.server({ flavor: 'cs2', reply });
  for (const burst of [['quiet'], ['quiet', 'a', 'b'], ['a', 'quiet', 'b'], ['status', 'a', 'b']]) {
    const rcon = await f.connect(server, 'marker', { reconnect: false });
    const closed = once(rcon, 'close');
    // Each command goes out with its marker, so CS2's frames end with a marker, whose id its first answer carries.
    const results = await Promise.allSettled(burst.map((command) => rcon.send(command)));
    const [reason] = (await closed) as [RconError];
    namesCs2Mode(reason);
    for (const [i, result] of results.entries()) {
      assert.equal(result.status, 'rejected', `${burst} #${i} resolved`);
      isRconError('closed')((result as PromiseRejectedResult).reason);
      assert.equal(((result as PromiseRejectedResult).reason as RconError).cause, reason, `${burst} #${i}`);
    }
  }
});

test('marker mode against the simulated Minecraft still fails with closed, as Minecraft drops the connection: the check for CS2 never sees a packet', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'minecraft' });
  const rcon = await f.connect(server, 'marker', { reconnect: false });
  const closed = once(rcon, 'close');
  await assert.rejects(rcon.send('list'), isRconError('closed'));
  const [reason] = (await closed) as [RconError];
  isRconError('closed')(reason);
});

test('only marker mode checks for CS2: minecraft, single and cs2 modes against their simulators keep their replies, empty or not', async (t) => {
  const f = fixture(t);
  const reply = (command: string) => (command === 'quiet' ? '' : `ran ${command}`);
  for (const [flavor, mode] of [['minecraft', 'minecraft'], ['factorio', 'single'], ['cs2', 'cs2']] as const) {
    const server = await f.server({ flavor, reply });
    const rcon = await f.connect(server, mode, { reconnect: false });
    const commands = ['quiet', 'status', 'quiet', 'quiet', 'echo hi'];
    assert.deepEqual(await Promise.all(commands.map((command) => rcon.send(command))), commands.map(reply), mode);
    assert.equal(rcon.state, 'open', mode);
    assert.deepEqual(server.violations, [], mode);
  }
});

test("the cs2 preset against the simulated CS2, which answers everything of one server frame with the id of the frame's last packet: 20 concurrent sends each get their own reply, sent as one packet however long", async (t) => {
  const f = fixture(t);
  // CS2 sent cvarlist's 361,350 bytes as one packet; a command that prints nothing, or an empty one, gets an empty one.
  const big = 'é'.repeat(25_000) + 'x'.repeat(50_000);
  const quiet = new Set(['sv_cheats 0', '']);
  const reply = (command: string) => (command === 'cvarlist' ? big : quiet.has(command) ? '' : `ran ${command}`);
  const server = await f.server({ flavor: 'cs2', reply, delay: (command) => (command === 'slow' ? 50 : 0) });
  const rcon = await connect({ game: 'cs2', host: '127.0.0.1', port: server.port, password, reconnect: false, timeout: 2_000 });
  t.after(() => rcon.close());
  const kinds = ['cvarlist', 'sv_cheats 0', 'slow', '', 'status'];
  const commands = Array.from({ length: 20 }, (_, i) => kinds[i % kinds.length]!);
  const replies = await Promise.all(commands.map((command) => rcon.send(command)));
  for (const [i, command] of commands.entries()) assert.equal(replies[i], reply(command), `#${i} ${command}`);
  assert.deepEqual(server.executed, commands, 'each command ran once, in order');
  assert.deepEqual(server.violations, []);
});

test('the cs2 preset after another rcon client disconnects, when CS2 sends an answer again with the id of the packet after it: each command still gets its own reply', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'cs2', reply: (command) => (command === 'sv_cheats 0' ? '' : `ran ${command}`) });
  const options = { game: 'cs2', host: '127.0.0.1', port: server.port, password, reconnect: false, timeout: 2_000 } as const;
  const rcon = await connect(options);
  t.after(() => rcon.close());
  const visit = async () => {
    const visitor = await connect(options);
    await visitor.send('status');
    await visitor.close();
    await until(() => server.openConnections === 1);
  };
  for (const round of [1, 2]) {
    await visit();
    assert.equal(await rcon.send(`echo ${round}`), `ran echo ${round}`);
    assert.equal(await rcon.send('sv_cheats 0'), '', 'the command after the first got its own reply');
    assert.equal(await rcon.send('status'), 'ran status');
  }
  await visit();
  const commands = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? `echo ${i}` : 'sv_cheats 0'));
  assert.deepEqual(await Promise.all(commands.map((command) => rcon.send(command))), commands.map(server.reply));
  assert.deepEqual(server.violations, []);
});

test('single mode: a command can be 4 MiB less the header, 4,194,294 bytes (Factorio ran 4,000,000); an empty command is a TypeError, as the server never answers it', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'factorio', reply: (command) => `ran ${Buffer.byteLength(command)} bytes` });
  const rcon = await f.connect(server, 'single');
  const limit = 4 * 1024 * 1024 - 10;
  assert.equal(await rcon.send('x'.repeat(5_000)), 'ran 5000 bytes', 'over the marker mode\'s 4,086');
  assert.equal(await rcon.send('x'.repeat(limit)), `ran ${limit} bytes`);
  const written = server.received.length;
  await assert.rejects(rcon.send('x'.repeat(limit + 1)), (error) => error instanceof RangeError && error.message.includes(`${limit} bytes`));
  await assert.rejects(rcon.send(''), (error) => error instanceof TypeError && /empty/.test(error.message));
  await assert.rejects(rcon.send('a\0b'), TypeError);
  assert.equal(server.received.length, written, 'a rejected command was written');
  // Whitespace is not empty: Factorio answers it, with an empty reply.
  server.reply = (command) => (command.trim() === '' ? '' : `ran ${command}`);
  assert.equal(await rcon.send('   '), '');
  assert.equal(await rcon.send('/version'), 'ran /version');
  assert.equal(rcon.state, 'open');
  assert.deepEqual(server.violations, []);
});

for (const [flavor, mode] of [['factorio', 'single'], ['cs2', 'cs2']] as const) {
  test(`${mode} mode: a reply is one packet, so the client reads one as long as a reply may be, 16 MiB with its header; a longer one ends the session with protocol and says why; at the login, a packet too long still means the server may not be Source`, async (t) => {
    // One packet's cost against MAX_REPLY_BYTES is its body plus PACKET_COST, as in every protocol.
    const largest = MAX_REPLY_BYTES - PACKET_COST;
    const f = fixture(t);
    const server = await f.server({ flavor, reply: (command) => 'x'.repeat(Number(command)) });
    const rcon = await f.connect(server, mode, { timeout: 20_000 });
    const five = 5 * 1024 * 1024; // over the 4 MiB the reader takes from srcds and Minecraft, which split far below it
    assert.equal((await rcon.send(String(five))).length, five);
    assert.equal((await rcon.send(String(largest))).length, largest);

    const disconnected = once(rcon, 'disconnect');
    const reconnected = once(rcon, 'reconnect');
    const over = rejection(rcon.send(String(largest + 1)));
    const [error] = (await disconnected) as [RconError];
    isRconError('protocol')(error);
    assert.equal(error.message, `The server sent a reply over ${MAX_REPLY_BYTES} bytes`);
    isRconError('closed')(await over);
    await reconnected;
    assert.equal(await rcon.send('5'), 'xxxxx');
    assert.deepEqual(server.violations, []);

    // Before the login is answered, a packet is the login's answer, so one too long means the server isn't Source's.
    const http = await f.raw((socket) => socket.once('data', () => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')));
    await assert.rejects(f.connect(http, mode), (rejected) => {
      isRconError('protocol')(rejected);
      assert.match((rejected as RconError).message, /it may not be a Source rcon server/);
      return true;
    });
  });
}

test('minecraft mode: a command over 1446 bytes rejects with RangeError; marker mode: over 4086 bytes; cs2 mode: over 510, as CS2 runs none longer and answers it as if it ran', async (t) => {
  const f = fixture(t);
  for (const [flavor, mode, limit] of [
    ['minecraft', 'minecraft', 1446],
    ['srcds', 'marker', 4086],
    ['cs2', 'cs2', 510],
  ] as const) {
    const server = await f.server({ flavor });
    const rcon = await f.connect(server, mode);
    const longest = 'x'.repeat(limit);
    assert.equal(await rcon.send(longest), `ran ${longest}`, `${mode}: the longest command`);

    const written = server.received.length;
    const namesTheLimit = (error: unknown) => {
      assert.ok(error instanceof RangeError, `${mode}: expected a RangeError, got ${inspect(error)}`);
      assert.match(error.message, new RegExp(`${limit} bytes`));
      return true;
    };
    await assert.rejects(rcon.send('x'.repeat(limit + 1)), namesTheLimit);
    // One character short of the limit, but one byte over: the limit counts bytes.
    await assert.rejects(rcon.send(`${'x'.repeat(limit - 1)}é`), namesTheLimit);
    await assert.rejects(rcon.send('say a\0b'), TypeError);
    assert.equal(server.received.length, written, `${mode}: a rejected command was written`);
    assert.equal(rcon.state, 'open');
    assert.equal(await rcon.send('still works'), 'ran still works');
    assert.deepEqual(server.violations, []);
  }
  // A command one byte over the limit is rejected at once, not queued behind a slow command until it times out.
  const server = await f.server({ flavor: 'minecraft', delay: (command) => (command === 'slow' ? 300 : 0) });
  const rcon = await f.connect(server, 'minecraft');
  const slow = rcon.send('slow');
  const started = performance.now();
  await assert.rejects(rcon.send(`${'x'.repeat(1445)}é`, { timeout: 100 }), RangeError);
  assert.ok(performance.now() - started < 50, 'it waited in the queue');
  assert.equal(await slow, 'ran slow');
  // A NUL in the password is a TypeError at connect, before anything is sent.
  const unused = await f.server({ flavor: 'srcds' });
  await assert.rejects(f.connect(unused, 'marker', { password: 'pass\0word' }), TypeError);
  assert.equal(unused.connections, 0);
});

test('marker mode: an emoji straddling the 4096-byte split decodes intact', async (t) => {
  const f = fixture(t);
  const before = 'a'.repeat(SPLIT - 2);
  const text = `${before}😀${'b'.repeat(10)}`;
  // The emoji's four bytes are 4094 to 4097, so srcds's split cuts it in half.
  assert.equal(Buffer.byteLength(before), SPLIT - 2);
  const server = await f.server({ flavor: 'srcds', reply: () => text });
  const rcon = await f.connect(server, 'marker');
  assert.equal(await rcon.send('emoji'), text);
});

test('minecraft mode: replies split at 4096 characters, with a last body over 4096 bytes or an emoji cut in two, come back as the server sent them', async (t) => {
  const f = fixture(t);
  const replies: Record<string, string> = {
    // One body of 3,000 characters, 6,000 bytes: the last, though not under 4,096 bytes.
    one: 'é'.repeat(3000),
    // A body of 4,096 characters (8,192 bytes), then one of 904 (1,808 bytes).
    two: 'é'.repeat(5000),
    // The emoji is characters 4,095 and 4,096: Minecraft cuts it in two, and sends each half as "?".
    cut: `${'a'.repeat(SPLIT - 1)}😀b`,
    // One character earlier, it is whole in the first body.
    whole: `${'a'.repeat(SPLIT - 2)}😀b`,
  };
  const server = await f.server({ flavor: 'minecraft', reply: (command) => replies[command] ?? `ran ${command}` });
  const rcon = await f.connect(server, 'minecraft');
  const logins = () => server.received.filter((packet) => packet.type === 3).length;
  assert.equal(await rcon.send('one'), replies.one);
  assert.equal(logins(), 2, 'a body of 4096 bytes or more is followed by the marker');
  assert.equal(await rcon.send('two'), replies.two);
  assert.equal(await rcon.send('cut'), `${'a'.repeat(SPLIT - 1)}??b`);
  assert.equal(await rcon.send('whole'), replies.whole);
  assert.equal(await rcon.send('next'), 'ran next');
  assert.deepEqual(server.violations, []);
});

for (const [flavor, mode] of pairs) {
  test(`late packets of a timed-out command are discarded; the next command gets only its own reply (${flavor}, ${mode} mode)`, async (t) => {
    const f = fixture(t);
    const late = 'late '.repeat(2_000); // 10,000 bytes, in three packets (one from Factorio)
    const server = await f.server({
      flavor,
      delay: (command) => (command === 'slow' ? 600 : 0),
      reply: (command) => (command === 'slow' ? late : `ran ${command}`),
    });
    const rcon = await f.connect(server, mode);
    await assert.rejects(rcon.send('slow', { timeout: 50 }), isRconError('timeout'));
    const next = rcon.send('next');
    if (oneAtATime(mode)) {
      // The next command waits for the late reply, so the server never has two packets unread.
      await sleep(150);
      assert.ok(!server.received.some((packet) => packet.body === 'next'), 'written before the late reply came');
    }
    assert.equal(await next, 'ran next');
    assert.equal(await rcon.send('after'), 'ran after');
    assert.deepEqual(server.executed, ['slow', 'next', 'after']);
    assert.deepEqual(server.violations, []);
  });
}

for (const mode of ['minecraft', 'cs2'] as const) {
  test(`${mode} mode: a drop keeps the connection queue but never replays a command held by the protocol`, async (t) => {
    const f = fixture(t);
    const server = await f.server({ flavor: mode, delay: (command) => (command === 'A' ? Infinity : 0) });
    const protocol = source({ mode });
    const dispatched: string[] = [];
    const rcon = await f.connect(server, mode, {
      protocol: {
        ...protocol,
        async open(context, signal) {
          const session = await protocol.open(context, signal);
          return {
            maxInFlight: session.maxInFlight,
            send(command, signal) {
              dispatched.push(command);
              return session.send(command, signal);
            },
            close: () => session.close(),
          };
        },
      },
    });

    await assert.rejects(rcon.send('A', { timeout: 140 }), isRconError('timeout'));
    const b = assert.rejects(rcon.send('B'), isRconError('closed'));
    const c = rcon.send('C');
    // B is waiting for A's reply inside Source. C is still in the connection queue.
    await until(() => dispatched.includes('B') && server.executed.includes('A'));
    assert.deepEqual(dispatched, ['A', 'B']);
    assert.deepEqual(server.executed, ['A']);
    server.dropConnections();
    await b;
    assert.equal(await c, 'ran C');
    assert.equal(await rcon.send('D'), 'ran D');
    assert.deepEqual(dispatched, ['A', 'B', 'C', 'D']);
    assert.deepEqual(server.executed, ['A', 'C', 'D']);
    assert.ok(!server.received.some((packet) => packet.body === 'B'), 'B reached the server');
    assert.equal(server.connections, 2);
    assert.deepEqual(server.violations, []);
  });
}

test('minecraft mode: a command that times out waiting behind an unanswered one drops the connection; the next works after the reconnect', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'minecraft', delay: (command) => (command === 'A' ? Infinity : 0) });
  const rcon = await f.connect(server, 'minecraft');
  const events: string[] = [];
  rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
  rcon.on('reconnect', () => events.push('reconnect'));
  const reconnected = once(rcon, 'reconnect');

  const a = rcon.send('A', { timeout: 50 });
  const b = rcon.send('B', { timeout: 150 });
  await assert.rejects(a, isRconError('timeout'));
  // B never reaches the server: A's reply never comes, so the server still has A to answer.
  await assert.rejects(b, isRconError('timeout'));
  await reconnected;
  assert.equal(await rcon.send('C'), 'ran C');

  assert.deepEqual(events, ['disconnect timeout', 'reconnect']);
  assert.deepEqual(server.executed, ['A', 'C']);
  assert.ok(!server.received.some((packet) => packet.body === 'B'), 'B was written');
  assert.deepEqual(server.violations, []);
  assert.equal(server.connections, 2);
});

test('minecraft mode: a password changed on the server fails the marker login; that send and the queue reject auth and the connection closes with auth', async (t) => {
  const f = fixture(t);
  const server = await f.server({
    flavor: 'minecraft',
    reply: (command) => (command === 'full' ? 'x'.repeat(SPLIT) : `ran ${command}`),
  });
  const rcon = await f.connect(server, 'minecraft');
  const closed = once(rcon, 'close');
  server.password = 'changed';
  const full = rcon.send('full'); // a full 4,096-byte body: the client logs in again as a marker
  const queued = rcon.send('queued');
  await assert.rejects(full, isRconError('auth'));
  await assert.rejects(queued, isRconError('auth'));
  const [reason] = await closed;
  isRconError('auth')(reason);
  assert.equal(rcon.state, 'closed');
  await sleep(30);
  assert.equal(server.connections, 1, 'it logged in again after a rejected password');
  assert.deepEqual(server.executed, ['full']);
});

for (const [flavor, mode] of pairs) {
  test(`server closes the socket → disconnect, in-flight commands reject closed, reconnect logs in again (${flavor}, ${mode} mode)`, async (t) => {
    const f = fixture(t);
    const server = await f.server({ flavor });
    const rcon = await f.connect(server, mode);
    const events: string[] = [];
    rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
    rcon.on('reconnect', () => events.push('reconnect'));
    const reconnected = once(rcon, 'reconnect');

    if (!oneAtATime(mode)) {
      server.dropAfter(1);
      // Pipelined: all three are written at once, and the server drops the connection at the second.
      const [a, b, c] = ['a', 'b', 'c'].map((command) => rcon.send(command));
      assert.equal(await a, 'ran a');
      await assert.rejects(b!, isRconError('closed'));
      await assert.rejects(c!, isRconError('closed'));
    } else {
      server.dropAfter(0);
      // One at a time: y waits in the queue while x is in flight, then runs after the reconnect.
      const x = rcon.send('x');
      const y = rcon.send('y');
      await assert.rejects(x, isRconError('closed'));
      assert.equal(await y, 'ran y');
    }
    await reconnected;
    assert.deepEqual(events, ['disconnect closed', 'reconnect']);
    assert.equal(server.connections, 2);
    assert.equal(server.received.filter((packet) => packet.type === 3).length, 2, 'two logins');
    assert.equal(await rcon.send('d'), 'ran d');
    assert.deepEqual(server.executed, oneAtATime(mode) ? ['y', 'd'] : ['a', 'd']);
  });
}

for (const [flavor, mode] of pairs) {
  test(`send() cancelled through its own AbortSignal rejects with the reason at once; its late output is discarded (${flavor}, ${mode} mode)`, async (t) => {
    const f = fixture(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({
      flavor,
      delay: (command) => (command === 'held' ? held : 0),
      reply: (command) => (command === 'held' ? 'late output '.repeat(1_000) : `ran ${command}`),
    });
    const rcon = await f.connect(server, mode);

    const controller = new AbortController();
    const cancelled = rcon.send('held', { signal: controller.signal });
    await until(() => server.executed.includes('held'));
    const reason = new Error('the user gave up');
    controller.abort(reason);
    await assert.rejects(cancelled, (error) => error === reason);

    // In minecraft and cs2 mode the next command waits for the cancelled one's late reply; in marker and single mode
    // the server answers in order. Either way it gets only its own reply.
    const next = rcon.send('next');
    release();
    assert.equal(await next, 'ran next');

    // An already-aborted signal rejects before anything is written.
    const before = server.received.length;
    await assert.rejects(rcon.send('never', { signal: AbortSignal.abort(reason) }), (error) => error === reason);
    assert.equal(server.received.length, before);
    assert.equal(await rcon.send('after'), 'ran after');
    assert.deepEqual(server.executed, ['held', 'next', 'after']);
    assert.deepEqual(server.violations, []);
  });
}

test('close() while reconnecting stops the reconnect and resolves at once', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'srcds' });
  const rcon = await f.connect(server, 'marker', { reconnect: { initialDelay: 60_000 } });
  const disconnected = once(rcon, 'disconnect');
  const closeEvents: unknown[] = [];
  rcon.on('close', (error) => closeEvents.push(error));
  server.dropAfter(0);
  await assert.rejects(rcon.send('dropped'), isRconError('closed'));
  await disconnected;
  assert.equal(rcon.state, 'reconnecting');

  const queued = rcon.send('queued'); // waits for the reconnect that never comes
  const started = performance.now();
  await rcon.close();
  assert.ok(performance.now() - started < 1_000);
  assert.equal(rcon.state, 'closed');
  await assert.rejects(queued, isRconError('closed'));
  assert.deepEqual(closeEvents, [undefined]);
  await sleep(30);
  assert.equal(server.connections, 1, 'it reconnected after close()');
});

test("close() during a reconnect's login aborts the login and closes its socket", async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'minecraft' });
  const rcon = await f.connect(server, 'minecraft', { reconnect: { initialDelay: 1, maxDelay: 1 } });
  const closeEvents: unknown[] = [];
  rcon.on('close', (error) => closeEvents.push(error));
  rcon.on('reconnect', () => assert.fail('the login was not answered, so it must not reconnect'));

  server.answerLogins = false;
  server.dropAfter(0);
  await assert.rejects(rcon.send('dropped'), isRconError('closed'));
  // The reconnect has connected and sent its login, which the server leaves unanswered.
  await until(() => server.connections === 2 && server.received.filter((packet) => packet.type === 3).length === 2);
  assert.equal(rcon.state, 'reconnecting');
  assert.equal(server.openConnections, 1);

  const started = performance.now();
  await rcon.close();
  assert.ok(performance.now() - started < 1_000);
  assert.equal(rcon.state, 'closed');
  assert.deepEqual(closeEvents, [undefined]);
  await until(() => server.openConnections === 0); // the reconnect's socket is closed
  await sleep(30);
  assert.equal(server.connections, 2, 'it tried again after close()');
});

test('connection refused → connect rejects code refused; an unresolvable host (name.invalid) → refused', async () => {
  const options = { password, protocol: source() };
  const port = await freePort();
  await assert.rejects(connect({ ...options, host: '127.0.0.1', port }), isRconError('refused'));
  await assert.rejects(connect({ ...options, host: 'name.invalid', port: 27015 }), isRconError('refused'));
});

test("host: 'localhost' with the server on 127.0.0.1 works", async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'srcds', host: '127.0.0.1' });
  const rcon = await f.connect(server, 'marker', { host: 'localhost' });
  assert.equal(await rcon.send('status'), 'ran status');
});

test('connectTimeout, or an aborted signal, during the login rejects at once and closes the socket', async (t) => {
  const f = fixture(t);
  const silent = await f.raw(() => {}); // accepts, then never answers the login
  const options = { host: '127.0.0.1', port: silent.port, password, protocol: source() };
  const started = performance.now();
  await assert.rejects(connect({ ...options, connectTimeout: 100 }), isRconError('timeout'));
  assert.ok(performance.now() - started < 1_000);
  await until(() => silent.accepted === 1 && silent.open === 0);

  const controller = new AbortController();
  const connecting = connect({ ...options, signal: controller.signal });
  await until(() => silent.accepted === 2);
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(connecting, (error) => error === reason);
  await until(() => silent.open === 0);
});

test('a packet with a bad size: at the login, connect rejects code protocol; mid-session, the connection drops with protocol', async (t) => {
  const f = fixture(t);
  const http = await f.raw((socket) => socket.once('data', () => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')));
  await assert.rejects(f.connect(http, 'marker'), isRconError('protocol'));

  const server = await f.server({ flavor: 'srcds', delay: (command) => (command === 'hang' ? Infinity : 0) });
  const rcon = await f.connect(server, 'marker');
  const disconnected = once(rcon, 'disconnect');
  const reconnected = once(rcon, 'reconnect');
  const pending = rcon.send('hang');
  await until(() => server.executed.includes('hang'));
  server.inject(brokenPacket);
  const [error] = (await disconnected) as [RconError];
  isRconError('protocol')(error);
  await assert.rejects(pending, (rejected) => {
    isRconError('closed')(rejected);
    assert.equal((rejected as RconError).cause, error);
    return true;
  });
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after');
});

test('encoding latin1: commands and replies are Latin-1 bytes', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'srcds', encoding: 'latin1', reply: (command) => `${command} café` });
  const rcon = await f.connect(server, 'marker', { encoding: 'latin1' });
  assert.equal(await rcon.send('say é'), 'say é café');
  assert.deepEqual(server.executed, ['say é']);
  // A character Latin-1 can't carry is a TypeError, never a silently changed byte.
  const namesLatin1 = (error: unknown) => error instanceof TypeError && /'latin1'/.test(error.message);
  await assert.rejects(rcon.send('say 5 €'), namesLatin1);
  assert.deepEqual(server.executed, ['say é']);
  await assert.rejects(f.connect(server, 'marker', { encoding: 'latin1', password: 'pass€word' }), namesLatin1);
  assert.equal(server.connections, 1);
});

test("a password over the mode's limit is a RangeError at connect; one of exactly the limit logs in", async (t) => {
  const f = fixture(t);
  for (const [flavor, mode, limit] of [
    ['minecraft', 'minecraft', 1446],
    ['srcds', 'marker', 4086],
    ['cs2', 'cs2', 1014],
  ] as const) {
    const longest = 'p'.repeat(limit);
    const server = await f.server({ flavor, password: longest });
    const rcon = await f.connect(server, mode, { password: longest });
    assert.equal(await rcon.send('status'), 'ran status');
    // One character short, but one byte over.
    const tooLong = `${'p'.repeat(limit - 1)}é`;
    await assert.rejects(f.connect(server, mode, { password: tooLong }), (error) => {
      assert.ok(error instanceof RangeError, `${mode}: ${inspect(error)}`);
      assert.match(error.message, new RegExp(`${limit} bytes`));
      assertNoSecret(error, tooLong);
      return true;
    });
    assert.equal(server.connections, 1, `${mode}: it connected with a password it can't send`);
    assert.deepEqual(server.violations, []);
  }
});

test('a reply over 16 MiB, counting its bytes plus 14 per packet, ends the session with code protocol; the largest that fits comes back', async (t) => {
  assert.equal(MAX_REPLY_BYTES, 16 * 1024 * 1024);
  // The simulated srcds splits a reply into bodies of SPLIT bytes, so a reply of n bytes costs this much.
  const cost = (n: number) => n + PACKET_COST * Math.max(1, Math.ceil(n / SPLIT));
  let largest = MAX_REPLY_BYTES;
  while (cost(largest) > MAX_REPLY_BYTES) largest--;
  const f = fixture(t);
  const server = await f.server({ flavor: 'srcds', reply: (command) => 'x'.repeat(Number(command)) });
  const rcon = await f.connect(server, 'marker');
  assert.equal((await rcon.send(String(largest))).length, largest);

  const disconnected = once(rcon, 'disconnect');
  const reconnected = once(rcon, 'reconnect');
  const over = rejection(rcon.send(String(largest + 1)));
  const [error] = (await disconnected) as [RconError];
  isRconError('protocol')(error);
  const rejected = await over;
  isRconError('closed')(rejected);
  assert.equal((rejected as RconError).cause, error);
  await reconnected;
  assert.equal(await rcon.send('5'), 'xxxxx');
});

test('a flood of empty packets for a waiting command ends the session with code protocol', async (t) => {
  const f = fixture(t);
  const server = await f.server({ flavor: 'srcds', delay: (command) => (command === 'hang' ? Infinity : 0) });
  const rcon = await f.connect(server, 'marker');
  let dropped: RconError | undefined;
  rcon.on('disconnect', (error) => (dropped = error));
  const pending = rejection(rcon.send('hang'));
  await until(() => server.received.some((packet) => packet.body === 'hang'));
  const { id } = server.received.find((packet) => packet.body === 'hang')!;

  // Just enough empty RESPONSE_VALUE packets with the waiting id to go over the cap.
  const count = Math.floor(MAX_REPLY_BYTES / PACKET_COST) + 1;
  const flood = Buffer.alloc(count * 14);
  for (let offset = 0; offset < flood.length; offset += 14) {
    flood.writeInt32LE(10, offset);
    flood.writeInt32LE(id, offset + 4);
  }
  server.inject(flood);
  await until(() => dropped !== undefined, 10_000);
  isRconError('protocol')(dropped);
  isRconError('closed')(await pending);
});

test('a reply that fails to decode ends the session with code protocol, and nothing escapes the socket listener', async (t) => {
  const f = fixture(t);
  const odd = 7_777; // no other buffer in this test has this length
  const server = await f.server({ flavor: 'srcds', reply: (command) => (command === 'odd' ? 'z'.repeat(odd) : `ran ${command}`) });
  const rcon = await f.connect(server, 'marker');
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
  assert.equal((rejected as RconError).cause, error);
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after');
});

test('source() options are checked', () => {
  assert.equal(source().name, 'source');
  assert.equal(source({ mode: 'minecraft' }).name, 'source');
  assert.equal(source({ mode: 'single' }).name, 'source');
  assert.equal(source({ mode: 'cs2' }).name, 'source');
  assert.throws(() => source({ mode: 'nope' as 'marker' }), /'marker', 'minecraft', 'single' or 'cs2'/);
  assert.throws(() => source(null as unknown as {}), TypeError);
});

test('no password in any error', async (t) => {
  const f = fixture(t);
  const errors: unknown[] = [];
  const base = { password, protocol: source() };

  // auth
  const wrong = await f.server({ flavor: 'srcds', password: 'not the one the client has' });
  errors.push(await rejection(f.connect(wrong, 'marker')));
  // refused, by the port and by DNS
  errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: await freePort() })));
  errors.push(await rejection(connect({ ...base, host: 'name.invalid', port: 27015 })));
  // timeout while logging in
  const silent = await f.raw(() => {});
  errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: silent.port, connectTimeout: 100 })));
  // protocol while logging in
  const http = await f.raw((socket) => socket.once('data', () => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')));
  errors.push(await rejection(f.connect(http, 'marker')));

  const server = await f.server({
    flavor: 'minecraft',
    delay: (command) => (command === 'slow' ? 200 : command === 'hang' ? Infinity : 0),
    reply: (command) => (command === 'full' ? 'x'.repeat(SPLIT) : `ran ${command}`),
  });
  const rcon = await f.connect(server, 'minecraft');
  rcon.on('disconnect', (error) => errors.push(error));
  rcon.on('close', (error) => errors.push(error));
  // a command timeout
  errors.push(await rejection(rcon.send('slow', { timeout: 50 })));
  // closed: the server drops the connection
  let reconnected = once(rcon, 'reconnect');
  server.dropAfter(0);
  errors.push(await rejection(rcon.send('dropped')));
  await reconnected;
  // protocol mid-session
  reconnected = once(rcon, 'reconnect');
  const pending = rejection(rcon.send('hang'));
  await until(() => server.executed.includes('hang'));
  server.inject(brokenPacket);
  errors.push(await pending);
  await reconnected;
  // auth mid-session
  const closed = once(rcon, 'close');
  server.password = 'changed';
  errors.push(await rejection(rcon.send('full')));
  await closed;

  const codes = new Set(errors.map((error) => (error as RconError).code));
  assert.deepEqual([...codes].sort(), ['auth', 'closed', 'protocol', 'refused', 'timeout']);
  for (const error of errors) {
    assertNoSecret(error, password);
    assertNoSecret(error, 'RAW-PACKET-BYTES');
    assertNoSecret(error, 'Bad Request');
  }
});

test('process exits at once after close', async (t) => {
  const f = fixture(t);
  const hang = (command: string) => (command === 'hangs' ? Infinity : 0);
  const srcds = await f.server({ flavor: 'srcds', delay: hang });
  const minecraft = await f.server({ flavor: 'minecraft', delay: hang });
  const started = Date.now();
  const result = await runNode(
    `
    const { connect, source } = require('@kldzj/rcon');
    (async () => {
      const options = { host: '127.0.0.1', password: ${JSON.stringify(password)} };
      const marker = await connect({ ...options, port: ${srcds.port}, protocol: 'source' });
      const mc = await connect({ ...options, port: ${minecraft.port}, protocol: source({ mode: 'minecraft' }) });
      console.log(await marker.send('one') + ',' + await mc.send('two'));
      // A command in flight on each connection while close() runs.
      const pending = [marker.send('hangs'), mc.send('hangs')].map((p) => p.catch((error) => error.code));
      await new Promise((resolve) => setTimeout(resolve, 50));
      await Promise.all([marker.close(), mc.close()]);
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
  const [replies, codes, closedLine] = result.stdout.trim().split('\n');
  assert.equal(replies, 'ran one,ran two');
  assert.equal(codes, 'closed,closed');
  const closedAt = Number(closedLine?.replace('closed at ', ''));
  assert.ok(closedAt >= started, result.stdout);
  assert.ok(exited - closedAt < 2_000, `the child lived ${exited - closedAt} ms after close()`);
});
