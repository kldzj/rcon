import { connect as connectTcp } from 'node:net';
import type { Socket } from 'node:net';
import { RconError } from '../errors';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '../types';
import { encodePacket, MAX_SIZE, MIN_SIZE, nextId, PacketReader } from './source-packet';
import type { Packet } from './source-packet';
import { address, MAX_REPLY_BYTES, PACKET_COST, ReplyParts } from './shared';

/** Packet types. A command and the answer to a login share the value 2; the direction tells them apart. */
const RESPONSE_VALUE = 0;
const EXECCOMMAND = 2;
const AUTH_RESPONSE = 2;
const AUTH = 3;

/** The id of an AUTH_RESPONSE that rejects the password. */
const REJECTED = -1;

/**
 * Minecraft splits a reply into bodies of 4,096 characters as Java counts them, UTF-16 code units, and encodes each in
 * UTF-8 on its own; only the last body has fewer characters. A body has at least as many bytes as characters, so one
 * under 4,096 bytes is the last; one of 4,096 bytes or more may be the last or not. (Vanilla 26.3 and Paper,
 * scripts/verify-servers/FINDINGS.md.)
 */
const MINECRAFT_BODY = 4096;

const EMPTY = Buffer.alloc(0);

type DropOptions = Parameters<ProtocolContext['drop']>[1];
/** drop()'s options for a server that logging in again can't help: the connection closes instead of reconnecting. */
const FOR_GOOD: DropOptions = { reconnect: false };

/**
 * Per mode: how many commands may be in flight, and the longest command and password, in bytes. The login is a packet
 * like any command, and in minecraft mode it is also the marker.
 */
const MODES = {
  // srcds takes packets of up to 4,096 bytes, counted as the size field counts them: a 4,086-byte body plus the id,
  // the type and the two NULs.
  marker: { maxInFlight: 16, maxCommand: 4086, maxPassword: 4086 },
  // Minecraft reads at most 1,460 bytes at a time and needs a whole packet in one read; the size field, the id, the
  // type and the two NULs take 14 of them.
  minecraft: { maxInFlight: 1, maxCommand: 1446, maxPassword: 1446 },
  // Factorio 2.1.26 ran a 4,000,000-byte command (scripts/verify-servers/FINDINGS.md); the limit is what the reader
  // takes from srcds and Minecraft, 4 MiB.
  single: { maxInFlight: 16, maxCommand: MAX_SIZE - MIN_SIZE, maxPassword: MAX_SIZE - MIN_SIZE },
  // CS2 closes the connection on a packet over 1,024 bytes by its size field, which it counts as an rcon hacking
  // attempt, and runs no command over 510 bytes: it answers one empty, as if it ran, and logs `Command too long`. It
  // compares a password of up to 1,014 bytes (scripts/verify-servers/FINDINGS.md).
  cs2: { maxInFlight: 1, maxCommand: 510, maxPassword: 1014 },
} as const;

/**
 * Single mode's largest packet, by its size field: a reply is one packet, so one as long as a reply may be, its body
 * and PACKET_COST within MAX_REPLY_BYTES.
 */
const MAX_SINGLE_SIZE = MAX_REPLY_BYTES - PACKET_COST + MIN_SIZE;

type Mode = keyof typeof MODES;

export interface SourceOptions {
  /**
   * How the end of a reply is found:
   * - `'marker'`, the default, for srcds games such as TF2 and CS:GO. Commands are pipelined, and each is followed by
   *   an empty packet, which the server answers after the command's whole output. srcds and Project Zomboid answer a
   *   command with its own id first, srcds with an empty packet if it prints nothing. A server whose first answer to a
   *   command comes with the empty packet's id instead, as Counter-Strike 2's does, ends the connection with code
   *   `protocol`, without reconnecting.
   * - `'minecraft'` for Minecraft Java and servers built on it, which need each packet in a read of its own and close
   *   the connection on the empty packet. One command at a time; a body under 4,096 bytes ends a reply, and after a
   *   longer one the login is sent again as the marker.
   * - `'single'` for servers that answer every command with exactly one packet, however long the reply, and never
   *   answer the empty packet: Factorio. Commands are pipelined, and the first packet with a command's id is its whole
   *   reply, up to 16 MiB. Such a server doesn't answer an empty command, so an empty command is a TypeError. A server
   *   that split a long reply into several packets would have it cut short here: the first packet is taken for all of
   *   it, and the rest dropped.
   * - `'cs2'` for Counter-Strike 2, whose server answers every packet that came in one server frame with the id of the
   *   last of them, sends each reply as one packet however long, and after another rcon client disconnects may send
   *   an answer again with the id of the packet after it (scripts/verify-servers/FINDINGS.md). One packet on the wire
   *   at a time: a command, then, once its answer came, the empty packet; the last packet with the command's id before
   *   the empty packet's answer is the reply, up to 16 MiB. A command can be at most 510 bytes: CS2 runs none longer,
   *   though it answers one as if it ran.
   */
  mode?: 'marker' | 'minecraft' | 'single' | 'cs2';
}

