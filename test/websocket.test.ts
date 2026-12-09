import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { getDefaultHighWaterMark } from 'node:stream';
import type { Duplex } from 'node:stream';
import { inspect } from 'node:util';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { RconError } from '../src/index';
import type { RconErrorCode } from '../src/index';
import { MAX_REPLY_BYTES, PACKET_COST } from '../src/protocols/shared';
import { CLOSE_TIMEOUT, openWebSocket } from '../src/protocols/websocket';
import type { WebSocketLink } from '../src/protocols/websocket';
import { assertNoSecret, until } from './helpers';

/** A password as WebRCON puts it in the path: the errors must never show it, encoded or not. */
const password = 'hunter2 ünïcode/?#%';
const path = `/${encodeURIComponent(password)}`;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The 101 answer to an upgrade request whose text is `request`, as RFC 6455 section 4.2.2 has it. */
function accept(request: string, extraHeaders = ''): string {
  const key = /^sec-websocket-key:\s*(\S+)\s*$/im.exec(request)?.[1] ?? '';
  const answer = createHash('sha1').update(key + GUID).digest('base64');
  return (
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${answer}\r\n${extraHeaders}\r\n`
  );
}

interface FrameOptions {
  readonly fin?: boolean;
  /** RSV1–3 as the high bits of the first byte, such as 0x40 for RSV1. */
  readonly rsv?: number;
  /** Masks the payload, as only a client may. */
  readonly mask?: boolean;
  /** A length field that disagrees with the payload: `127` with this many bytes, and no payload sent. */
  readonly declare?: bigint;
}

/** A frame as a server sends it (unmasked unless asked), in the shortest length encoding. */
function frame(opcode: number, payload: Buffer | string = Buffer.alloc(0), options: FrameOptions = {}): Buffer {
  const { fin = true, rsv = 0, mask = false, declare } = options;
  const data = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const first = Buffer.of((fin ? 0x80 : 0) | rsv | opcode);
  let length: Buffer;
  if (declare !== undefined) {
    length = Buffer.alloc(9);
    length[0] = 127;
    length.writeBigUInt64BE(declare, 1);
  } else if (data.length < 126) {
    length = Buffer.of(data.length);
  } else if (data.length < 65_536) {
    length = Buffer.alloc(3);
    length[0] = 126;
    length.writeUInt16BE(data.length, 1);
  } else {
    length = Buffer.alloc(9);
    length[0] = 127;
    length.writeBigUInt64BE(BigInt(data.length), 1);
  }
  if (!mask) return Buffer.concat([first, length, declare === undefined ? data : Buffer.alloc(0)]);
  length[0] = length[0]! | 0x80;
  const key = Buffer.of(1, 2, 3, 4);
  return Buffer.concat([first, length, key, Buffer.from(data.map((byte, i) => byte ^ key[i % 4]!))]);
}

/** A close frame's payload: the code, then the reason. */
const closePayload = (code: number, reason: Buffer | string = '') =>
  Buffer.concat([Buffer.of(code >> 8, code & 0xff), Buffer.from(reason)]);

interface ClientFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly masked: boolean;
  readonly key: Buffer;
  /** The payload as sent on the wire, still masked. */
  readonly wire: Buffer;
  /** The payload unmasked. */
  readonly payload: Buffer;
}

/** Reads the frames in what a client wrote, after its handshake request. */
function clientFrames(bytes: Buffer): ClientFrame[] {
  return splitClientFrames(bytes).frames;
}

/** Reads the whole frames at the start of `bytes`; `rest` is what is left of a frame cut short. */
function splitClientFrames(bytes: Buffer): { readonly frames: ClientFrame[]; readonly rest: Buffer } {
  const frames: ClientFrame[] = [];
  let at = 0;
  while (at + 2 <= bytes.length) {
    const start = at;
    const fin = (bytes[at]! & 0x80) !== 0;
    const opcode = bytes[at]! & 0x0f;
    const masked = (bytes[at + 1]! & 0x80) !== 0;
    let length = bytes[at + 1]! & 0x7f;
    const header = 2 + (length === 126 ? 2 : length === 127 ? 8 : 0) + (masked ? 4 : 0);
    if (at + header > bytes.length) break;
    at += 2;
    if (length === 126) {
      length = bytes.readUInt16BE(at);
      at += 2;
    } else if (length === 127) {
      length = Number(bytes.readBigUInt64BE(at));
      at += 8;
    }
    const key = masked ? bytes.subarray(at, at + 4) : Buffer.alloc(4);
    if (masked) at += 4;
    if (at + length > bytes.length) {
      at = start;
      break;
    }
    const wire = bytes.subarray(at, at + length);
    at += length;
    frames.push({ fin, opcode, masked, key, wire, payload: Buffer.from(wire.map((byte, i) => byte ^ key[i % 4]!)) });
  }
  return { frames, rest: bytes.subarray(at) };
}

/** Starts servers and links that are closed when the test ends, links first. */
function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
  });
  return {
    /** A `ws` server; `onConnection` gets each client and the raw socket under it. */
    async ws(onConnection: (client: WebSocket, socket: Duplex, request: IncomingMessage) => void = () => {}) {
      const http = createHttpServer();
      const wss = new WebSocketServer({ server: http, perMessageDeflate: false, maxPayload: 2 * MAX_REPLY_BYTES });
      const clients = new Set<WebSocket>();
      wss.on('connection', (client, request) => {
        clients.add(client);
        client.on('error', () => {});
        client.once('close', () => clients.delete(client));
        onConnection(client, request.socket, request);
      });
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      closers.push(async () => {
        for (const client of clients) client.terminate();
        wss.close();
        await new Promise((resolve) => http.close(resolve));
      });
      return { port: (http.address() as AddressInfo).port };
    },
    /**
     * A plain TCP server. `onRequest` gets each connection once its whole HTTP request has arrived, with the request's
     * text; what the client sends after it goes to `received`.
     */
    async raw(onRequest: (socket: Socket, request: string) => void) {
      const sockets = new Set<Socket>();
      let received = Buffer.alloc(0);
      let accepted = 0;
      const server = createServer((socket) => {
        accepted++;
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        let head = Buffer.alloc(0);
        let request: string | undefined;
        socket.on('data', (chunk: Buffer) => {
          if (request !== undefined) {
            received = Buffer.concat([received, chunk]);
            return;
          }
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf('\r\n\r\n');
          if (end === -1) return;
          request = head.subarray(0, end + 4).toString('latin1');
          received = Buffer.concat([received, head.subarray(end + 4)]);
          onRequest(socket, request);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      closers.push(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      });
      return {
        port: (server.address() as AddressInfo).port,
        /** What clients sent after their handshake request. */
        get received() {
          return received;
        },
        get accepted() {
          return accepted;
        },
        /** How many connections are still open on the server's side. */
        get open() {
          return sockets.size;
        },
        /** Ends every connection from the server's side, without a close frame. */
        end() {
          for (const socket of sockets) socket.end();
        },
      };
    },
    /** Opens a link to `port` on 127.0.0.1, with `path`, closed when the test ends. */
    async open(port: number, signal = new AbortController().signal): Promise<WebSocketLink> {
      const link = await openWebSocket({ host: '127.0.0.1', port, path, signal });
      closers.push(() => link.close());
      return link;
    },
  };
}

/** Collects a link's text messages, and its close event once it comes. */
function record(link: WebSocketLink) {
  const texts: string[] = [];
  let closed: { readonly code: number; readonly error: RconError | undefined } | undefined;
  link.on('text', (text) => texts.push(text));
  link.on('close', (code, error) => {
    assert.equal(closed, undefined, 'close was emitted twice');
    closed = { code, error };
  });
  return {
    texts,
    get closed() {
      return closed;
    },
  };
}

test('handshake and echo of text', async (t) => {
  const f = fixture(t);
  let seen: IncomingMessage | undefined;
  const server = await f.ws((client, _socket, request) => {
    seen = request;
    client.on('message', (data, binary) => client.send(data, { binary }));
  });
  const link = await f.open(server.port);
  const events = record(link);
  for (const text of ['hello', '', 'grüße 🦀 \u0000 end']) link.send(text);
  await until(() => events.texts.length === 3);
  assert.deepEqual(events.texts, ['hello', '', 'grüße 🦀 \u0000 end']);
  assert.equal(seen?.url, path);
  assert.equal(seen?.headers['sec-websocket-version'], '13');
  assert.equal(seen?.headers['sec-websocket-extensions'], undefined, 'the client offered an extension');
  assert.equal(seen?.headers['sec-websocket-protocol'], undefined, 'the client offered a subprotocol');
  assert.equal(events.closed, undefined);
});

test('messages of 125, 126, 65535, 65536 and 1 MiB bytes round-trip', async (t) => {
  const f = fixture(t);
  const lengths: number[] = [];
  const server = await f.ws((client) =>
    client.on('message', (data: Buffer) => {
      lengths.push(data.length);
      client.send(data, { binary: false });
    }),
  );
  const link = await f.open(server.port);
  const events = record(link);
  const sizes = [0, 1, 125, 126, 127, 65_535, 65_536, 1 << 20];
  // Each size once as ASCII, once ending in a 3-byte character, so the byte count is what is framed.
  const texts = sizes.flatMap((size) => [
    'a'.repeat(size),
    ...(size >= 3 ? ['b'.repeat(size - 3) + '€'] : []),
  ]);
  for (const text of texts) link.send(text);
  await until(() => events.texts.length === texts.length, 10_000);
  assert.deepEqual(
    lengths,
    texts.map((text) => Buffer.byteLength(text)),
  );
  for (const [i, text] of texts.entries()) assert.ok(events.texts[i] === text, `message ${i} came back changed`);
});

test('fragmented message is reassembled', async (t) => {
  const f = fixture(t);
  const pongs: string[] = [];
  const euro = Buffer.from('€'); // three bytes, split between two fragments below
  const server = await f.ws((client) => {
    client.on('pong', (data) => pongs.push(data.toString()));
    client.send(Buffer.concat([Buffer.from('one '), euro.subarray(0, 1)]), { binary: false, fin: false });
    client.send(Buffer.alloc(0), { fin: false }); // an empty fragment
    client.ping('between fragments'); // control frames may come between a message's fragments
    client.send(Buffer.concat([euro.subarray(1), Buffer.from(' two')]), { fin: false });
    client.send(Buffer.from(' three'), { fin: true });
    client.send('next');
  });
  const link = await f.open(server.port);
  const events = record(link);
  await until(() => events.texts.length === 2 && pongs.length === 1);
  assert.deepEqual(events.texts, ['one € two three', 'next']);
  assert.deepEqual(pongs, ['between fragments']);
});

test('ping is answered with pong', async (t) => {
  const f = fixture(t);
  const pongs: Buffer[] = [];
  let client: WebSocket | undefined;
  const server = await f.ws((connected) => {
    client = connected;
    connected.on('pong', (data) => pongs.push(data));
  });
  await f.open(server.port);
  await until(() => client !== undefined);
  client!.ping(Buffer.from('are you there'));
  client!.ping(); // an empty ping
  client!.ping(Buffer.alloc(125, 7)); // the longest a control frame carries
  await until(() => pongs.length === 3);
  assert.deepEqual(pongs, [Buffer.from('are you there'), Buffer.alloc(0), Buffer.alloc(125, 7)]);
});

test('a server that floods pings and never reads cannot make the client buffer a pong for each', async (t) => {
  const f = fixture(t);
  // 16 MiB of pings with 125-byte payloads, each answered by a 131-byte pong: several times what the system's socket
  // buffers between the two ends take, so answering every ping as it comes would pile the rest up in the client.
  const ping = frame(0x9, Buffer.alloc(125, 0x70));
  const flood = Buffer.concat(new Array<Buffer>(Math.ceil((16 << 20) / ping.length)).fill(ping));
  let server: Socket | undefined;
  let unread = Buffer.alloc(0);
  const pongs: string[] = [];
  const texts: string[] = [];
  const listener = createServer((socket) => {
    server = socket;
    socket.on('error', () => {});
    let request = Buffer.alloc(0);
    const onRequest = (chunk: Buffer) => {
      request = Buffer.concat([request, chunk]);
      const end = request.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onRequest);
      socket.pause(); // reads nothing more until the test says so
      socket.on('data', (data: Buffer) => {
        const { frames, rest } = splitClientFrames(Buffer.concat([unread, data]));
        unread = Buffer.from(rest);
        for (const { opcode, payload } of frames) {
          if (opcode === 0xa) pongs.push(payload.length === 125 ? 'flood' : payload.toString());
          if (opcode === 0x1) texts.push(payload.toString());
        }
      });
      socket.write(accept(request.subarray(0, end + 4).toString('latin1')));
      socket.write(flood);
      socket.write(frame(0x9, 'the last ping'));
      socket.write(frame(0x1, 'that was all'));
    };
    socket.on('data', onRequest);
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server?.destroy();
    return new Promise((resolve) => listener.close(resolve));
  });

  const link = await f.open((listener.address() as AddressInfo).port);
  const events = record(link);
  // The client read every ping once the text after them arrived. It holds at most one pong past its socket's high-water
  // mark: a pong is 6 bytes more than its ping's payload, which is at most 125 bytes.
  await until(() => events.texts.includes('that was all'), 20_000);
  const bound = getDefaultHighWaterMark(false) + 6 + 125;
  assert.ok(link.bufferedAmount <= bound, `the client holds ${link.bufferedAmount} bytes it could not send`);
  assert.equal(events.closed, undefined);

  // Once the server reads, what was sent meanwhile arrives, the latest ping gets its pong and the link works as before.
  link.send('sent while the server did not read');
  server!.resume();
  await until(() => pongs.at(-1) === 'the last ping' && texts.length === 1, 20_000);
  assert.deepEqual(texts, ['sent while the server did not read']);
  link.send('still here');
  await until(() => texts.includes('still here'));
  assert.ok(pongs.length < flood.length / ping.length, 'every ping got a pong of its own');
  server!.end();
  await until(() => events.closed !== undefined);
});

test('server close frame → close event with its code', async (t) => {
  const f = fixture(t);
  const codes: number[] = [];
  let client: WebSocket | undefined;
  const server = await f.ws((connected) => {
    client = connected;
    connected.on('close', (code) => codes.push(code));
  });

  const link = await f.open(server.port);
  const events = record(link);
  await until(() => client !== undefined);
  client!.close(4000, 'the server is restarting');
  await until(() => events.closed !== undefined);
  assert.equal(events.closed?.code, 4000);
  isRconError('closed')(events.closed?.error);
  assert.match(events.closed!.error!.message, /closed the connection \(code 4000\)/);
  await until(() => codes.length === 1);
  assert.deepEqual(codes, [4000], 'the client answers with the code it got');
  const started = performance.now();
  await link.close(); // the socket is closing already: this resolves once it is closed
  assert.ok(performance.now() - started < CLOSE_TIMEOUT, 'close() waited for its timeout');
  link.send('after close'); // ignored, without an error

  // A close frame without a code: 1005, and the answer is a close frame without one too.
  client = undefined;
  const second = await f.open(server.port);
  const secondEvents = record(second);
  await until(() => client !== undefined);
  client!.close();
  await until(() => secondEvents.closed !== undefined && codes.length === 2);
  assert.equal(secondEvents.closed?.code, 1005);
  assert.deepEqual(codes, [4000, 1005]);
});

test('close() sends a close frame with code 1000 and resolves once the server closed the connection', async (t) => {
  const f = fixture(t);
  const codes: number[] = [];
  const server = await f.ws((client) => client.on('close', (code) => codes.push(code)));
  const link = await f.open(server.port);
  const events = record(link);
  const started = performance.now();
  await link.close();
  assert.ok(performance.now() - started < CLOSE_TIMEOUT, 'close() waited for its timeout');
  assert.deepEqual(events.closed, { code: 1000, error: undefined });
  await until(() => codes.length === 1);
  assert.deepEqual(codes, [1000]);
  await link.close(); // again: resolves
});

test('401 → auth, 500 → protocol, closed port → refused', async (t) => {
  const f = fixture(t);
  const answer = (status: string, headers = '') => (socket: Socket) =>
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n${headers}\r\n`);
  const open = (port: number) => openWebSocket({ host: '127.0.0.1', port, path, signal: new AbortController().signal });

  for (const status of ['401 Unauthorized', '403 Forbidden']) {
    const error = await rejection(open((await f.raw(answer(status))).port));
    isRconError('auth')(error);
    assert.match((error as Error).message, new RegExp(`HTTP ${status.slice(0, 3)}`));
  }
  for (const status of ['500 Internal Server Error', '404 Not Found', '200 OK', '426 Upgrade Required']) {
    const error = await rejection(open((await f.raw(answer(status))).port));
    isRconError('protocol')(error);
    assert.match((error as Error).message, new RegExp(`HTTP ${status.slice(0, 3)}`));
  }
  // A redirect is not followed: it could send the password elsewhere.
  const redirect = await f.raw(answer('302 Found', `Location: http://elsewhere.invalid${path}\r\n`));
  isRconError('protocol')(await rejection(open(redirect.port)));

  const refused = await rejection(open(await freePort()));
  isRconError('refused')(refused);
  assert.equal(((refused as Error).cause as NodeJS.ErrnoException).code, 'ECONNREFUSED');
  const unresolvable = openWebSocket({ host: 'name.invalid', port: 28016, path, signal: new AbortController().signal });
  isRconError('refused')(await rejection(unresolvable));
});

