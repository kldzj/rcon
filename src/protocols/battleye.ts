/**
 * The BattlEye RCon protocol (UDP), used by Arma 2, Arma 3, DayZ and Arma Reforger.
 *
 * Every fact below is from BattlEye's "BattlEye RCon Protocol Specification v2"
 * (https://www.battleye.com/downloads/BERConProtocol.txt, fetched 2026-12-08); line numbers are that file's.
 *
 * - Every packet, both ways, is `B`, `E`, a 4-byte CRC-32 of the bytes after it, 0xFF, then the payload (lines 11–15).
 *   The text doesn't say the CRC's byte order: it is little-endian, and covers the 0xFF, as in berconpy
 *   (github.com/thegamecracks/berconpy, src/berconpy/protocol/packet.py).
 * - Login (lines 23–35): `0x00 <password>`. The server answers `0x00 0x01` when it accepts the password and `0x00 0x00`
 *   when not; a server without a password has RCon off and doesn't answer at all.
 * - Commands (lines 38–52): `0x01 <sequence number> <command>`, the sequence number a byte, starting at 0. The answer
 *   is `0x01 <sequence number>`, then the reply or nothing. A reply too long for one packet comes in several, each
 *   with `0x00 <count> <index>` before its part, the index counting from 0.
 * - The server logs out a client that sent no command packet for 45 seconds; an empty command keeps the login (lines
 *   54–57).
 * - Server messages (lines 60–73): `0x02 <sequence number> <text>`, which the client acknowledges with
 *   `0x02 <sequence number>`. The server tries 5 times within 10 seconds, then logs the client out.
 * - The text calls commands, replies and messages ASCII strings without a NUL. They go in the connection's encoding.
 *
 * What the text doesn't say, a real server showed: BattlEye 1.220 on Arma Reforger 1.9.0.42, December 2026
 * (scripts/verify-servers/FINDINGS.md).
 * - It runs and answers a command, an empty one too, only when its sequence number is that of the last command it ran,
 *   which then runs again, or the next one; numbering starts afresh at each login, at 0. Any other command it drops
 *   without an answer, and so every one after a number it never got. So the module numbers commands strictly in order
 *   and never skips one. A keep-alive's retry takes the keep-alive's number: an empty command that BattlEye answers
 *   whether or not the one before reached it, so numbering stays in step after a lost keep-alive. A late answer may
 *   still come for that number, so it isn't used again until it did: the session starts afresh, with a new login,
 *   before the numbers come round to it.
 * - It drops a datagram over 1,400 bytes unread, so a command can be at most 1,391 bytes. It answers no login with a
 *   password over 32 bytes, and keeps only the first 32 bytes of its own RConPassword: a longer one works with those.
 * - It sends a reply over 1,024 bytes in parts of 1,024, one per server frame, and each with the sequence number of the
 *   last command it ran when the part goes out, a keep-alive too, not that of the command it answers; a new reply in
 *   parts replaces one still going out. So one command goes at a time, and nothing goes while it waits for its reply:
 *   a command or keep-alive behind a reply in parts would take, or cut off, its parts. For the same reason a command
 *   given up on, by its timeout or a cancel, ends the session: it may have run, and the parts of its reply would come
 *   with the next command's number. It fails, is never sent again, and the reconnect logs in from a socket of its
 *   own, a new client to BattlEye, which those parts never reach.
 * - Arma Reforger's own RCON, the `rcon` block of its server config, isn't this: it answers every command at once with
 *   nothing, runs only the next number, and sends the command's output later as messages. It greets every login with
 *   the message `Logged In! Client ID: #N`, which ends the connection with code `protocol`, saying so, without
 *   reconnecting: that can't help, and each login holds one of the block's client slots for 45 s. The greeting came
 *   within ~50 ms of the login's answer; whether it can come after the first command's answer, no run showed. So an
 *   empty reply waits for the session's first message, at most GREETING_WAIT after the login: BattlEye's own RCon
 *   sends every admin a notice of the login, `RCon admin #N (address:port) logged in`, which ends the wait at once.
 */
import { checkDelay } from '../connection';
import { RconError } from '../errors';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '../types';
import { crc32 } from './crc32';
import { address, ReplyParts } from './shared';
import { openUdp } from './udp';
import type { UdpLink } from './udp';