/**
 * The Source rcon protocol (TCP), used by srcds games, Minecraft Java and many others. `connect({ protocol: 'source' })`
 * uses the default `marker` mode.
 */
export function source(options: SourceOptions = {}): RconProtocol {
  if (typeof options !== 'object' || options === null) throw new TypeError('source() options must be an object');
  const { mode = 'marker' } = options;
  if (mode !== 'marker' && mode !== 'minecraft' && mode !== 'single' && mode !== 'cs2') {
    throw new TypeError("source() mode must be 'marker', 'minecraft', 'single' or 'cs2'");
  }
  return {
    name: 'source',
    checkPassword(password, encoding) {
      if (password.includes('\0')) throw new TypeError('A Source rcon password cannot contain a NUL character');
      const limit = MODES[mode].maxPassword;
      if (Buffer.byteLength(password, encoding) > limit) {
        throw new RangeError(`A password can be at most ${limit} bytes in the Source protocol's ${mode} mode`);
      }
    },
    checkCommand(command, encoding) {
      if (command.includes('\0')) throw new TypeError('A Source rcon command cannot contain a NUL character');
      if (mode === 'single' && command === '') {
        throw new TypeError("A command cannot be empty in the Source protocol's single mode: the server doesn't answer one");
      }
      const limit = MODES[mode].maxCommand;
      if (Buffer.byteLength(command, encoding) > limit) {
        throw new RangeError(`A command can be at most ${limit} bytes in the Source protocol's ${mode} mode`);
      }
    },
    open: (context, signal) => SourceSession.open(context, signal, mode),
  };
}

/** A command, from send() until its reply is complete or it is abandoned. */
interface Reply {
  readonly id: number;
  readonly packet: Buffer;
  readonly signal: AbortSignal;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  /** The reply's bodies so far, each counted against the reply size limit. In cs2 mode only the last one. */
  bodies: ReplyParts;
  /** Whether a packet with the command's id arrived. */
  heard: boolean;
  /**
   * The id of the packet whose answer ends the reply: in marker mode from the start, in minecraft mode once needed, in
   * cs2 mode once the command's first answer came, in single mode never (the reply's one packet ends it).
   */
  marker: number | undefined;
  written: boolean;
}

interface Login {
  readonly id: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

class SourceSession implements ProtocolSession {
  readonly maxInFlight: number;
  readonly #mode: Mode;
  readonly #context: ProtocolContext;
  readonly #socket: Socket;
  readonly #closed: Promise<void>;
  readonly #reader = new PacketReader();
  readonly #password: Buffer;
  /** The waiting replies, by the id of each packet they expect: the command's, and the marker's. */
  readonly #replies = new Map<number, Reply>();
  /** Commands not written yet. Only minecraft and cs2 mode keep them here: while the wire is busy. */
  readonly #unwritten: Reply[] = [];
  #lastId = 0;
  #connected = false;
  #login: Login | undefined;
  /**
   * Minecraft and cs2 mode: the id of the packet written last, until the first packet that answers it arrives. Nothing
   * else is written meanwhile, so the server never has two packets to read at once, also after a command timed out.
   */
  #unanswered: number | undefined;
  /** Set once the session is over, with the error that ended it. */
  #ended: { readonly error: unknown } | undefined;

  /** Connects and logs in. Rejects with an RconError, or with `signal.reason` as soon as `signal` aborts. */
  static async open(context: ProtocolContext, signal: AbortSignal, mode: Mode): Promise<ProtocolSession> {
    signal.throwIfAborted();
    const session = new SourceSession(context, mode);
    await session.#logIn(signal);
    return session;
  }