test('the password in the path appears nowhere in those errors', async (t) => {
  const f = fixture(t);
  const errors: unknown[] = [];
  const open = (port: number) => openWebSocket({ host: '127.0.0.1', port, path, signal: new AbortController().signal });
  const echo = (status: string) => (socket: Socket, request: string) => {
    const line = request.split('\r\n')[0];
    socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nX-Request: ${line}\r\n\r\n${request}`);
  };

  errors.push(await rejection(open((await f.raw(echo('401 Unauthorized'))).port)));
  errors.push(await rejection(open((await f.raw(echo('500 Internal Server Error'))).port)));
  errors.push(await rejection(open((await f.raw(echo(`302 Found\r\nLocation: ${path}`))).port)));
  // An answer that isn't HTTP, holding the request it got, path and all.
  const notHttp = await f.raw((socket, request) => socket.end(`RAW-PACKET-BYTES ${request}`));
  errors.push(await rejection(open(notHttp.port)));
  // Rust's answer to a wrong password, then the request echoed after it.
  const rust = (socket: Socket, request: string) =>
    socket.end(Buffer.concat([Buffer.of(0x88, 2, 3, 0xe8), Buffer.from(request)]));
  errors.push(await rejection(open((await f.raw(rust)).port)));
  // A 101 with a wrong Sec-WebSocket-Accept.
  const wrongAccept = (socket: Socket, request: string) =>
    socket.write(accept(request).replace(/Accept: \S+/, `Accept: ${encodeURIComponent(password)}`));
  errors.push(await rejection(open((await f.raw(wrongAccept)).port)));
  // The connection closes, or is reset, before any answer.
  errors.push(await rejection(open((await f.raw((socket) => socket.end())).port)));
  errors.push(await rejection(open((await f.raw((socket) => socket.resetAndDestroy())).port)));
  // Refused, and DNS.
  errors.push(await rejection(open(await freePort())));
  const signal = new AbortController().signal;
  errors.push(await rejection(openWebSocket({ host: 'name.invalid', port: 1, path, signal })));
  // Failing the connection after the handshake, with the password in the frames.
  const link = await f.open((await f.raw((socket, request) => {
    socket.write(accept(request));
    socket.write(frame(0x1, Buffer.concat([Buffer.from(password), Buffer.of(0xff)]))); // not UTF-8
  })).port);
  const events = record(link);
  await until(() => events.closed !== undefined);
  errors.push(events.closed?.error);

  const codes = new Set(errors.map((error) => (error as RconError).code));
  assert.deepEqual([...codes].sort(), ['auth', 'protocol', 'refused']);
  for (const error of errors) {
    assertNoSecret(error, password);
    assertNoSecret(error, encodeURIComponent(password));
    assertNoSecret(error, 'RAW-PACKET-BYTES');
    assertNoSecret(error, 'GET /');
  }
});

test('client frames are masked', async (t) => {
  const f = fixture(t);
  let raw = Buffer.alloc(0);
  let client: WebSocket | undefined;
  const server = await f.ws((connected, socket) => {
    client = connected;
    // Before ws's own listener, which unmasks each chunk in place.
    socket.prependListener('data', (chunk: Buffer) => (raw = Buffer.concat([raw, chunk])));
  });
  const link = await f.open(server.port);
  await until(() => client !== undefined);
  const text = 'mask me '.repeat(40);
  link.send(text);
  link.send(text);
  client!.ping('ping');
  await once(client!, 'pong');
  await link.close();

  const frames = clientFrames(raw);
  assert.deepEqual(
    frames.map(({ opcode }) => opcode),
    [0x1, 0x1, 0xa, 0x8],
  );
  for (const sent of frames) {
    assert.ok(sent.masked, `opcode ${sent.opcode} went unmasked`);
    assert.ok(sent.fin);
  }
  const [first, second] = frames;
  assert.equal(first!.payload.toString(), text);
  assert.equal(second!.payload.toString(), text);
  assert.notDeepEqual(first!.wire, first!.payload, 'the masked bytes are the text itself');
  assert.notDeepEqual(first!.key, second!.key, 'two frames got the same masking key');
  assert.equal(frames[3]!.payload.readUInt16BE(0), 1000);
});

test('a close frame where the HTTP answer belongs is auth: how Rust turns down a wrong password', async (t) => {
  const f = fixture(t);
  // gorcon/websocket (websocket.go, Dial) maps exactly this answer from a real Rust server to its ErrAuthFailed.
  const server = await f.raw((socket) => socket.end(Buffer.of(0x88, 0x02, 0x03, 0xe8)));
  const signal = new AbortController().signal;
  const error = await rejection(openWebSocket({ host: '127.0.0.1', port: server.port, path, signal }));
  isRconError('auth')(error);
  assert.equal((error as Error).cause, undefined);
});

test('a handshake answer the RFC forbids is protocol', async (t) => {
  const f = fixture(t);
  // Each case changes the right answer to the request.
  const withHeader = (answer: string, header: string) => `${answer.slice(0, -2)}${header}\r\n\r\n`;
  const cases: [string, (answer: string) => string][] = [
    ['a wrong Sec-WebSocket-Accept', (answer) => answer.replace(/Accept: \S+/, 'Accept: AAAA')],
    ['no Sec-WebSocket-Accept', (answer) => answer.replace(/Sec-WebSocket-Accept: \S+\r\n/, '')],
    ['no Upgrade header', (answer) => answer.replace('Upgrade: websocket\r\n', '')],
    ['Upgrade to something else', (answer) => answer.replace('Upgrade: websocket', 'Upgrade: h2c')],
    ['an extension not asked for', (answer) => withHeader(answer, 'Sec-WebSocket-Extensions: permessage-deflate')],
    ['a subprotocol not asked for', (answer) => withHeader(answer, 'Sec-WebSocket-Protocol: chat')],
    ['an answer that isn\'t HTTP', () => 'SSH-2.0-OpenSSH_9.6\r\n'],
  ];
  for (const [name, change] of cases) {
    const server = await f.raw((socket, request) => socket.write(change(accept(request))));
    const signal = new AbortController().signal;
    const error = await rejection(openWebSocket({ host: '127.0.0.1', port: server.port, path, signal }));
    assert.ok(error instanceof RconError && error.code === 'protocol', `${name}: ${inspect(error)}`);
    await until(() => server.open === 0); // the client closed its socket
  }
});

test('frames the RFC forbids fail the connection with protocol, and the client says why in its close frame', async (t) => {
  const f = fixture(t);
  const PROTOCOL_ERROR = 1002;
  // The first two of €'s three bytes, in two fragments.
  const cutShort = Buffer.concat([frame(0x1, Buffer.of(0xe2), { fin: false }), frame(0x0, Buffer.of(0x82))]);
  const cases: [string, Buffer, number][] = [
    ['a binary message', frame(0x2, 'bytes'), 1003],
    ['a binary frame inside a text message', Buffer.concat([frame(0x1, 'a', { fin: false }), frame(0x2, 'b')]), 1003],
    ['a masked frame', frame(0x1, 'masked', { mask: true }), PROTOCOL_ERROR],
    ['RSV1 set', frame(0x1, 'x', { rsv: 0x40 }), PROTOCOL_ERROR],
    ['RSV3 set', frame(0x9, '', { rsv: 0x10 }), PROTOCOL_ERROR],
    ['reserved data opcode 3', frame(0x3, 'x'), PROTOCOL_ERROR],
    ['reserved control opcode 0xB', frame(0xb, 'x'), PROTOCOL_ERROR],
    ['a fragmented ping', frame(0x9, 'x', { fin: false }), PROTOCOL_ERROR],
    ['a ping over 125 bytes', frame(0x9, Buffer.alloc(126)), PROTOCOL_ERROR],
    ['a continuation without a message', frame(0x0, 'x'), PROTOCOL_ERROR],
    ['a new message before the last ended', Buffer.concat([frame(0x1, 'a', { fin: false }), frame(0x1, 'b')]), 1002],
    ['a 64-bit length with its top bit set', frame(0x1, '', { declare: 1n << 63n }), PROTOCOL_ERROR],
    ['text that isn\'t UTF-8', frame(0x1, Buffer.of(0x61, 0xff)), 1007],
    ['a character cut short', cutShort, 1007],
    ['a surrogate encoded in UTF-8', frame(0x1, Buffer.of(0xed, 0xa0, 0x80)), 1007],
    ['a close frame of 1 byte', frame(0x8, Buffer.of(3)), PROTOCOL_ERROR],
    ['close code 1005, which is never sent', frame(0x8, closePayload(1005)), PROTOCOL_ERROR],
    ['close code 999', frame(0x8, closePayload(999)), PROTOCOL_ERROR],
    ['close code 2000', frame(0x8, closePayload(2000)), PROTOCOL_ERROR],
    ['a close reason that isn\'t UTF-8', frame(0x8, closePayload(1000, Buffer.of(0xff))), 1007],
  ];
  for (const [name, bytes, expected] of cases) {
    const server = await f.raw((socket, request) => socket.write(Buffer.concat([Buffer.from(accept(request)), bytes])));
    const link = await f.open(server.port);
    const events = record(link);
    await until(() => events.closed !== undefined);
    assert.equal(events.closed?.code, expected, name);
    const { error } = events.closed!;
    assert.ok(error instanceof RconError && error.code === 'protocol', `${name}: ${inspect(events.closed)}`);
    assert.deepEqual(events.texts, [], name);
    await until(() => server.open === 0, CLOSE_TIMEOUT + 1_000);
    const sent = clientFrames(server.received);
    assert.equal(sent.length, 1, `${name}: the client sent ${sent.length} frames`);
    assert.equal(sent[0]!.opcode, 0x8, name);
    assert.equal(sent[0]!.payload.readUInt16BE(0), expected, name);
  }
});

test('a frame longer than 16 MiB fails as soon as its length arrives, before its payload', async (t) => {
  const f = fixture(t);
  const limit = MAX_REPLY_BYTES - PACKET_COST; // the most one frame carries: 16 MiB less the per-frame cost
  const server = await f.raw((socket, request) => {
    socket.write(accept(request));
    socket.write(frame(0x1, '', { declare: BigInt(limit + 1) })); // the header alone; the payload never comes
  });
  const link = await f.open(server.port);
  const events = record(link);
  await until(() => events.closed !== undefined);
  assert.equal(events.closed?.code, 1009);
  isRconError('protocol')(events.closed?.error);
  assert.match(events.closed!.error!.message, /over 16777216 bytes/);
});

test('a message of 16 MiB, counting 14 bytes per frame, comes back; one byte more, or in more fragments, fails', async (t) => {
  const f = fixture(t);
  const limit = MAX_REPLY_BYTES - PACKET_COST;
  let client: WebSocket | undefined;
  const server = await f.ws((connected) => (client = connected));

  const whole = await f.open(server.port);
  const wholeEvents = record(whole);
  await until(() => client !== undefined);
  client!.send('x'.repeat(limit - 3) + '€');
  await until(() => wholeEvents.texts.length === 1, 10_000);
  assert.equal(Buffer.byteLength(wholeEvents.texts[0]!), limit);
  assert.equal(wholeEvents.closed, undefined);

  // The same bytes in two fragments cost 14 more: over the limit, found at the second fragment's header.
  client = undefined;
  const split = await f.open(server.port);
  const splitEvents = record(split);
  await until(() => client !== undefined);
  client!.send(Buffer.alloc(limit / 2, 0x61), { binary: false, fin: false });
  client!.send(Buffer.alloc(limit / 2, 0x61), { fin: true });
  await until(() => splitEvents.closed !== undefined, 10_000);
  assert.equal(splitEvents.closed?.code, 1009);
  isRconError('protocol')(splitEvents.closed?.error);
  assert.deepEqual(splitEvents.texts, []);

  // A flood of empty fragments reaches the limit too.
  const flood = await f.raw((socket, request) => {
    socket.write(accept(request));
    socket.write(frame(0x1, '', { fin: false }));
    const empty = frame(0x0, '', { fin: false });
    socket.write(Buffer.concat(new Array<Buffer>(Math.ceil(MAX_REPLY_BYTES / PACKET_COST)).fill(empty)));
  });
  const flooded = await f.open(flood.port);
  const floodEvents = record(flooded);
  await until(() => floodEvents.closed !== undefined, 10_000);
  assert.equal(floodEvents.closed?.code, 1009);
});

test('frames that arrive with the handshake answer are read', async (t) => {
  const f = fixture(t);
  const server = await f.raw((socket, request) =>
    socket.write(
      Buffer.concat([Buffer.from(accept(request)), frame(0x1, 'first'), frame(0x9, 'hi'), frame(0x1, 'second')]),
    ),
  );
  const link = await f.open(server.port);
  const events = record(link);
  await until(() => events.texts.length === 2 && clientFrames(server.received).length === 1);
  assert.deepEqual(events.texts, ['first', 'second']);
  const [pong] = clientFrames(server.received);
  assert.equal(pong!.opcode, 0xa);
  assert.equal(pong!.payload.toString(), 'hi');
  server.end();
  await until(() => events.closed !== undefined);
  assert.equal(events.closed?.code, 1006);
});

test('frames arriving a byte at a time are read', async (t) => {
  const f = fixture(t);
  const long = 'y'.repeat(70_000); // a 64-bit length
  const server = await f.raw(async (socket, request) => {
    socket.write(accept(request));
    const bytes = Buffer.concat([frame(0x1, 'ab'), frame(0x1, 'c'.repeat(300)), frame(0x9, 'p'), frame(0x1, long)]);
    for (let at = 0; at < 600; at++) {
      socket.write(bytes.subarray(at, at + 1));
      await new Promise((resolve) => setImmediate(resolve));
    }
    socket.write(bytes.subarray(600));
  });
  const link = await f.open(server.port);
  const events = record(link);
  await until(() => events.texts.length === 3, 10_000);
  assert.deepEqual(events.texts, ['ab', 'c'.repeat(300), long]);
  assert.equal(clientFrames(server.received)[0]?.opcode, 0xa);
  server.end();
  await until(() => events.closed !== undefined);
});

test('the server drops the TCP connection → close 1006 with code closed', async (t) => {
  const f = fixture(t);
  let client: WebSocket | undefined;
  const server = await f.ws((connected) => (client = connected));
  const link = await f.open(server.port);
  const events = record(link);
  await until(() => client !== undefined);
  client!.terminate();
  await until(() => events.closed !== undefined);
  assert.equal(events.closed?.code, 1006);
  isRconError('closed')(events.closed?.error);
  await link.close();
});

test('close() when the server never answers the close frame resolves after the close timeout and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.raw((socket, request) => socket.write(accept(request)));
  const link = await f.open(server.port);
  const started = performance.now();
  await link.close();
  const took = performance.now() - started;
  assert.ok(took >= CLOSE_TIMEOUT - 50, `close() resolved after ${took} ms, before its timeout`);
  assert.ok(took < CLOSE_TIMEOUT + 1_000, `close() took ${took} ms`);
  await until(() => server.open === 0);
  assert.equal(clientFrames(server.received)[0]?.opcode, 0x8);
});

test('an aborted signal rejects at once with its reason and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.raw(() => {}); // never answers the handshake
  const controller = new AbortController();
  const opening = openWebSocket({ host: '127.0.0.1', port: server.port, path, signal: controller.signal });
  await until(() => server.accepted === 1 && server.open === 1);
  const reason = new Error('stop');
  const started = performance.now();
  controller.abort(reason);
  await assert.rejects(opening, (error) => error === reason);
  assert.ok(performance.now() - started < 1_000);
  await until(() => server.open === 0);

  const aborted = AbortSignal.abort(reason);
  const refused = openWebSocket({ host: '127.0.0.1', port: server.port, path, signal: aborted });
  await assert.rejects(refused, (error) => error === reason);
  await sleep(50);
  assert.equal(server.accepted, 1, 'it connected with an aborted signal');
});