/** `B`, `E`, the CRC-32 and 0xFF. */
const HEADER = 7;
/** The packet types: a payload's first byte. */
const LOGIN = 0x00;
const COMMAND = 0x01;
const MESSAGE = 0x02;
/** Where a whole reply's text would start, this byte starts a part's header instead: `0x00 <count> <index>`. */
const PART = 0x00;
/** Sequence numbers are a byte. */
const SEQUENCES = 256;
/** Commands sent before their replies came: one, as a reply's parts carry the number of the last command run. */
const MAX_IN_FLIGHT = 1;
/**
 * The sequence numbers that must be free before the next command: those of the command in flight and of a keep-alive,
 * and one to spare. When one of them still waits for a late answer, the session ends, with a command in flight if it
 * must. With none in flight, it ends once one of twice as many does, so that it rarely must.
 */
const AHEAD = MAX_IN_FLIGHT + 2;
/** The longest datagram the server reads; it drops a longer one unread. */
const MAX_DATAGRAM = 1_400;
/** The most bytes of password the server answers a login with. */
const MAX_PASSWORD = 32;
/** The most bytes of command: the datagram less the header, the type and the sequence number. */
const MAX_COMMAND = MAX_DATAGRAM - HEADER - 2;
/** The server logs out a client that sent no command for this long (line 56). */
const SERVER_IDLE_LIMIT = 45_000;
/**
 * The longest the login waits for its answer, as GoldSrc's and Quake 3's probes do: well inside connectTimeout's
 * default 10 s, so that the hint for a server with RCon off, and the host's next address, get their turn.
 */
const LOGIN_TIMEOUT = 5_000;
/** How many of the server's latest message sequence numbers are remembered, to drop the repeats of a message. */
const REMEMBERED_MESSAGES = 64;
/**
 * The message that Arma Reforger's own rcon, the `rcon` block of its server config, sends after a login. BattlEye's
 * RCon sends nothing like it: its messages are chat, such as `(Global) Name: text`, and notices, such as
 * `RCon admin #4 (172.16.0.1:51798) logged in`.
 */
const REFORGER_GREETING = /^Logged In! Client ID: #\d+$/;
/**
 * The longest an empty reply waits after the login for the session's first message, which may be the greeting of
 * Reforger's rcon block. That came within ~50 ms of the login's answer (scripts/verify-servers/FINDINGS.md).
 */
const GREETING_WAIT = 500;

const EMPTY = Buffer.alloc(0);

export interface BattlEyeOptions {
  /**
   * Milliseconds without a command after which the module sends an empty one, a keep-alive: the server logs out a
   * client that sent no command for 45 s. At most 45 000. Default 30 000.
   */
  keepAliveInterval?: number;
  /**
   * Milliseconds to wait for the answer to a keep-alive, and to the login, which waits 5 000 at most. An unanswered
   * keep-alive gets one retry; when that goes unanswered too, the connection drops with code `timeout`, and
   * reconnects. Default 10 000.
   */
  keepAliveTimeout?: number;
}

/** What every connection made with one battleye() object uses. */
interface Settings {
  readonly keepAliveInterval: number;
  readonly keepAliveTimeout: number;
}

/**
 * The BattlEye RCon protocol (UDP). `connect({ protocol: 'battleye' })` uses the default options.
 *
 * Commands go one at a time, numbered in order, each matched to its reply by its sequence number; a reply in several
 * packets is joined by their index, in whatever order they arrive. What the server sends on its own arrives
 * as `message` events. A keep-alive keeps the login, and notices a server that stopped answering. A command whose
 * reply was lost fails with `timeout` and is never sent again: it may have run. It, or a command cancelled after it
 * went out, ends the session, which logs in again on a socket of its own: BattlEye could send what is left of its
 * reply with the next command's number. A command can be at most 1,391 bytes and the password 32, as BattlEye
 * answers nothing longer.
 */
