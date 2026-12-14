import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * - `srcds`: Valve's Source dedicated server. It reads a stream, so pipelined packets are fine; it sends an empty
 *   RESPONSE_VALUE before each AUTH_RESPONSE, and answers an empty RESPONSE_VALUE with an empty mirror and then a
 *   packet with body `\x00\x01\x00\x00`.
 * - `minecraft`: Minecraft Java's RconClient. Each socket read must hold exactly one packet, or it closes the
 *   connection; it splits a reply into bodies of 4,096 characters, as Java counts them (UTF-16 code units), and encodes
 *   each on its own, so a surrogate pair cut in two becomes `??`; it answers an unknown type with
 *   `Unknown request <hex>`. Checked against vanilla 26.3 (scripts/verify-servers/FINDINGS.md).
 * - `sponge`: like `minecraft`, but closes the connection on any packet type other than 2 and 3.
 * - `factorio`: Factorio's headless server, as 2.1.26 answered raw packets (scripts/verify-servers/FINDINGS.md). It
 *   reads a stream, so pipelined packets are fine, and takes commands of any size (4,000,000 bytes worked). It answers
 *   a login with an AUTH_RESPONSE alone, and at once, ahead of the output of commands still running; a wrong login on
 *   a logged-in connection gets id -1 but leaves it logged in. It runs commands in order and answers each with exactly
 *   one RESPONSE_VALUE however long the output (100,000 characters came as one packet), an empty one when nothing was
 *   printed. It never answers an empty command, nor a packet of any other type, such as the empty RESPONSE_VALUE.
 * - `cs2`: Counter-Strike 2's dedicated server, as one answered raw packets in December 2026
 *   (scripts/verify-servers/FINDINGS.md). It reads a stream, once per server frame (CS2_FRAME), and runs the packets
 *   that came since the last frame together: every answer to them carries the id of the last of them, so a command and
 *   the empty RESPONSE_VALUE written together get the latter's id, as do two commands written 10 ms apart. It answers a
 *   login with an AUTH_RESPONSE alone, also on a logged-in connection; a command, an empty one too, with exactly one
 *   RESPONSE_VALUE however long the output (361,350 bytes came as one packet), an empty one when nothing was printed;
 *   and an empty RESPONSE_VALUE with one packet, body `\x00\x01\x00\x00`. It closes the connection on a packet whose
 *   size field is over 1,024, and runs no command over 510 bytes: it answers one with an empty RESPONSE_VALUE. When a
 *   client disconnects, each other connection answers its next packet as usual, then sends that answer again, with
 *   the id of the packet after it, ahead of that packet's own answer.
 */
export type SourceFlavor = 'srcds' | 'minecraft' | 'sponge' | 'factorio' | 'cs2';

/**
 * How the server writes its packets: each with its own write, one byte per write, or every packet of the same moment
 * coalesced into one write.
 */
export type WriteMode = 'whole' | 'bytes' | 'coalesce';

export interface ReceivedPacket {
  readonly id: number;
  readonly type: number;
  readonly body: string;
}

export interface SourceServerOptions {
  readonly flavor: SourceFlavor;
  readonly password: string;
  /** The address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  readonly reply?: (command: string) => string;
  readonly delay?: (command: string) => Delay;
  readonly writes?: WriteMode;
  /** How the server decodes commands and encodes replies. Default `utf8`. */
  readonly encoding?: 'utf8' | 'latin1';
}

/**
 * How long a command takes: milliseconds, `Infinity` for never, or a promise that holds the reply until it settles. A
 * command that never ends still lets the connection close.
 */
export type Delay = number | Promise<unknown>;

/**
 * srcds and Minecraft split a reply into bodies of this size at most: srcds counts bytes, Minecraft characters as Java
 * counts them, UTF-16 code units, so its bodies are at least this many bytes, and more when it isn't ASCII. Factorio
 * doesn't split.
 */
export const SPLIT = 4096;

/** The largest packet srcds takes, counted as the size field counts it. */
const SRCDS_MAX_SIZE = 4096;

/** The largest packet CS2 takes, counted as the size field counts it: a body of 1,014 bytes. */
const CS2_MAX_SIZE = 1024;

/** The longest command CS2 runs. */
const CS2_MAX_COMMAND = 510;

/** CS2's server frame: 64 a second. */
const CS2_FRAME = 1000 / 64;

/** Minecraft's RconClient reads into a 1,460-byte buffer. */
const MINECRAFT_READ = 1460;

const AUTH = 3;
const AUTH_RESPONSE = 2;
const EXECCOMMAND = 2;
const RESPONSE_VALUE = 0;

