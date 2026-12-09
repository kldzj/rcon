/**
 * A small WebSocket client (RFC 6455), for Rust's WebRCON: text messages only, no extensions, no subprotocols.
 *
 * Why not Node's global WebSocket: a handshake turned down with HTTP 401 and a closed port look the same there (an
 * error event with no status), and WebRCON puts the password in the URL, which an error must never carry. Here every
 * error is a new RconError with the host and port only: no URL, path, request or response object is reachable from
 * it, and neither are the bytes the server sent.
 *
 * What it does, by the RFC's sections:
 * - The opening handshake (4.1, 4.2.2) over node:http, with a fresh Sec-WebSocket-Key; the answer must be a 101 with
 *   `Upgrade: websocket`, `Connection: Upgrade`, the matching Sec-WebSocket-Accept, and no extension or subprotocol,
 *   none having been asked for.
 * - Every frame it sends is masked with a fresh key from node:crypto (5.3), and goes unfragmented.
 * - It reassembles fragmented text messages (5.4), answers a ping with a pong carrying its payload (5.5.2, 5.5.3), and
 *   answers a close frame with one of its own, echoing the code (5.5.1).
 * - It fails the connection (7.1.7), with a close frame saying why, for what the RFC forbids a server to send: a masked
 *   frame (5.1), RSV bits (5.2), a reserved opcode (5.2), a control frame fragmented or over 125 bytes (5.5), a
 *   continuation without a message or a new message before the last ended (5.4), a 64-bit length with its top bit set
 *   (5.2), text that isn't UTF-8 (8.1), and a close frame of 1 byte, with a code no endpoint may send, or with a reason
 *   that isn't UTF-8 (5.5.1, 7.4). It also fails it for a binary message, which WebRCON doesn't use (1003), and for a
 *   message over MAX_REPLY_BYTES, counted as every protocol counts its replies (1009).
 */
import { createHash, randomBytes, randomFillSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { RconError } from '../errors';
import { address, ReplyParts } from './shared';

/** What the server appends to the client's key before hashing it into Sec-WebSocket-Accept (section 1.3). */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Opcodes (section 5.2). */
const CONTINUATION = 0x0;
const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;

/** Close codes (section 7.4.1). */
const NORMAL = 1000;
const PROTOCOL_ERROR = 1002;
const UNSUPPORTED_DATA = 1003;
const NO_STATUS = 1005;
const ABNORMAL = 1006;
const INVALID_DATA = 1007;
const TOO_BIG = 1009;
const INTERNAL_ERROR = 1011;

/** The longest payload a control frame may have (section 5.5). */
const MAX_CONTROL = 125;

/**
 * How long close() waits for the server's half of the closing handshake, its close frame and then its end of the TCP
 * connection, before it closes the socket itself. A server answers at once, as its WebSocket code does it, not the
 * game; this bounds a server that never does.
 */
export const CLOSE_TIMEOUT = 1_000;

/** How long a connection may sit idle before TCP keep-alive probes check that the server is still there. */
const KEEP_ALIVE = 15_000;

const EMPTY = Buffer.alloc(0);

export interface WebSocketOptions {
  readonly host: string;
  readonly port: number;
  /** The request path, already URL-encoded. It never goes into an error. */
  readonly path: string;
  /** Aborts the handshake: openWebSocket() then rejects with `signal.reason`, and closes its socket. */
  readonly signal: AbortSignal;
}

export interface WebSocketEvents {
  /** A whole text message. */
  text: [text: string];
  /**
   * Emitted once, when no more messages will come: with the server's close code, the code the client failed the
   * connection with, or 1006 when the connection ended without a close frame. `error` says why, as an RconError of
   * code `closed` or `protocol`; it is undefined only after close().
   */
  close: [code: number, error: RconError | undefined];
}

/**
 * Opens a WebSocket to `ws://host:port<path>` and resolves once the server accepted the handshake. Rejects with an
 * RconError: `refused` when the server can't be reached, or closes the connection without answering, as Rust does for
 * a wrong password and for an address over its limits (cause: Node's network error); `auth` when it turns the
 * handshake down with HTTP 401 or 403, or answers it with a close frame as older Rust servers did for a wrong
 * password; and `protocol` for another status, a redirect (never followed: it could send the path elsewhere), a 101
 * the RFC forbids, or an answer that isn't HTTP. Rejects with `signal.reason` as soon as `signal` aborts.
 */
export function openWebSocket(options: WebSocketOptions): Promise<WebSocketLink> {
  const { host, port, path, signal } = options;
  const where = address(host, port);
  return new Promise<WebSocketLink>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const key = randomBytes(16).toString('base64');
    let request: ClientRequest;
    try {
      request = httpRequest({
        host,
        port,
        path,
        method: 'GET',
        agent: false, // a socket of its own, never kept for another request
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      });
    } catch {
      // Node checks the options before connecting; its error could quote them, so it stays out of this one.
      return reject(new RconError('refused', `Could not connect to ${where}`));
    }
    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      return true;
    };
    const fail = (error: unknown) => {
      if (!settle()) return;
      request.destroy();
      reject(error);
    };
    const onAbort = () => fail(signal.reason);
    let connected = false;
    request.on('socket', (socket) => socket.once('connect', () => (connected = true)));
    // Stays on: once settled, the request's late errors, such as from destroy(), are dropped here.
    request.on('error', (error) => fail(handshakeError(error, where, connected)));
    request.on('response', (response: IncomingMessage) => {
      response.on('error', () => {}); // destroying the request mid-answer makes the answer emit one
      const status = response.statusCode ?? 0;
      if (status === 401 || status === 403) {
        return fail(new RconError('auth', `The server at ${where} rejected the password (HTTP ${status})`));
      }
      fail(new RconError('protocol', `The server at ${where} answered the WebSocket handshake with HTTP ${status}`));
    });
    request.on('upgrade', (response: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => {}); // until the link takes the socket over, or after it is destroyed
      const problem = checkHandshake(response, key);
      if (problem !== undefined) {
        socket.destroy();
        return fail(new RconError('protocol', `The server at ${where} ${problem}`));
      }
      if (!settle()) return socket.destroy();
      resolve(new WebSocketLink(socket as Socket, head, where));
    });
    signal.addEventListener('abort', onAbort, { once: true });
    request.end();
  });
}