export function battleye(options: BattlEyeOptions = {}): RconProtocol {
  if (typeof options !== 'object' || options === null) throw new TypeError('battleye() options must be an object');
  const { keepAliveInterval = 30_000, keepAliveTimeout = 10_000 } = options;
  checkDelay('keepAliveInterval', keepAliveInterval);
  if (keepAliveInterval > SERVER_IDLE_LIMIT) {
    const why = 'the server logs out a client that sent no command for 45 s';
    throw new RangeError(`keepAliveInterval can be at most ${SERVER_IDLE_LIMIT}: ${why}`);
  }
  checkDelay('keepAliveTimeout', keepAliveTimeout);
  const settings: Settings = { keepAliveInterval, keepAliveTimeout };
  return {
    name: 'battleye',
    checkPassword(password, encoding) {
      if (password === '') {
        throw new TypeError('A BattlEye RCon password cannot be empty: a server without one has RCon off');
      }
      if (password.includes('\0')) throw new TypeError('A BattlEye RCon password cannot contain a NUL character');
      if (Buffer.byteLength(password, encoding) > MAX_PASSWORD) {
        const why = 'BattlEye answers no login with a longer one, and keeps only the first 32 bytes of its RConPassword';
        throw new RangeError(`A BattlEye RCon password can be at most ${MAX_PASSWORD} bytes: ${why}`);
      }
    },
    checkCommand(command, encoding) {
      if (command.includes('\0')) throw new TypeError('A BattlEye RCon command cannot contain a NUL character');
      if (Buffer.byteLength(command, encoding) > MAX_COMMAND) {
        const why = `BattlEye drops a packet over ${MAX_DATAGRAM} bytes unanswered`;
        throw new RangeError(`A BattlEye RCon command can be at most ${MAX_COMMAND} bytes: ${why}`);
      }
    },
    open: (context, signal) => BattlEyeSession.open(context, signal, settings),
  };
}

/** A command, from send() until its reply is complete or it is abandoned. */
interface Command {
  readonly seq: number;
  readonly signal: AbortSignal;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  /**
   * A reply in parts, by index, once its first part arrived. They are at most 255 datagrams, so they stay within
   * MAX_REPLY_BYTES.
   */
  parts: (Buffer | undefined)[] | undefined;
  /** How many of its parts arrived. */
  received: number;
}

/** One part of a reply in several packets. */
interface Part {
  readonly count: number;
  readonly index: number;
  readonly data: Buffer;
}

/** A keep-alive out, or its retry, waiting for an answer. */
interface Check {
  readonly timer: NodeJS.Timeout;
  /** The keep-alive's sequence number, which its retry takes too. */
  readonly seq: number;
  /** How many keep-alives went: 2 once the retry did. */
  readonly sent: number;
}

class BattlEyeSession implements ProtocolSession {
  readonly maxInFlight = MAX_IN_FLIGHT;
  readonly #context: ProtocolContext;
  readonly #link: UdpLink;
  readonly #settings: Settings;
  readonly #where: string;
  /** The commands waiting for their reply, by sequence number. */
  readonly #commands = new Map<number, Command>();
  /**
   * For the sequence numbers of keep-alives given up on, how many answers may still come. Such an answer must not be
   * taken for a command's: so none of them is used again until all of those came. Before the numbers come round to
   * one, the session ends, and the reconnect starts afresh on a socket of its own. A command given up on ends the
   * session at once (#abandon).
   */
  readonly #awaited = new Map<number, number>();
  /** The next sequence number: they go strictly in order, as the server runs a command only after the one before. */
  #nextSeq = 0;
  /** The sequence numbers of the server's latest messages, oldest first. */
  readonly #seen: number[] = [];
  /** Fires once no command went out for keepAliveInterval. */
  readonly #idle: NodeJS.Timeout;
  #check: Check | undefined;
  /**
   * Until the session's first message, a reply with text, or GREETING_WAIT after the login: the commands whose reply
   * came empty, each with the listener on its signal, which wait to resolve. So the greeting of Reforger's rcon block,
   * which answers every command with nothing, ends the session before any of them resolves ''.
   */
  #greeting: { readonly timer: NodeJS.Timeout; readonly held: Map<Command, () => void> } | undefined;
  /** Set once the session is over, with the error that ended it. */
  #ended: { readonly error: unknown } | undefined;
  #closed: Promise<void> | undefined;

  /** Finds an address that accepts the login. Rejects with an RconError, or with `signal.reason` once it aborts. */
  static async open(context: ProtocolContext, signal: AbortSignal, settings: Settings): Promise<ProtocolSession> {
    signal.throwIfAborted();
    const where = address(context.host, context.port);
    const password = Buffer.from(context.password, context.encoding);
    const probe = (link: UdpLink, probeSignal: AbortSignal) => logIn(link, probeSignal, password, settings, where);
    const link = await openUdp(context.host, context.port, probe, signal);
    if (signal.aborted) {
      void link.close();
      throw signal.reason;
    }
    return new BattlEyeSession(context, link, settings, where);
  }

