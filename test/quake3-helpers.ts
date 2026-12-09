import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { inspect } from 'node:util';
import { connect, quake3, RconError } from '../src/index';
import type { Quake3Options, Rcon, RconErrorCode } from '../src/index';
import type { ConnectOverrides } from './helpers';
import { MAX_LINE, Quake3Server } from './servers/quake3';
import type { Outgoing, Quake3ServerOptions, RateLimit } from './servers/quake3';

// What the Quake 3 test files share. Not a test file itself.

export const password = 'correct-horse-battery-staple';

/** `rcon <password> <command>` within the line: the most bytes of password and command together. */
export const MAX_PAYLOAD = MAX_LINE - 'rcon '.length - ' '.length;

/** The pacing most tests use, on the client and the server: ioquake3's burst, refilling a hundred times as fast. */
export const FAST: RateLimit = { burst: 10, period: 10 };

export function isRconError(code: RconErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RconError, `expected an RconError, got ${inspect(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  };
}

/** Resolves with what `promise` rejects with; fails if it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const sentinel = Symbol('resolved');
  const error = await promise.then(
    () => sentinel,
    (reason: unknown) => reason,
  );
  assert.notEqual(error, sentinel, 'expected a rejection');
  return error;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The client's echo after each command, and its login check: `echo` with a token. */
export const isEcho = (command: string | undefined) => /^echo rcon-end-[0-9a-f]{8}-\d+$/.test(command ?? '');

/** The commands the server ran, without the client's echoes and login checks. */
export function ran(server: Quake3Server): string[] {
  return server.executed.filter((command) => !isEcho(command));
}

/** What the server's datagrams answered, in order: a command, `echo` for a token's echo, or `info` for getinfo. */
export function answered(server: Quake3Server): (string | undefined)[] {
  return server.sent.map((packet: Outgoing) => (packet.kind === 'info' ? 'info' : isEcho(packet.command) ? 'echo' : packet.command));
}

/** The rcon packets the server read with `command` in them. */
export function sentWith(server: Quake3Server, command: string): number {
  return server.rconPackets.filter((packet) => packet.text.endsWith(` ${command}`)).length;
}

export async function freePort(): Promise<number> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
}

/** How many UDP sockets are open. A closed socket's handle goes on the event loop's next turn, so it waits for that. */
export async function udpHandles(): Promise<number> {
  await sleep(5);
  return process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap').length;
}

/** `\xFF\xFF\xFF\xFF` and `text`, as NET_OutOfBandPrint sends it. */
export function oobPacket(text: string): Buffer {
  return Buffer.concat([Buffer.of(0xff, 0xff, 0xff, 0xff), Buffer.from(text, 'latin1')]);
}

export type FixtureConnectOptions = ConnectOverrides & Quake3Options;

/**
 * Starts servers and connections that are closed when the test ends, connections first. Each server drops packets over
 * its limit, as ioquake3 does, and the test fails if it dropped any, unless the test expects it to.
 */
export function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    // Everything closes, even after a failed check, so that no socket keeps the test process alive.
    const failures: unknown[] = [];
    for (const close of closers.reverse()) await close().catch((error: unknown) => failures.push(error));
    if (failures.length > 0) throw failures[0];
  });
  return {
    async server(options: Partial<Quake3ServerOptions> = {}, { dropsExpected = false } = {}): Promise<Quake3Server> {
      const server = await Quake3Server.start({ password, rateLimit: FAST, ...options });
      closers.push(async () => {
        await server.close();
        if (!dropsExpected) assert.deepEqual(server.rateLimited, [], 'the server dropped packets over its limit');
        assert.deepEqual(server.violations, []);
      });
      return server;
    },
    /** Connects with fast pacing and probes; with `replyEnd: 'quiet'`, a quiet period of 20 ms unless given. */
    async connect(server: { port: number }, options: FixtureConnectOptions = {}): Promise<Rcon> {
      const {
        probeTimeout = 1_000,
        replyEnd,
        quietPeriod,
        burst = FAST.burst,
        refillInterval = FAST.period,
        gap,
        rejections,
        ...rest
      } = options;
      const ending = replyEnd === 'quiet' ? { replyEnd, quietPeriod: quietPeriod ?? 20 } : { replyEnd, quietPeriod };
      const rcon = await connect({
        host: '127.0.0.1',
        port: server.port,
        password,
        protocol: quake3({ probeTimeout, burst, refillInterval, gap, rejections, ...ending }),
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