/** A simulated Source rcon server for the tests, with fault injection. Not part of the package. */
export class SourceServer {
  readonly flavor: SourceFlavor;
  /** The rcon password. Changing it affects later logins, also on open connections. */
  password: string;
  /** The reply to a command. Default: `ran <command>`. */
  reply: (command: string) => string;
  /** How long before a command's reply is written. Default 0. */
  delay: (command: string) => Delay;
  writes: WriteMode;
  /** False leaves logins unanswered, also on open connections. Default true. */
  answerLogins = true;
  readonly encoding: 'utf8' | 'latin1';
  /** Every command the server ran, in order, over all connections. */
  readonly executed: string[] = [];
  /** Every packet the server received, in order of arrival, over all connections. */
  readonly received: ReceivedPacket[] = [];
  /** Why the server closed a connection on its own: the client broke a rule of this flavor. */
  readonly violations: string[] = [];
  /** How many connections the server accepted. */
  connections = 0;
  readonly #server: Server;
  readonly #open = new Set<Connection>();
  #dropIn: number | undefined;

  private constructor(server: Server, options: SourceServerOptions) {
    this.#server = server;
    this.flavor = options.flavor;
    this.password = options.password;
    this.reply = options.reply ?? ((command) => `ran ${command}`);
    this.delay = options.delay ?? (() => 0);
    this.writes = options.writes ?? 'whole';
    this.encoding = options.encoding ?? 'utf8';
  }