/** Why a 101 answer isn't a WebSocket handshake the client can accept, or undefined if it is. */
function checkHandshake(response: IncomingMessage, key: string): string | undefined {
  const { statusCode, headers } = response;
  if (statusCode !== 101) return `answered the WebSocket handshake with HTTP ${statusCode ?? 0}`;
  if (headers.upgrade?.toLowerCase() !== 'websocket') return 'answered the WebSocket handshake without upgrading to it';
  const tokens = (headers.connection ?? '').split(',').map((token) => token.trim().toLowerCase());
  if (!tokens.includes('upgrade')) return 'answered the WebSocket handshake without upgrading to it';
  const accept = createHash('sha1')
    .update(key + GUID)
    .digest('base64');
  if (headers['sec-websocket-accept'] !== accept) {
    return 'answered the WebSocket handshake with a Sec-WebSocket-Accept that does not match its key';
  }
  if (headers['sec-websocket-extensions'] !== undefined) return 'turned on a WebSocket extension no one asked for';
  if (headers['sec-websocket-protocol'] !== undefined) return 'chose a WebSocket subprotocol no one asked for';
  return undefined;
}

/**
 * What a failed handshake rejects with. An answer that isn't HTTP is `protocol`, unless it is a close frame, which is
 * how older Rust servers turned down a wrong password: `auth`. Node's parse error keeps the server's bytes, which could
 * echo the request and its path, so it stays out of the error. Anything else is a network error, `refused`, with it as
 * cause: also a connection closed without an answer, which is how Rust turns down a wrong password now, as a proxy
 * whose server behind it is down does too. Its message says so.
 */
function handshakeError(error: Error, where: string, connected: boolean): RconError {
  const { code, rawPacket, bytesParsed } = error as { code?: unknown; rawPacket?: unknown; bytesParsed?: unknown };
  if (typeof code === 'string' && code.startsWith('HPE_')) {
    // gorcon/websocket (github.com/gorcon/websocket, websocket.go, Dial) maps exactly this answer from a Rust server,
    // `88 02 03 E8` where the status line belongs (a close frame, code 1000), to its ErrAuthFailed.
    if (bytesParsed === 0 && Buffer.isBuffer(rawPacket) && rawPacket[0] === (0x80 | CLOSE)) {
      return new RconError('auth', `The server at ${where} rejected the password: it answered with a close frame`);
    }
    return new RconError('protocol', `The server at ${where} answered the WebSocket handshake with something not HTTP`);
  }
  if (connected && code === 'ECONNRESET') {
    const message =
      `The server at ${where} closed the connection without answering the WebSocket handshake, ` +
      'as Rust does for a wrong password, past 5 connections in 5 seconds, and for 5 minutes after 5 wrong passwords';
    return new RconError('refused', message, { cause: error });
  }
  const why = typeof code === 'string' ? `: ${code}` : '';
  return new RconError('refused', `Could not connect to ${where}${why}`, { cause: error });
}