  private constructor(context: ProtocolContext, mode: Mode) {
    this.#context = context;
    this.#mode = mode;
    this.maxInFlight = MODES[mode].maxInFlight;
    this.#password = Buffer.from(context.password, context.encoding);
    const socket = connectTcp({ host: context.host, port: context.port });
    this.#socket = socket;
    this.#closed = new Promise((resolve) => socket.once('close', () => resolve()));
    socket.on('connect', () => this.#onConnect());
    socket.on('data', (chunk: Buffer) => this.#onData(chunk));
    socket.on('error', (error) => this.#onClose(error));
    socket.on('close', () => this.#onClose(undefined));
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended.error);
    const body = Buffer.from(command, this.#context.encoding); // checkCommand() already checked its length
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const id = this.#nextId();
      const reply: Reply = {
        id,
        packet: encodePacket(id, EXECCOMMAND, body),
        signal,
        resolve,
        reject,
        onAbort: () => this.#abandon(reply),
        bodies: new ReplyParts(),
        heard: false,
        marker: undefined,
        written: false,
      };
      this.#replies.set(id, reply);
      if (this.#mode === 'marker') {
        reply.marker = this.#nextId();
        this.#replies.set(reply.marker, reply);
      }
      signal.addEventListener('abort', reply.onAbort, { once: true });
      this.#unwritten.push(reply);
      this.#flush();
    });
  }

  close(): Promise<void> {
    this.#end(new RconError('closed', 'The connection was closed'), false);
    return this.#closed;
  }

  #logIn(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => this.#end(signal.reason, false);
      this.#login = {
        id: this.#nextId(),
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #onConnect(): void {
    this.#connected = true;
    this.#socket.setNoDelay(true);
    // A server that vanished without closing the connection is noticed without a command.
    this.#socket.setKeepAlive(true, 15_000);
    const login = this.#login;
    if (login) this.#write(login.id, encodePacket(login.id, AUTH, this.#password));
  }

  #onData(chunk: Buffer): void {
    // Nothing may throw out of a socket listener: a failure ends the session instead. A bad size anywhere in the chunk
    // ends it before the chunk's packets are handled. A reply they completed would fail as `closed` all the same: the
    // core fails every command in flight when the drop is reported in the same tick, before a resolved reply reaches it.
    try {
      for (const packet of this.#reader.push(chunk)) {
        this.#receive(packet);
        if (this.#ended) return;
      }
    } catch (error) {
      const unexpected = () => new RconError('protocol', 'Could not handle what the server sent', { cause: error });
      this.#end(error instanceof RconError ? error : unexpected(), true);
    }
  }

  #onClose(error: Error | undefined): void {
    if (this.#ended) return;
    const where = address(this.#context.host, this.#context.port);
    const cause = error && { cause: error };
    if (!this.#connected) return this.#end(new RconError('refused', `Could not connect to ${where}`, cause), true);
    if (this.#login) {
      const message = `The server at ${where} closed the connection before answering the login`;
      return this.#end(new RconError('refused', message, cause), true);
    }
    const message = error ? `The connection to ${where} failed` : `The server at ${where} closed the connection`;
    this.#end(new RconError('closed', message, cause), true);
  }

  #receive({ id, type, body }: Packet): void {
    if (type === AUTH_RESPONSE && id === REJECTED) {
      return this.#end(new RconError('auth', 'The server rejected the password'), true);
    }
    if (id === this.#unanswered) this.#unanswered = undefined;
    const login = this.#login;
    if (login) {
      if (type !== AUTH_RESPONSE) return; // srcds sends an empty RESPONSE_VALUE first; Minecraft doesn't
      if (id !== login.id) return this.#end(new RconError('protocol', 'The server answered the login with an unknown id'), true);
      this.#login = undefined;
      // A reply is one packet in single and cs2 mode, however long. Only once the server answered the login as Source's:
      // before that, a packet too long means it isn't, as the reader says.
      if (this.#mode === 'single' || this.#mode === 'cs2') {
        this.#reader.allow(MAX_SINGLE_SIZE, `The server sent a reply over ${MAX_REPLY_BYTES} bytes`);
      }
      return login.resolve();
    }
    // A packet whose id no reply waits for is late output of an abandoned command, or srcds's second answer to a
    // marker: it is dropped.
    const reply = this.#replies.get(id);
    if (reply) {
      if (id === reply.marker) {
        if (this.#mode === 'marker' && !reply.heard) {
          return this.#end(answersLikeCs2(address(this.#context.host, this.#context.port)), true, FOR_GOOD);
        }
        this.#complete(reply);
      } else {
        reply.heard = true;
        if (this.#mode === 'cs2' && reply.marker !== undefined) {
          // CS2 sends a reply as one packet, but may send an earlier answer again first, with this id: the last packet
          // is the reply. What the one before it cost still counts against the limit.
          reply.bodies = new ReplyParts(reply.bodies.limit - reply.bodies.bytes().length - PACKET_COST);
        }
        if (!reply.bodies.add(body)) {
          const message = `The server sent a reply over ${MAX_REPLY_BYTES} bytes`;
          return this.#end(new RconError('protocol', message), true);
        }
        if (this.#mode === 'single') {
          this.#complete(reply);
        } else if (this.#mode === 'minecraft' && reply.marker === undefined) {
          if (body.length < MINECRAFT_BODY) this.#complete(reply);
          else this.#sendMarker(reply);
        } else if (this.#mode === 'cs2' && reply.marker === undefined) {
          this.#sendMarker(reply);
        }
      }
    }
    this.#flush();
  }

  /**
   * Minecraft mode: a body of 4,096 bytes or more may or may not be the last, so the login is sent again. Minecraft
   * answers it after the rest of the command's output, and that answer ends the reply. In cs2 mode the empty packet
   * follows every command, once its first answer came: CS2 answers it in a later frame, after all it sends with the
   * command's id. An earlier answer that CS2 sends again after another client disconnected comes with either id: with
   * the command's, ahead of the command's own answer, which replaces it; or as the first packet with the empty
   * packet's, which ends the reply all the same.
   */
  #sendMarker(reply: Reply): void {
    // The command's first answer just arrived, so the wire is free.
    const marker = this.#nextId();
    reply.marker = marker;
    this.#replies.set(marker, reply);
    if (this.#mode === 'cs2') this.#write(marker, encodePacket(marker, RESPONSE_VALUE, EMPTY));
    else this.#write(marker, encodePacket(marker, AUTH, this.#password));
  }

  /**
   * Writes the commands waiting to be written: all of them in marker and single mode, one in minecraft and cs2 mode if
   * the wire is free.
   */
  #flush(): void {
    while (!this.#ended && this.#unanswered === undefined && this.#unwritten.length > 0) {
      const reply = this.#unwritten.shift()!;
      reply.written = true;
      if (reply.marker === undefined) {
        this.#write(reply.id, reply.packet);
      } else {
        this.#write(reply.id, Buffer.concat([reply.packet, encodePacket(reply.marker, RESPONSE_VALUE, EMPTY)]));
      }
    }
  }

  /** In minecraft and cs2 mode the wire is then busy until the packet with `id` is answered. */
  #write(id: number, data: Buffer): void {
    if (this.#mode === 'minecraft' || this.#mode === 'cs2') this.#unanswered = id;
    this.#socket.write(data);
  }

  #complete(reply: Reply): void {
    let text: string;
    try {
      text = reply.bodies.decode(this.#context.encoding);
    } catch (error) {
      return this.#end(error, true); // the reply is still waiting, so it fails with the others
    }
    this.#forget(reply);
    reply.resolve(text);
  }

  /** The command timed out or was cancelled. Its late output is dropped by its id. */
  #abandon(reply: Reply): void {
    const waiting = !reply.written;
    this.#forget(reply);
    reply.reject(reply.signal.reason);
    if (waiting && this.#unanswered !== undefined) {
      // Minecraft or cs2 mode: it waited behind an earlier abandoned command whose answer still hasn't come, and every
      // later command would wait the same way. The session is reset instead; nothing is sent twice.
      this.#end(new RconError('timeout', 'The server stopped answering'), true);
    }
  }

  #forget(reply: Reply): void {
    this.#replies.delete(reply.id);
    if (reply.marker !== undefined) this.#replies.delete(reply.marker);
    const index = this.#unwritten.indexOf(reply);
    if (index !== -1) this.#unwritten.splice(index, 1);
    reply.signal.removeEventListener('abort', reply.onAbort);
  }

