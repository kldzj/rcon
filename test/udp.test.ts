import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { inspect } from 'node:util';
import { RconError } from '../src/index';
import type { RconErrorCode } from '../src/index';
import { openUdp, oob } from '../src/protocols/udp';
import type { UdpLink } from '../src/protocols/udp';

// The module object itself, not a copy, so mocking its lookup reaches udp.ts.
const dns: typeof import('node:dns/promises') = require('node:dns/promises');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isRconError(code: RconErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  };
}

/** A UDP server on 127.0.0.1 that answers every datagram with `pong <datagram>`, closed when the test ends. */
async function pongServer(t: TestContext) {
  const socket = createSocket('udp4');
  const senders: RemoteInfo[] = [];
  socket.on('message', (data, rinfo) => {
    senders.push(rinfo);
    socket.send(Buffer.concat([Buffer.from('pong '), data]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => socket.close(resolve));
  };
  t.after(close);
  return { port: socket.address().port, senders, close };
}

/** A probe that sends `ping` and resolves on the first answer; rejects with the signal's reason, or after `ms`. */
function pingProbe(ms = 2_000) {
  const attempts: { reason: unknown }[] = [];
  const probe = (link: UdpLink, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const attempt: { reason: unknown } = { reason: undefined };
      attempts.push(attempt);
      const done = (error?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        link.off('packet', onPacket);
        attempt.reason = error;
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAbort = () => done(signal.reason);
      const onPacket = () => done();
      const timer = setTimeout(() => done(new RconError('timeout', 'no pong')), ms);
      signal.addEventListener('abort', onAbort, { once: true });
      link.on('packet', onPacket);
      link.send(Buffer.from('ping'));
    });
  return { probe, attempts };
}

/** How many UDP sockets are open. A closed socket's handle goes on the event loop's next turn, so it waits for that. */
async function udpHandles(): Promise<number> {
  await sleep(5);
  return process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap').length;
}

test('oob() prefixes the four 0xFF bytes', () => {
  assert.deepEqual(oob('challenge rcon\n'), Buffer.from('\xff\xff\xff\xffchallenge rcon\n', 'latin1'));
  assert.deepEqual(oob(Buffer.of(1, 2)), Buffer.of(0xff, 0xff, 0xff, 0xff, 1, 2));
});

test('localhost resolving to ::1 first still reaches a server on 127.0.0.1', async (t) => {
  const server = await pongServer(t);
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '::1', family: 6 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const { probe, attempts } = pingProbe();
  const link = await openUdp('localhost', server.port, probe, AbortSignal.timeout(10_000));
  t.after(() => link.close());

  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(lookup.mock.calls[0]!.arguments, ['localhost', { all: true }]);
  // ::1 was tried first and failed: nothing listens there.
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0]!.reason instanceof RconError, inspect(attempts[0]!.reason));
  assert.equal(attempts[1]!.reason, undefined);
  assert.ok(server.senders.every((sender) => sender.address === '127.0.0.1'));

  // The link stays connected to the address that answered.
  assert.equal(link.remote, `127.0.0.1:${server.port}`);
  const packets: string[] = [];
  link.on('packet', (data) => packets.push(data.toString()));
  link.send(Buffer.from('hello'));
  for (let i = 0; i < 200 && packets.length === 0; i++) await sleep(5);
  assert.deepEqual(packets, ['pong hello']);
});

test("ICMP port unreachable surfaces as 'unreachable'", async (t) => {
  const server = await pongServer(t);
  const link = await openUdp('127.0.0.1', server.port, pingProbe().probe, AbortSignal.timeout(10_000));
  t.after(() => link.close());
  await server.close();

  let unreachable = 0;
  link.on('unreachable', () => unreachable++);
  link.send(Buffer.from('anyone there?'));
  for (let i = 0; i < 400 && unreachable === 0; i++) await sleep(5);
  if (unreachable === 0 && process.platform === 'win32') {
    // libuv ignores WSAECONNRESET on UDP sockets, so Windows may never tell the socket about the ICMP answer.
    t.skip('Windows did not report the ICMP port unreachable to this UDP socket');
    return;
  }
  assert.ok(unreachable > 0, "no 'unreachable' within 2 s");
});

test('a port nobody listens on rejects code refused, and the socket is closed', async (t) => {
  const server = await pongServer(t);
  const { port } = server;
  await server.close();
  const before = await udpHandles();
  const { probe } = pingProbe(5_000);
  const started = performance.now();
  await assert.rejects(openUdp('127.0.0.1', port, probe, AbortSignal.timeout(10_000)), (error) => {
    if (process.platform === 'win32' && error instanceof RconError && error.code === 'timeout') return true;
    return isRconError('refused')(error);
  });
  if (process.platform !== 'win32') assert.ok(performance.now() - started < 1_000, 'it waited for the probe to time out');
  assert.equal(await udpHandles(), before);
});