/** A frame whose header has been read, while its payload arrives. */
interface Frame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly length: number;
}

/**
 * An open WebSocket, as openWebSocket() resolves it. Emits `text` for each message and `close` once; never `error`.
 * Frames that came in with the handshake's answer are read from the next turn of the event loop, so listeners added as
 * soon as openWebSocket() resolves miss nothing.
 */
export class WebSocketLink extends EventEmitter<WebSocketEvents> {
  readonly #socket: Socket;
  readonly #where: string;
  readonly #closed: Promise<void>;
  /** `open` sends; `closing` has sent or received a close frame (or failed); `closed` once the socket is. */
  #state: 'open' | 'closing' | 'closed' = 'open';
  /** False once a close frame came or the connection failed: whatever comes after is dropped unread. */
  #reading = true;
  #started = false;
  #head: Buffer | undefined;
  /** Bytes received and not read yet, oldest first. */
  readonly #chunks: Buffer[] = [];
  #buffered = 0;
  /** The frame whose payload is arriving. */
  #frame: Frame | undefined;
  /** The text message being reassembled, from its first frame until its last. */
  #message: ReplyParts | undefined;
  #emittedClose = false;
  #closeTimer: NodeJS.Timeout | undefined;
  /**
   * The payload of the latest ping that came while the socket still held more than it should, answered once it drains.
   * A server that pings and never reads can't make the client buffer one pong per ping that way.
   */
  #pong: Buffer | undefined;
  readonly #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  /** Not for use outside this module: openWebSocket() creates links. */
  constructor(socket: Socket, head: Buffer, where: string) {
    super();
    this.#socket = socket;
    this.#where = where;
    this.#head = head;
    this.#closed = new Promise((resolve) => socket.once('close', () => resolve()));
    socket.setNoDelay(true);
    // A server that vanished without closing the connection is noticed without a message.
    socket.setKeepAlive(true, KEEP_ALIVE);
    socket.on('error', (error) => this.#onGone(error));
    socket.on('close', () => this.#onGone(undefined));
    // The socket holds what arrives until a 'data' listener is added, in #start().
    setImmediate(() => this.#start());
  }

  /** Bytes written and not yet handed to the system, as a browser WebSocket's `bufferedAmount`. */
  get bufferedAmount(): number {
    return this.#socket.writableLength;
  }

  /** Sends `text` as one text message. Does nothing once the link is closing or closed. */
  send(text: string): void {
    if (this.#state === 'open') this.#write(TEXT, Buffer.from(text, 'utf8'));
  }

  /**
   * Starts the closing handshake with code 1000 and resolves once the socket is closed: when the server has answered
   * and closed its end, or after CLOSE_TIMEOUT, when the socket is closed regardless. Never rejects. Emits `close`
   * now, without an error, unless it was emitted already.
   */
  close(): Promise<void> {
    if (this.#state === 'open') {
      this.#state = 'closing';
      this.#write(CLOSE, closePayload(NORMAL));
      this.#armCloseTimer();
    }
    this.#emitClose(NORMAL, undefined);
    return this.#closed;
  }

  #start(): void {
    if (this.#started) return;
    this.#started = true;
    const head = this.#head!;
    this.#head = undefined;
    if (head.length > 0) this.#onData(head);
    this.#socket.on('data', (chunk: Buffer) => this.#onData(chunk));
  }

  #onData(chunk: Buffer): void {
    if (!this.#reading) return;
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
    // Nothing may throw out of a socket listener: a failure ends the connection instead.
    try {
      while (this.#reading && this.#readFrame());
    } catch (error) {
      if (error instanceof Violation) return this.#fail(error.code, error.message);
      this.#fail(INTERNAL_ERROR, `The client could not handle what the server at ${this.#where} sent`, error);
    }
  }

  /** Reads one frame, or as much of it as has arrived. True if a whole frame was read and handled. */
  #readFrame(): boolean {
    let frame = this.#frame;
    if (!frame) {
      frame = this.#readHeader();
      if (!frame) return false;
      this.#frame = frame;
    }
    if (this.#buffered < frame.length) return false;
    const payload = this.#take(frame.length);
    this.#frame = undefined;
    this.#handle(frame, payload);
    return true;
  }

  /** Reads a frame's header once it has all arrived, checking each part as soon as it is known. */
  #readHeader(): Frame | undefined {
    if (this.#buffered < 2) return undefined;
    const start = this.#peek(2);
    const first = start[0]!;
    const second = start[1]!;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    if ((first & 0x70) !== 0) throw this.#violation(PROTOCOL_ERROR, 'set a reserved bit, with no extension in use');
    if ((second & 0x80) !== 0) throw this.#violation(PROTOCOL_ERROR, 'sent a masked frame');
    this.#checkOpcode(opcode, fin);
    const short = second & 0x7f;
    if (opcode >= CLOSE && short > MAX_CONTROL) {
      throw this.#violation(PROTOCOL_ERROR, `sent a control frame over ${MAX_CONTROL} bytes`);
    }
    const size = short === 126 ? 4 : short === 127 ? 10 : 2;
    if (this.#buffered < size) return undefined;
    const header = this.#take(size);
    let length = short;
    if (short === 126) {
      length = header.readUInt16BE(2);
    } else if (short === 127) {
      const high = header.readUInt32BE(2);
      if (high >= 0x8000_0000) throw this.#violation(PROTOCOL_ERROR, 'sent a frame length with its top bit set');
      length = high * 2 ** 32 + header.readUInt32BE(6);
    }
    if (opcode === TEXT) this.#message = new ReplyParts();
    if (opcode === TEXT || opcode === CONTINUATION) {
      // Checked before the payload is read: a server can't make the client hold more than the limit.
      if (!this.#message!.fits(length)) {
        throw this.#violation(TOO_BIG, `sent a message over ${this.#message!.limit} bytes`);
      }
    }
    return { fin, opcode, length };
  }

  #checkOpcode(opcode: number, fin: boolean): void {
    if (opcode === BINARY) throw this.#violation(UNSUPPORTED_DATA, 'sent a binary message; only text is read');
    if (opcode === TEXT) {
      if (this.#message) throw this.#violation(PROTOCOL_ERROR, 'started a new message before the last one ended');
    } else if (opcode === CONTINUATION) {
      if (!this.#message) throw this.#violation(PROTOCOL_ERROR, 'continued a message it never started');
    } else if (opcode === CLOSE || opcode === PING || opcode === PONG) {
      if (!fin) throw this.#violation(PROTOCOL_ERROR, 'sent a fragmented control frame');
    } else {
      throw this.#violation(PROTOCOL_ERROR, `sent a frame with the reserved opcode ${opcode}`);
    }
  }

  #handle(frame: Frame, payload: Buffer): void {
    switch (frame.opcode) {
      case PING:
        return this.#onPing(payload);
      case PONG:
        return; // unsolicited, as this client sends no pings: allowed (section 5.5.3)
      case CLOSE:
        return this.#onCloseFrame(payload);
    }
    const message = this.#message!;
    message.add(payload); // fits(), checked at the header, holds: this can't go over the limit
    if (!frame.fin) return;
    this.#message = undefined;
    let text: string;
    try {
      text = this.#decoder.decode(message.bytes());
    } catch {
      throw this.#violation(INVALID_DATA, 'sent a text message that is not UTF-8');
    }
    if (!this.#emittedClose) this.emit('text', text);
  }

  /** The server's close frame: answered with one echoing its code, unless close() sent one first. */
  #onCloseFrame(payload: Buffer): void {
    let code = NO_STATUS;
    if (payload.length === 1) throw this.#violation(PROTOCOL_ERROR, 'sent a close frame of 1 byte');
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!isValidCloseCode(code)) throw this.#violation(PROTOCOL_ERROR, `sent the close code ${code}, never sent`);
      try {
        this.#decoder.decode(payload.subarray(2)); // the reason is checked, not kept: it could quote anything
      } catch {
        throw this.#violation(INVALID_DATA, 'sent a close reason that is not UTF-8');
      }
    }
    this.#stopReading();
    if (this.#state === 'open') this.#write(CLOSE, code === NO_STATUS ? EMPTY : closePayload(code));
    this.#state = 'closing';
    // The server closes the TCP connection next (section 7.1.1); the client ends its half, and waits at most so long.
    this.#socket.end();
    this.#armCloseTimer();
    const message = `The server at ${this.#where} closed the connection (code ${code})`;
    this.#emitClose(code, new RconError('closed', message));
  }

  /** Fails the connection (section 7.1.7): a close frame with `code`, then the socket closes. */
  #fail(code: number, message: string, cause?: unknown): void {
    this.#stopReading();
    if (this.#state === 'open') this.#write(CLOSE, closePayload(code));
    this.#state = 'closing';
    this.#socket.end();
    this.#armCloseTimer();
    this.#emitClose(code, new RconError('protocol', message, cause === undefined ? undefined : { cause }));
  }

  /** The socket failed or closed. Frames that came with the handshake's answer are read first. */
  #onGone(error: Error | undefined): void {
    if (this.#state === 'closed') return;
    this.#start();
    this.#stopReading();
    if (error) {
      this.#socket.destroy(); // 'close' follows
      const message = `The connection to ${this.#where} failed`;
      return this.#emitClose(ABNORMAL, new RconError('closed', message, { cause: error }));
    }
    this.#state = 'closed';
    clearTimeout(this.#closeTimer);
    this.#emitClose(ABNORMAL, new RconError('closed', `The server at ${this.#where} closed the connection`));
  }

  #stopReading(): void {
    this.#reading = false;
    this.#chunks.length = 0;
    this.#buffered = 0;
    this.#frame = undefined;
    this.#message = undefined;
  }

  #emitClose(code: number, error: RconError | undefined): void {
    if (this.#emittedClose) return;
    this.#emittedClose = true;
    this.emit('close', code, error);
  }

  #armCloseTimer(): void {
    this.#closeTimer ??= setTimeout(() => this.#socket.destroy(), CLOSE_TIMEOUT);
  }

  /**
   * Answers a ping. While the socket waits to drain, only the latest ping is answered, once it has drained: section
   * 5.5.3 allows answering only the most recent one. So the pongs held at any time are at most one frame past the
   * socket's high-water mark, however fast a server that never reads sends pings.
   */
  #onPing(payload: Buffer): void {
    if (this.#state !== 'open') return;
    if (!this.#socket.writableNeedDrain) return this.#write(PONG, payload);
    if (this.#pong === undefined) this.#socket.once('drain', () => this.#onDrain());
    this.#pong = Buffer.from(payload); // a copy, so that the chunk it came in isn't kept alive with it
  }

  #onDrain(): void {
    const payload = this.#pong!;
    this.#pong = undefined;
    if (this.#state === 'open') this.#write(PONG, payload);
  }

  #write(opcode: number, payload: Buffer): void {
    if (this.#socket.writable) this.#socket.write(encodeFrame(opcode, payload));
  }

  /** The first `count` buffered bytes, without consuming them; `count` must be buffered already. */
  #peek(count: number): Buffer {
    const first = this.#chunks[0]!;
    return first.length >= count ? first : Buffer.concat(this.#chunks, count);
  }

  /** Consumes and returns the first `count` buffered bytes; `count` must be buffered already. */
  #take(count: number): Buffer {
    if (count === 0) return EMPTY;
    this.#buffered -= count;
    const first = this.#chunks[0]!;
    if (first.length === count) {
      this.#chunks.shift();
      return first;
    }
    if (first.length > count) {
      this.#chunks[0] = first.subarray(count);
      return first.subarray(0, count);
    }
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const chunk = this.#chunks[0]!;
      const used = Math.min(chunk.length, count - offset);
      chunk.copy(out, offset, 0, used);
      offset += used;
      if (used === chunk.length) this.#chunks.shift();
      else this.#chunks[0] = chunk.subarray(used);
    }
    return out;
  }

  #violation(code: number, what: string): Violation {
    return new Violation(code, `The server at ${this.#where} ${what}`);
  }
}

/** What the server sent breaks the protocol: the connection fails with `code`. Never leaves this module. */
class Violation extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** The close codes an endpoint may send (section 7.4): 1000–1014 bar 1004–1006, which are reserved, and 3000–4999. */
function isValidCloseCode(code: number): boolean {
  if (code >= 3000 && code <= 4999) return true;
  return code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006;
}

function closePayload(code: number): Buffer {
  const payload = Buffer.allocUnsafe(2);
  payload.writeUInt16BE(code, 0);
  return payload;
}

/** One whole frame, masked with a fresh random key, its length in the fewest bytes (section 5.2). */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const { length } = payload;
  const lengthBytes = length < 126 ? 0 : length < 65_536 ? 2 : 8;
  const keyAt = 2 + lengthBytes;
  const dataAt = keyAt + 4;
  const frame = Buffer.allocUnsafe(dataAt + length);
  frame[0] = 0x80 | opcode;
  if (lengthBytes === 0) {
    frame[1] = 0x80 | length;
  } else if (lengthBytes === 2) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    frame.writeUInt32BE(length >>> 0, 6);
  }
  randomFillSync(frame, keyAt, 4);
  for (let i = 0; i < length; i++) frame[dataAt + i] = payload[i]! ^ frame[keyAt + (i & 3)]!;
  return frame;
}