  static async start(options: SourceServerOptions): Promise<SourceServer> {
    const server = createServer();
    const simulated = new SourceServer(server, options);
    server.on('connection', (socket) => simulated.#accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, options.host ?? '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    return simulated;
  }

  get port(): number {
    const address = this.#server.address();
    if (typeof address !== 'object' || address === null) throw new Error('the server is not listening');
    return address.port;
  }

  /** How many connections are open now. */
  get openConnections(): number {
    return this.#open.size;
  }

  /** Answers `n` more commands, then closes the connection when the next command arrives, without running it. */
  dropAfter(n: number): void {
    this.#dropIn = n;
  }

  /** Writes raw bytes to every open connection, such as a broken packet. */
  inject(data: Buffer): void {
    for (const connection of this.#open) connection.write(data);
  }

  /** End the current sessions but keep accepting connections. */
  dropConnections(): void {
    for (const connection of this.#open) connection.destroy();
  }

  async close(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #accept(socket: Socket): void {
    this.connections++;
    const connection = new Connection(this, socket);
    this.#open.add(connection);
    socket.once('close', () => {
      this.#open.delete(connection);
      if (this.flavor === 'cs2') for (const other of this.#open) other.repeatNext();
    });
  }

  /** True when the command that just arrived is the one to drop the connection on. */
  shouldDrop(): boolean {
    if (this.#dropIn === undefined) return false;
    if (this.#dropIn > 0) {
      this.#dropIn--;
      return false;
    }
    this.#dropIn = undefined;
    return true;
  }
}

interface Packet {
  readonly id: number;
  readonly type: number;
  readonly body: Buffer;
}

function encode(id: number, type: number, body: Buffer): Buffer {
  const packet = Buffer.alloc(body.length + 14);
  packet.writeInt32LE(body.length + 10, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  body.copy(packet, 12);
  return packet;
}

/** Parses the packet at the start of `data`, or returns undefined if it is incomplete. */
function decode(data: Buffer): { packet: Packet; length: number } | undefined {
  if (data.length < 4) return undefined;
  const size = data.readInt32LE(0);
  if (data.length < size + 4) return undefined;
  return {
    packet: { id: data.readInt32LE(4), type: data.readInt32LE(8), body: data.subarray(12, size + 2) },
    length: size + 4,
  };
}

/** One client connection. */
class Connection {
  readonly #server: SourceServer;
  readonly #socket: Socket;
  /** Aborted when the connection closes, which ends a pending delay. */
  readonly #closed = new AbortController();
  /** Bytes received but not parsed yet, for `received` (and for srcds, which reads a stream). */
  #stream = Buffer.alloc(0);
  /** srcds: handles packets one after another. */
  #queue: Promise<void> = Promise.resolve();
  /** Minecraft: data that arrived while the server was busy; its next read takes all of it at once. */
  #unread: Buffer[] = [];
  #busy = false;
  /** Every write goes through this chain, so packets keep their order whatever the write mode. */
  #writes: Promise<void> = Promise.resolve();
  #batch: Buffer[] = [];
  #authed = false;
  /** CS2: the packets that came since the last frame, and the timer of the next frame. */
  #frame: Packet[] = [];
  #frameTimer: NodeJS.Timeout | undefined;
  /** CS2, after another client disconnected: `armed`, then the next answer's body, to send again before the one after. */
  #repeat: 'armed' | Buffer | undefined;

  constructor(server: SourceServer, socket: Socket) {
    this.#server = server;
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('error', () => {}); // a client that resets the connection is not a test failure
    socket.once('close', () => {
      this.#closed.abort();
      clearTimeout(this.#frameTimer);
    });
    socket.on('data', (chunk: Buffer) => this.#onData(chunk));
  }

  destroy(): void {
    this.#socket.destroy();
  }

  /** CS2: another client disconnected. */
  repeatNext(): void {
    this.#repeat = 'armed';
  }

  write(data: Buffer): void {
    if (!this.#socket.destroyed) this.#socket.write(data);
  }

  #onData(chunk: Buffer): void {
    const flavor = this.#server.flavor;
    const minecraft = flavor === 'minecraft' || flavor === 'sponge';
    if (minecraft) this.#unread.push(chunk);
    this.#stream = Buffer.concat([this.#stream, chunk]);
    for (;;) {
      if (this.#stream.length >= 4) {
        const size = this.#stream.readInt32LE(0);
        const max = flavor === 'srcds' ? SRCDS_MAX_SIZE : flavor === 'cs2' ? CS2_MAX_SIZE : Infinity;
        if (size < 10 || size > max) return this.#violate(`a packet of size ${size}`);
      }
      const decoded = decode(this.#stream);
      if (!decoded) break;
      this.#stream = this.#stream.subarray(decoded.length);
      const { id, type, body } = decoded.packet;
      this.#server.received.push({ id, type, body: body.toString(this.#server.encoding) });
      // Factorio answers a login at once, ahead of the commands it is still running.
      if (flavor === 'factorio' && type === AUTH) void this.#handle(decoded.packet).catch(() => {});
      else if (flavor === 'cs2') this.#toFrame(decoded.packet);
      else if (!minecraft) this.#queue = this.#queue.then(() => this.#handle(decoded.packet)).catch(() => {});
    }
    if (!minecraft) return;
    if (!this.#busy) {
      void this.#readLoop();
      return;
    }
    // Two packets waiting unread will arrive in one read, which Minecraft rejects: fail now, as it would then.
    const unread = Buffer.concat(this.#unread);
    if (unread.length >= 4 && unread.length > unread.readInt32LE(0) + 4) this.#violate('two packets in one read');
  }

  /** CS2: runs the packet at the next frame, and answers it with the id of the frame's last packet. */
  #toFrame(packet: Packet): void {
    this.#frame.push(packet);
    this.#frameTimer ??= setTimeout(() => {
      const frame = this.#frame;
      this.#frame = [];
      this.#frameTimer = undefined;
      const label = frame.at(-1)!.id;
      for (const each of frame) {
        this.#queue = this.#queue.then(() => this.#handle({ ...each, id: label })).catch(() => {});
      }
    }, CS2_FRAME);
  }

  /** Minecraft's RconClient.run: one blocking read at a time, and the read must be exactly one packet. */
  async #readLoop(): Promise<void> {
    this.#busy = true;
    try {
      while (this.#unread.length > 0 && !this.#socket.destroyed) {
        const read = Buffer.concat(this.#unread);
        this.#unread = [];
        const valid = read.length >= 14 && read.length <= MINECRAFT_READ && read.readInt32LE(0) === read.length - 4;
        if (!valid) return this.#violate(`a read of ${read.length} bytes that is not exactly one packet`);
        await this.#handle(decode(read)!.packet);
      }
    } catch {
      // the connection closed during a delay
    } finally {
      this.#busy = false;
    }
  }

  async #handle({ id, type, body }: Packet): Promise<void> {
    if (this.#socket.destroyed) return; // packets that arrived with the one that dropped the connection
    const server = this.#server;
    const text = body.toString(server.encoding);
    if (server.flavor === 'factorio') {
      if (type === AUTH) {
        if (!server.answerLogins) return;
        const accepted = text === server.password;
        if (accepted) this.#authed = true;
        this.#send(accepted ? id : -1, AUTH_RESPONSE, '');
      } else if (type === EXECCOMMAND) {
        if (!this.#authed) return this.#violate('a command before the login');
        if (body.length > 0) await this.#run(id, text);
      }
      // Any other type gets no answer.
    } else if (server.flavor === 'cs2') {
      if (type === AUTH) {
        if (!server.answerLogins) return;
        this.#authed = text === server.password;
        this.#send(this.#authed ? id : -1, AUTH_RESPONSE, '');
      } else if (type === EXECCOMMAND) {
        if (!this.#authed) return this.#violate('a command before the login');
        if (body.length > CS2_MAX_COMMAND) this.#send(id, RESPONSE_VALUE, '');
        else await this.#run(id, text);
      } else if (type === RESPONSE_VALUE) {
        this.#send(id, RESPONSE_VALUE, Buffer.of(0x00, 0x01, 0x00, 0x00));
      }
    } else if (server.flavor === 'srcds') {
      if (type === AUTH) {
        if (!server.answerLogins) return;
        this.#send(id, RESPONSE_VALUE, '');
        this.#authed = text === server.password;
        this.#send(this.#authed ? id : -1, AUTH_RESPONSE, '');
      } else if (type === EXECCOMMAND) {
        if (!this.#authed) return this.#violate('a command before the login');
        await this.#run(id, text);
      } else if (type === RESPONSE_VALUE) {
        this.#send(id, RESPONSE_VALUE, '');
        this.#send(id, RESPONSE_VALUE, Buffer.of(0x00, 0x01, 0x00, 0x00));
      }
    } else if (type === AUTH) {
      if (!server.answerLogins) return;
      this.#authed = text !== '' && text === server.password;
      this.#send(this.#authed ? id : -1, AUTH_RESPONSE, '');
    } else if (type === EXECCOMMAND) {
      if (this.#authed) await this.#run(id, text);
      else this.#send(-1, AUTH_RESPONSE, '');
    } else if (server.flavor === 'sponge') {
      return this.#violate(`unknown packet type ${type}`);
    } else {
      this.#reply(id, `Unknown request ${type.toString(16)}`);
    }
    await this.#writes;
  }

  async #run(id: number, command: string): Promise<void> {
    const server = this.#server;
    if (server.shouldDrop()) return this.destroy();
    server.executed.push(command);
    const delay = server.delay(command);
    const signal = this.#closed.signal;
    const closed = () => new Promise((_, reject) => signal.addEventListener('abort', reject, { once: true }));
    if (typeof delay !== 'number') await Promise.race([delay, closed()]);
    else if (delay === Infinity) await closed();
    else if (delay > 0) await sleep(delay, undefined, { signal });
    if (signal.aborted) return;
    this.#reply(id, server.reply(command));
  }

  /**
   * Sends `text` in bodies of SPLIT bytes, or for Minecraft SPLIT UTF-16 code units: RconClient.sendCmdResponse cuts
   * the String with substring() and encodes each body with getBytes(UTF_8), which turns a lone surrogate into `?`. Like
   * its do-while loop, an empty reply still gets one body. Factorio and CS2 send it whole, in one body.
   */
  #reply(id: number, text: string): void {
    const encoding = this.#server.encoding;
    const flavor = this.#server.flavor;
    if (flavor === 'factorio' || flavor === 'cs2') return this.#send(id, RESPONSE_VALUE, Buffer.from(text, encoding));
    if (flavor !== 'srcds') {
      let offset = 0;
      do {
        const body = text.slice(offset, offset + SPLIT).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '?');
        this.#send(id, RESPONSE_VALUE, Buffer.from(body, encoding));
        offset += SPLIT;
      } while (offset < text.length);
      return;
    }
    const bytes = Buffer.from(text, encoding);
    let offset = 0;
    do {
      this.#send(id, RESPONSE_VALUE, bytes.subarray(offset, offset + SPLIT));
      offset += SPLIT;
    } while (offset < bytes.length);
  }

  #send(id: number, type: number, body: string | Buffer): void {
    const bytes = typeof body === 'string' ? Buffer.from(body, this.#server.encoding) : body;
    if (this.#server.flavor === 'cs2' && this.#repeat !== undefined) {
      const again = this.#repeat;
      this.#repeat = again === 'armed' ? Buffer.from(bytes) : undefined;
      if (again !== 'armed') this.#write(encode(id, RESPONSE_VALUE, again));
    }
    this.#write(encode(id, type, bytes));
  }

  #write(packet: Buffer): void {
    const socket = this.#socket;
    switch (this.#server.writes) {
      case 'whole':
        this.#writes = this.#writes.then(() => this.write(packet));
        break;
      case 'bytes':
        this.#writes = this.#writes.then(async () => {
          for (let i = 0; i < packet.length && !socket.destroyed; i++) {
            socket.write(packet.subarray(i, i + 1));
            await new Promise((resolve) => setImmediate(resolve));
          }
        });
        break;
      case 'coalesce':
        this.#batch.push(packet);
        if (this.#batch.length === 1) {
          this.#writes = this.#writes
            .then(() => new Promise((resolve) => setImmediate(resolve)))
            .then(() => {
              const batch = Buffer.concat(this.#batch);
              this.#batch = [];
              this.write(batch);
            });
        }
        break;
    }
  }

  #violate(reason: string): void {
    this.#server.violations.push(reason);
    this.destroy();
  }
}