  private constructor(context: ProtocolContext, link: UdpLink, settings: Settings, where: string) {
    this.#context = context;
    this.#link = link;
    this.#settings = settings;
    this.#where = where;
    this.#idle = setTimeout(() => {
      this.#idle.refresh(); // again after another interval, whether a keep-alive goes now or one is out already
      this.#startCheck();
    }, settings.keepAliveInterval);
    this.#greeting = { timer: setTimeout(() => this.#greeted(), GREETING_WAIT), held: new Map() };
    link.on('packet', (data) => this.#onPacket(data));
    link.on('unreachable', () => this.#onUnreachable());
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended.error);
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const seq = this.#allocate();
      const entry: Command = {
        seq,
        signal,
        resolve,
        reject,
        onAbort: () => this.#abandon(entry),
        parts: undefined,
        received: 0,
      };
      this.#commands.set(seq, entry);
      signal.addEventListener('abort', entry.onAbort, { once: true });
      // checkCommand() checked its length against what a datagram carries; the system can allow less.
      this.#sendCommand(seq, Buffer.from(command, this.#context.encoding), (error) => this.#unsent(entry, error));
    });
  }

  close(): Promise<void> {
    this.#end(new RconError('closed', 'The connection was closed'), false);
    return this.#closed!;
  }

  /**
   * `0x01 <seq> <command>`: a command, or with an empty one a keep-alive. Either keeps the login. A failure to send it
   * goes to `onError`; without one the packet is lost, and the keep-alive's timeout handles that.
   */
  #sendCommand(seq: number, command: Buffer, onError?: (error: NodeJS.ErrnoException) => void): void {
    this.#link.send(encode(Buffer.concat([Buffer.of(COMMAND, seq), command])), onError);
    this.#idle.refresh();
  }

  /**
   * The next sequence number. Nothing waits on it: the session ends before the numbers come round to one that is taken
   * (#endIfBlocked), and the connection sends at most maxInFlight commands at once.
   */
  #allocate(): number {
    const seq = this.#nextSeq;
    if (this.#taken(seq)) {
      throw new Error('BattlEye: the next sequence number is taken, which #endIfBlocked should have prevented');
    }
    this.#nextSeq = (seq + 1) % SEQUENCES;
    return seq;
  }

  #taken(seq: number): boolean {
    return this.#commands.has(seq) || this.#check?.seq === seq || this.#awaited.has(seq);
  }

  /**
   * Ends the session once one of the next AHEAD sequence numbers, or twice as many with no command in flight, waits for
   * a late answer: one can't be skipped, as the server would drop every command after it. It runs in a microtask after
   * an answer, once the connection settled the command it concerns and before it sends another: so a command it
   * hasn't sent yet waits for the next session instead of failing with this one.
   */
  #endIfBlocked(): void {
    if (this.#ended) return;
    const reach = this.#commands.size === 0 ? 2 * AHEAD : AHEAD;
    for (let i = 0; i < reach; i++) {
      if (!this.#taken((this.#nextSeq + i) % SEQUENCES)) continue;
      const message =
        `The server at ${this.#where} never answered a command whose sequence number comes round again, ` +
        'and BattlEye runs commands only in order: the session starts afresh';
      return this.#end(new RconError('timeout', message), true);
    }
  }

  #onPacket(data: Buffer): void {
    if (this.#ended) return;
    // Nothing may throw out of a socket listener: a failure ends the session instead.
    try {
      const payload = decode(data, this.#where);
      if (payload?.[0] === COMMAND) this.#onAnswer(payload);
      else if (payload?.[0] === MESSAGE) this.#onMessage(payload);
      // A login answer now answers nothing; a packet type the protocol text doesn't name is left alone.
    } catch (error) {
      const unexpected = () => new RconError('protocol', 'Could not handle what the server sent', { cause: error });
      this.#end(error instanceof RconError ? error : unexpected(), true);
    }
    // An answer ends a check, whose keep-alives still unanswered are set aside.
    queueMicrotask(() => this.#endIfBlocked());
  }

  /** `0x01 <seq>`, then a whole reply, nothing, or a part's header and the part. */
  #onAnswer(payload: Buffer): void {
    if (payload.length < 2) throw malformed(this.#where);
    const seq = payload[1]!;
    const body = payload.subarray(2);
    const part = body[0] === PART ? readPart(body, this.#where) : undefined;
    const command = this.#commands.get(seq);
    // The server answered a command packet of this session: it is there, and still has the login. A whole answer to
    // no command is a keep-alive's, or a late one to a keep-alive given up on: all that was coming for it.
    this.#alive(command || part ? undefined : seq);
    if (!command) return;
    if (part) return this.#onPart(command, part);
    if (command.parts) {
      throw new RconError('protocol', `The server at ${this.#where} sent a reply both whole and in parts`);
    }
    this.#complete(command, [body]);
  }

  #onPart(command: Command, { count, index, data }: Part): void {
    if (!command.parts) {
      command.parts = new Array<Buffer | undefined>(count).fill(undefined);
    } else if (command.parts.length !== count) {
      const message = `The server at ${this.#where} sent parts of one reply that disagree on how many there are`;
      throw new RconError('protocol', message);
    }
    if (command.parts[index]) return; // a copy of a part that arrived already
    command.parts[index] = Buffer.from(data); // a copy, so the datagram's buffer isn't kept
    if (++command.received === count) this.#complete(command, command.parts as Buffer[]);
  }

  /** Joins the parts as bytes and decodes them once, so a character split between two parts stays whole. */
  #complete(command: Command, parts: Buffer[]): void {
    const reply = new ReplyParts();
    for (const part of parts) {
      if (!reply.add(part)) throw new RconError('protocol', `The server sent a reply over ${reply.limit} bytes`);
    }
    const text = reply.decode(this.#context.encoding);
    this.#forget(command);
    if (text === '' && this.#greeting) return this.#hold(command, this.#greeting.held);
    // Reforger's rcon block never answers with text.
    if (text !== '') this.#greeted();
    command.resolve(text);
  }

  /**
   * An empty reply before the session's first message: it resolves once the wait for the greeting is over. Its answer
   * came whole, so a timeout or cancel meanwhile only rejects it: nothing of it can reach the next command.
   */
  #hold(command: Command, held: Map<Command, () => void>): void {
    const onAbort = () => {
      held.delete(command);
      command.reject(command.signal.reason);
    };
    held.set(command, onAbort);
    command.signal.addEventListener('abort', onAbort, { once: true });
  }

  /** The wait for the greeting of Reforger's rcon block is over: the empty replies held resolve. */
  #greeted(): void {
    const greeting = this.#greeting;
    if (!greeting) return;
    this.#greeting = undefined;
    clearTimeout(greeting.timer);
    for (const [command, onAbort] of greeting.held) {
      command.signal.removeEventListener('abort', onAbort);
      command.resolve('');
    }
  }

  /** `0x02 <seq> <text>`: acknowledged every time, emitted once. */
  #onMessage(payload: Buffer): void {
    if (payload.length < 2) throw malformed(this.#where);
    const seq = payload[1]!;
    // The server sends a message again until it is acknowledged, and an acknowledgement can be lost too.
    this.#link.send(encode(Buffer.of(MESSAGE, seq)));
    if (this.#seen.includes(seq)) return;
    this.#seen.push(seq);
    if (this.#seen.length > REMEMBERED_MESSAGES) this.#seen.shift();
    const text = payload.toString(this.#context.encoding, 2);
    if (REFORGER_GREETING.test(text)) {
      // Logging in again can't help, and each login holds one of the block's client slots for 45 s.
      const error = new RconError(
        'protocol',
        `The server at ${this.#where} is Arma Reforger's own rcon, the rcon block of its server config, not BattlEye ` +
          'RCon: it answers every command with nothing and sends the output as messages. Use the RConPort set in ' +
          'battleye/BEServer_x64.cfg instead',
      );
      return this.#end(error, true, { reconnect: false });
    }
    this.#greeted();
    this.#context.message({ text });
  }

  /**
   * The command timed out or was cancelled, after it went out. It may still run, and BattlEye sends the parts of a
   * reply with the number of the last command it ran when each goes out: the next command's, which couldn't tell them
   * from its own. So the session ends, and the reconnect logs in from a socket of its own, a new client to BattlEye.
   * That happens once the connection is done with the abort, which can be closing the session, and before it sends
   * another command: so one it hasn't sent waits for the new session.
   */
  #abandon(command: Command): void {
    if (this.#commands.get(command.seq) !== command) return;
    this.#forget(command);
    const reason: unknown = command.signal.reason;
    command.reject(reason);
    const timedOut = reason instanceof RconError && reason.code === 'timeout';
    const what = timedOut ? 'got no reply in time' : 'was cancelled before its reply came';
    const message =
      `A command to ${this.#where} ${what}, and BattlEye could send its reply with the next command's number: ` +
      'the session starts afresh';
    queueMicrotask(() => this.#end(new RconError(timedOut ? 'timeout' : 'closed', message), true));
  }

  /**
   * The system wouldn't send the command, so it never reached the server: it fails, and the next command takes its
   * number. None took a number after it: nothing does while a command waits for its reply.
   */
  #unsent(command: Command, error: NodeJS.ErrnoException): void {
    if (this.#commands.get(command.seq) !== command) return;
    this.#forget(command);
    this.#nextSeq = command.seq;
    command.reject(unsent(error, 'command', this.#where));
  }

  #forget(command: Command): void {
    this.#commands.delete(command.seq);
    command.signal.removeEventListener('abort', command.onAbort);
  }

  /**
   * Sends a keep-alive, unless one is out, or a command waits for its reply: its parts would carry the keep-alive's
   * number. That command's answer, or its timeout, which ends the session, tells as much. No answer to the keep-alive
   * nor to its one retry, which takes its number, ends the session.
   */
  #startCheck(): void {
    if (this.#ended || this.#check || this.#commands.size > 0) return;
    this.#sendKeepAlive(this.#allocate(), 1);
  }

  #sendKeepAlive(seq: number, sent: number): void {
    this.#check = { seq, sent, timer: setTimeout(() => this.#onMissed(), this.#settings.keepAliveTimeout) };
    this.#sendCommand(seq, EMPTY);
  }

  #onMissed(): void {
    const check = this.#check;
    if (!check || this.#ended) return;
    if (check.sent === 1) return this.#sendKeepAlive(check.seq, 2);
    this.#end(new RconError('timeout', `The server at ${this.#where} stopped answering`), true);
  }

  /**
   * The server answered: the check, if one is on, is over, and its keep-alives not answered may still be. `seq` is the
   * number of a whole answer to no command: one of those that may still come for it, or the check's.
   */
  #alive(seq?: number): void {
    const check = this.#check;
    if (check) {
      clearTimeout(check.timer);
      this.#check = undefined;
      const own = seq === check.seq;
      this.#await(check.seq, own ? check.sent - 1 : check.sent);
      if (own) return;
    }
    if (seq !== undefined) this.#await(seq, -1);
  }

  /** Counts answers that may still come for `seq`, up or down; at none, the number is free. */
  #await(seq: number, change: number): void {
    const count = (this.#awaited.get(seq) ?? 0) + change;
    if (count > 0) this.#awaited.set(seq, count);
    else this.#awaited.delete(seq);
  }

  #onUnreachable(): void {
    if (this.#ended) return;
    // With a keep-alive out, it or a packet before it got an ICMP answer: no other answer comes.
    if (this.#check) return this.#end(new RconError('refused', `Nothing answers on ${this.#where}`), true);
    this.#startCheck();
  }

  /**
   * Ends the session, once: closes the socket, reports the drop (if `report`, with `options` for drop()), then fails
   * every command. The drop is reported first, so the connection sends nothing more on this session.
   */
  #end(error: unknown, report: boolean, options?: Parameters<ProtocolContext['drop']>[1]): void {
    if (this.#ended) return;
    this.#ended = { error };
    clearTimeout(this.#idle);
    clearTimeout(this.#check?.timer);
    this.#check = undefined;
    const greeting = this.#greeting;
    this.#greeting = undefined;
    clearTimeout(greeting?.timer);
    this.#closed = this.#link.close();
    if (report) this.#context.drop(error as RconError, options);
    for (const command of [...this.#commands.values()]) {
      this.#forget(command);
      command.reject(error);
    }
    for (const [command, onAbort] of greeting?.held ?? []) {
      command.signal.removeEventListener('abort', onAbort);
      command.reject(error);
    }
  }
}

/**
 * The login, as openUdp's probe: sends the password, and resolves once the server accepts it. Rejects with code `auth`
 * when it doesn't, `timeout` without an answer within keepAliveTimeout or LOGIN_TIMEOUT, whichever is less, `protocol`
 * for an answer that isn't BattlEye's, `refused` when the system won't send the login, or with `signal.reason` as soon
 * as `signal` aborts. The login isn't sent again: the server may have turned it down, and its answer been lost.
 * Reconnecting tries again, after a pause.
 */
function logIn(link: UdpLink, signal: AbortSignal, password: Buffer, settings: Settings, where: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const wait = Math.min(settings.keepAliveTimeout, LOGIN_TIMEOUT);
    let settled = false;
    const done = (failure?: { readonly error: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      link.off('packet', onPacket);
      if (failure) reject(failure.error);
      else resolve();
    };
    const onAbort = () => done({ error: signal.reason });
    const onPacket = (data: Buffer) => {
      // Nothing may throw out of a socket listener: a failure rejects instead.
      try {
        const payload = decode(data, where);
        // Damaged on the way, or not the login's answer: a message waits for the login, as the server sends it again.
        if (payload?.[0] !== LOGIN) return;
        if (payload[1] === 1) return done();
        if (payload[1] === 0) return done({ error: new RconError('auth', 'The server rejected the password') });
        throw malformed(where);
      } catch (error) {
        done({ error });
      }
    };
    const message =
      `${where} did not answer the login within ${wait} ms; ` +
      'a BattlEye server has RCon off, and answers nothing, until it has a password';
    const timer = setTimeout(() => done({ error: new RconError('timeout', message) }), wait);
    signal.addEventListener('abort', onAbort, { once: true });
    link.on('packet', onPacket);
    link.send(encode(Buffer.concat([Buffer.of(LOGIN), password])), (error) => {
      done({ error: unsent(error, 'login', where) });
    });
  });
}

/**
 * What a packet the system wouldn't send fails with. A command longer than the system's datagrams, such as macOS's
 * 9,216 bytes by default (net.inet.udp.maxdgram), is a RangeError, as one longer than any datagram is. Anything else,
 * such as a firewall's EPERM, is code `refused`: the server can't be reached from here. So is a password too long for
 * the system, as the connection reports every failure to log in as an RconError.
 */
function unsent(error: NodeJS.ErrnoException, what: 'command' | 'login', where: string): Error {
  const tooLong = error.code === 'EMSGSIZE';
  if (tooLong && what === 'command') {
    return new RangeError('The command is too long for this system to send in one UDP datagram', { cause: error });
  }
  const why = tooLong ? 'the password is too long for this system to send in one UDP datagram' : error.code;
  return new RconError('refused', `Could not send the ${what} to ${where}: ${why ?? error.message}`, { cause: error });
}

/** `B`, `E`, the little-endian CRC-32 of 0xFF and the payload, 0xFF, then the payload. */
function encode(payload: Buffer): Buffer {
  const data = Buffer.allocUnsafe(HEADER + payload.length);
  data.write('BE', 0, 'latin1');
  data[6] = 0xff;
  payload.copy(data, HEADER);
  data.writeUInt32LE(crc32(data.subarray(6)), 2);
  return data;
}

/**
 * A packet's payload: what follows its header. Undefined for a packet whose CRC doesn't match, damaged on the way,
 * which is dropped. Throws an RconError with code `protocol` for a packet that isn't BattlEye's.
 */
function decode(data: Buffer, where: string): Buffer | undefined {
  if (data.length < HEADER || data[0] !== 0x42 || data[1] !== 0x45) throw notBattlEye(where);
  if (data.readUInt32LE(2) !== crc32(data.subarray(6))) return undefined;
  if (data[6] !== 0xff || data.length === HEADER) throw notBattlEye(where);
  return data.subarray(HEADER);
}

/** `0x00 <count> <index> <data>`, where the index counts from 0. */
function readPart(body: Buffer, where: string): Part {
  if (body.length < 3) throw malformed(where);
  const count = body[1]!;
  const index = body[2]!;
  if (index >= count) throw malformed(where);
  return { count, index, data: body.subarray(3) };
}

function notBattlEye(where: string): RconError {
  return new RconError('protocol', `The server at ${where} sent a packet that isn't BattlEye's`);
}

function malformed(where: string): RconError {
  return new RconError('protocol', `The server at ${where} sent a BattlEye packet the protocol doesn't allow`);
}