test('a probe rejected with auth ends the search: no other address gets the password', async (t) => {
  const server = await pongServer(t);
  t.mock.method(dns, 'lookup', async () => [
    { address: '127.0.0.1', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const before = await udpHandles();
  let attempts = 0;
  const probe = async (link: UdpLink) => {
    attempts++;
    link.send(Buffer.from('password'));
    throw new RconError('auth', 'The server rejected the password');
  };
  await assert.rejects(openUdp('localhost', server.port, probe, AbortSignal.timeout(10_000)), isRconError('auth'));
  assert.equal(attempts, 1);
  assert.equal(await udpHandles(), before);
});

test('a send failure other than unreachable goes to the send\'s callback, and the link stays usable', async (t) => {
  const server = await pongServer(t);
  const link = await openUdp('127.0.0.1', server.port, pingProbe().probe, AbortSignal.timeout(10_000));
  t.after(() => link.close());
  let unreachable = 0;
  link.on('unreachable', () => unreachable++);
  // More than one IPv4 datagram carries: every system refuses to send it, macOS already past 9,216 bytes.
  const failure = await new Promise<Error>((resolve) => link.send(Buffer.alloc(65_508), resolve));
  assert.equal((failure as NodeJS.ErrnoException).code, 'EMSGSIZE');
  // Without a callback the failure is ignored, as GoldSrc and Quake 3 expect: the datagram is lost.
  link.send(Buffer.alloc(65_508));

  const packets: string[] = [];
  link.on('packet', (data) => packets.push(data.toString()));
  link.send(Buffer.from('still here'));
  for (let i = 0; i < 200 && packets.length === 0; i++) await sleep(5);
  assert.deepEqual(packets, ['pong still here']);
  assert.equal(unreachable, 0);
});

test('a host name that does not resolve rejects code refused', async () => {
  await assert.rejects(openUdp('name.invalid', 27015, pingProbe().probe, AbortSignal.timeout(10_000)), (error) => {
    isRconError('refused')(error);
    assert.match((error as Error).message, /name\.invalid/);
    return true;
  });
});

test('every address failing rejects with the most telling error: a silent one beats a refused one', async (t) => {
  // ::1 refuses (nothing listens), 127.0.0.1 is a server that never answers.
  const silent = createSocket('udp4');
  silent.on('message', () => {});
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => silent.close(resolve)));
  t.mock.method(dns, 'lookup', async () => [
    { address: '::1', family: 6 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const { probe, attempts } = pingProbe(200);
  const opening = openUdp('localhost', silent.address().port, probe, AbortSignal.timeout(10_000));
  await assert.rejects(opening, isRconError('timeout'));
  assert.equal(attempts.length, 2);
});

test('an aborted signal rejects with its reason at once, during the lookup or the probe, and closes the socket', async (t) => {
  const reason = new Error('stop');
  const aborted = openUdp('127.0.0.1', 27015, pingProbe().probe, AbortSignal.abort(reason));
  await assert.rejects(aborted, (error) => error === reason);

  // A lookup that never finishes.
  const lookup = t.mock.method(dns, 'lookup', () => new Promise(() => {}));
  const controller = new AbortController();
  const resolving = openUdp('example.com', 27015, pingProbe().probe, controller.signal);
  await sleep(20);
  controller.abort(reason);
  await assert.rejects(resolving, (error) => error === reason);
  lookup.mock.restore();

  // A server that never answers the probe.
  const silent = createSocket('udp4');
  let received = 0;
  silent.on('message', () => received++);
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => silent.close(resolve)));
  const before = await udpHandles();
  const probing = new AbortController();
  const opening = openUdp('127.0.0.1', silent.address().port, pingProbe(60_000).probe, probing.signal);
  for (let i = 0; i < 200 && received === 0; i++) await sleep(5);
  assert.equal(received, 1);
  const started = performance.now();
  probing.abort(reason);
  await assert.rejects(opening, (error) => error === reason);
  assert.ok(performance.now() - started < 1_000, 'it waited for the probe, which has 60 s');
  assert.equal(await udpHandles(), before);
});

test('close() resolves once the socket is closed, and again at once; send() after close() is ignored', async (t) => {
  const server = await pongServer(t);
  const before = await udpHandles();
  const link = await openUdp('127.0.0.1', server.port, pingProbe().probe, AbortSignal.timeout(10_000));
  t.after(() => link.close());
  assert.equal(await udpHandles(), before + 1);
  await link.close();
  assert.equal(await udpHandles(), before);
  await link.close();
  link.send(Buffer.from('too late')); // no throw
});