  /** A fresh id that no packet still expected uses. */
  #nextId(): number {
    do this.#lastId = nextId(this.#lastId);
    while (this.#replies.has(this.#lastId) || this.#lastId === this.#unanswered || this.#lastId === this.#login?.id);
    return this.#lastId;
  }

  /**
   * Ends the session, once: closes the socket, then fails the login, or reports the drop (if `report`, with `options`
   * for drop()) and fails every command. The drop is reported first, so the core sends nothing more here, even for a
   * rejected password.
   */
  #end(error: unknown, report: boolean, options?: DropOptions): void {
    if (this.#ended) return;
    this.#ended = { error };
    this.#socket.destroy();
    const login = this.#login;
    if (login) {
      this.#login = undefined;
      return login.reject(error);
    }
    if (report) this.#context.drop(error as RconError, options);
    for (const reply of new Set([...this.#replies.values(), ...this.#unwritten])) {
      this.#forget(reply);
      reply.reject(error);
    }
  }
}

/**
 * Marker mode: a packet with a command's marker id came before any with the command's own id, whatever its body.
 * srcds and Project Zomboid answer every command with its own id first, and TCP keeps the order; srcds sends an empty
 * packet for a command that prints nothing, alone and in a burst (the css section of FINDINGS.md, 2026-12-09).
 * Counter-Strike 2 instead answers every packet of one server frame with the id of the frame's last, so a command's
 * output, even an empty one, comes with a later marker's id (scripts/verify-servers/FINDINGS.md). Its replies would
 * come back empty, someone else's or not at all, so the session ends, and logging in again can't help.
 */
function answersLikeCs2(where: string): RconError {
  return new RconError(
    'protocol',
    `The server at ${where} answered a command with the id of the empty packet sent after it, as Counter-Strike 2 ` +
      "does, so marker mode can't tell its replies apart: for CS2, use game: 'cs2', or source({ mode: 'cs2' })",
  );
}
