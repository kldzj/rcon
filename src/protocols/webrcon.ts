/**
 * Rust's WebRCON: JSON text messages over a WebSocket, on the server's `rcon.port` with `rcon.web 1`.
 *
 * Rust's server is closed source, and Facepunch documents no protocol. What this module relies on, as a real Rust
 * server (2637, December 2026) did it (scripts/verify-servers/FINDINGS.md):
 * - The client connects to `ws://host:port/<password>`, the password URL-encoded. A server whose WebSocket code
 *   decodes the path, as websocket-sharp's does (HttpUtility.UrlDecode), reads it back exactly: encodeURIComponent
 *   escapes `+`, which that decoder would read as a space.
 * - A wrong password: Rust closes the connection without a byte. So it does for an address over its limits: past 5
 *   connections in 5 seconds, and for 300 seconds after 5 wrong passwords, the right one included. A proxy whose server
 *   behind it is down does the same, so openWebSocket() reports it as `refused`, saying when Rust does it; a later
 *   attempt can pass a limit, so reconnecting goes on as for a server that is down. gorcon/websocket
 *   (github.com/gorcon/websocket, websocket.go, Dial) reports older servers answering with a bare close frame,
 *   `88 02 03 E8`, which can't be taken for anything else: that is `auth`, and so HTTP 401 and 403.
 * - A command goes as `{ Identifier, Message, Name: 'WebRcon' }`, the Identifier a C# int to Rust. Each message it
 *   answers with is `{ Identifier, Message, Type, Stacktrace }` with the same Identifier: one per line the command logs
 *   while it runs, then its return value, empty if it has none; none at all for a command Rust doesn't know.
 * - Rust runs a connection's commands in order, and answers each before the next. So right after each command the
 *   client sends a marker, a command of its own with the next Identifier (MARKER): its answer ends the reply.
 * - What the server says on its own, such as chat and log lines, carries Identifier 0 or -1, and `Type` such as `Chat`
 *   or `Generic`; older servers sent `Type` as a number.
 *
 * Everything else is the WebSocket's: see websocket.ts.
 */
import { RconError } from '../errors';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '../types';
import { address, MAX_REPLY_BYTES, PACKET_COST } from './shared';
import { openWebSocket } from './websocket';
import type { WebSocketLink } from './websocket';

/** Rust reads an Identifier into a C# int. */
export const MAX_IDENTIFIER = 2_147_483_647;
/**
 * The command sent right after each command, with the next Identifier, so that its answer ends that command's reply.
 * It reads a setting that every server speaking WebRCON has on (`rcon.web`), so it changes nothing, logs nothing on
 * the server, and always answers, with one message.
 */
export const MARKER = 'rcon.web';
/** Once fewer identifiers than this are left, the session ends at its first moment with no command in flight. */
const RETIRE_MARGIN = 1 << 20;
/**
 * Commands sent before their replies came, each with its marker. Rust runs what arrives within a frame together, so a
 * burst stays small.
 */
const MAX_IN_FLIGHT = 32;
/**
 * How many identifiers of commands given up on (timed out or cancelled) are remembered, so that their late replies are
 * dropped instead of arriving as messages. A late reply comes out as a message only if this many more commands were
 * given up on before it arrived.
 */
export const REMEMBERED_ABANDONED = 1024;

/** Reserved for options to come: webrcon() takes none yet, and the types turn down any. */
export interface WebRconOptions {
  readonly [option: string]: never;
}

/** Where a session's identifiers end. Only the tests change them, through webrconWith(). */
export interface IdentifierLimits {
  /** The last identifier a session may use. */
  readonly last: number;
  /** From `last - retireMargin` on, the session ends at its first moment with no command in flight. */
  readonly retireMargin: number;
}

/**
 * Rust's WebRCON (WebSocket). `connect({ protocol: 'webrcon' })` uses it.
 *
 * Up to 32 commands are in flight at once, each matched to its reply by its Identifier. A reply is every message the
 * command answered with, joined by newlines, without the empty ones: `''` for a command that answered none. Each
 * command is followed by `rcon.web`, a marker whose answer ends its reply. What the server sends on its own arrives as
 * `message` events, with Rust's `Type` as `type`. The text is always UTF-8, whatever `encoding` says: a WebSocket's
 * text is.
 */
export function webrcon(options: WebRconOptions = {}): RconProtocol {
  if (typeof options !== 'object' || options === null) throw new TypeError('webrcon() options must be an object');
  return webrconWith({ last: MAX_IDENTIFIER, retireMargin: RETIRE_MARGIN });
}

/** webrcon() with other identifier limits. For the tests; not part of the package's exports. */
export function webrconWith(limits: IdentifierLimits): RconProtocol {
  return {
    name: 'webrcon',
    checkPassword(password) {
      try {
        encodeURIComponent(password);
      } catch {
        throw new TypeError('The password has a lone surrogate, which a URL cannot carry');
      }
    },
    open: (context, signal) => WebRconSession.open(context, signal, limits),
  };
}

/** A command, from send() until its marker answered or it was given up on. */
interface Command {
  /** Its Identifier, always odd; its marker's is the next one. */
  readonly id: number;
  /** The messages it answered with so far, without the empty ones. */
  readonly parts: string[];
  /** What they count against MAX_REPLY_BYTES: their UTF-8 bytes, and PACKET_COST each, also the empty ones. */
  cost: number;
  readonly signal: AbortSignal;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
}

/** A message from the server, as read from its JSON. */
interface Incoming {
  readonly identifier: number;
  readonly text: string;
  readonly type: string | undefined;
}

class WebRconSession implements ProtocolSession {
  readonly maxInFlight = MAX_IN_FLIGHT;
  readonly #context: ProtocolContext;
  readonly #link: WebSocketLink;
  readonly #limits: IdentifierLimits;
  readonly #where: string;
  /** The commands waiting for their marker's answer, by identifier. */
  readonly #commands = new Map<number, Command>();
  /** The identifiers of the latest commands given up on, oldest first: their late replies are dropped. */
  readonly #abandoned = new Set<number>();
  /**
   * The last identifier used, a marker's. They start at 1 and only grow, so no reply can be taken for another
   * command's: a command's are odd, its marker's the next even one.
   */
  #lastId = 0;
  /** Set once the session is over, with the error that ended it. */
  #ended: { readonly error: unknown } | undefined;
  #closed: Promise<void> | undefined;

  /** Connects; the handshake is the login. Rejects with an RconError, or with `signal.reason` once it aborts. */
  static async open(context: ProtocolContext, signal: AbortSignal, limits: IdentifierLimits): Promise<ProtocolSession> {
    signal.throwIfAborted();
    const path = `/${encodeURIComponent(context.password)}`;
    const link = await openWebSocket({ host: context.host, port: context.port, path, signal });
    if (signal.aborted) {
      void link.close();
      throw signal.reason;
    }
    return new WebRconSession(context, link, limits);
  }

  private constructor(context: ProtocolContext, link: WebSocketLink, limits: IdentifierLimits) {
    this.#context = context;
    this.#link = link;
    this.#limits = limits;
    this.#where = address(context.host, context.port);
    link.on('text', (text) => this.#onText(text));
    link.on('close', (_code, error) => {
      this.#end(error ?? new RconError('closed', `The connection to ${this.#where} closed`), true);
    });
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended.error);
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      if (this.#lastId + 2 > this.#limits.last) {
        // Rust can't read a larger Identifier. The reconnect starts again from 1 on a new WebSocket, where no late
        // reply to this one's commands can arrive. This session normally retired before this, at a moment with nothing
        // in flight (#retireIfIdle); what is in flight now fails with `closed`, as on any drop.
        const message = `The connection to ${this.#where} used every command identifier Rust reads; it starts afresh`;
        const error = new RconError('closed', message);
        this.#end(error, true);
        return reject(error);
      }
      const id = this.#lastId + 1;
      this.#lastId += 2;
      const entry: Command = { id, parts: [], cost: 0, signal, resolve, reject, onAbort: () => this.#abandon(entry) };
      this.#commands.set(id, entry);
      signal.addEventListener('abort', entry.onAbort, { once: true });
      this.#link.send(JSON.stringify({ Identifier: id, Message: command, Name: 'WebRcon' }));
      this.#link.send(JSON.stringify({ Identifier: id + 1, Message: MARKER, Name: 'WebRcon' }));
    });
  }

  close(): Promise<void> {
    this.#end(new RconError('closed', 'The connection was closed'), false);
    return this.#closed!;
  }

  #onText(text: string): void {
    if (this.#ended) return;
    let incoming: Incoming;
    try {
      incoming = parse(text, this.#where);
    } catch (error) {
      return this.#end(error, true);
    }
    const { identifier } = incoming;
    if (identifier > 0 && identifier <= this.#lastId && identifier % 2 === 0) {
      // A marker's answer: the command before it has said all it will. A late one, after the command was given up on,
      // is dropped, as is a further one; a marker's answer is never a message.
      const command = this.#commands.get(identifier - 1);
      if (!command) return;
      this.#forget(command);
      command.resolve(command.parts.join('\n'));
      return this.#retireIfIdle();
    }
    const command = this.#commands.get(identifier);
    if (command) {
      command.cost += Buffer.byteLength(incoming.text) + PACKET_COST;
      if (command.cost > MAX_REPLY_BYTES) {
        const message = `The server at ${this.#where} sent a reply over ${MAX_REPLY_BYTES} bytes`;
        return this.#end(new RconError('protocol', message), true);
      }
      if (incoming.text !== '') command.parts.push(incoming.text);
      return;
    }
    if (this.#abandoned.has(identifier)) return; // late output of a command given up on
    const { text: message, type } = incoming;
    this.#context.message(type === undefined ? { text: message } : { text: message, type });
  }

  /** The command timed out or was cancelled. Its identifier is remembered, so its late reply is dropped. */
  #abandon(command: Command): void {
    if (this.#commands.get(command.id) !== command) return;
    this.#forget(command);
    this.#abandoned.add(command.id);
    if (this.#abandoned.size > REMEMBERED_ABANDONED) this.#abandoned.delete(this.#abandoned.values().next().value!);
    command.reject(command.signal.reason);
    this.#retireIfIdle();
  }

  #forget(command: Command): void {
    this.#commands.delete(command.id);
    command.signal.removeEventListener('abort', command.onAbort);
  }

  /**
   * Near the end of the identifiers, ends the session once no command is in flight, so that the reconnect starts again
   * from 1 without failing a command. Checked on the next turn of the event loop: the connection settles a command in
   * microtasks, and one message can complete several commands, so until all of them ran it still counts them in
   * flight, and a drop now would fail them. By then it may have sent another command; then the next one to finish
   * checks again.
   */
  #retireIfIdle(): void {
    if (this.#lastId < this.#limits.last - this.#limits.retireMargin) return;
    setImmediate(() => {
      if (this.#ended || this.#commands.size > 0) return;
      const message = `The connection to ${this.#where} used the command identifiers Rust reads; it starts afresh`;
      this.#end(new RconError('closed', message), true);
    });
  }

  /**
   * Ends the session, once: closes the WebSocket, reports the drop (if `report`), then fails every command. The drop is
   * reported first, so the connection sends nothing more on this session.
   */
  #end(error: unknown, report: boolean): void {
    if (this.#ended) return;
    this.#ended = { error };
    this.#closed = this.#link.close();
    if (report) this.#context.drop(error as RconError);
    for (const command of [...this.#commands.values()]) {
      this.#forget(command);
      command.reject(error);
    }
  }
}

/**
 * Reads a WebRCON message: a JSON object with a whole-number Identifier and a Message that is a string (or null or
 * missing, for an empty one). Throws an RconError of code `protocol` for anything else; the text never goes into it,
 * as it could quote anything. Type is kept when it is a string or a number, and dropped otherwise.
 */
function parse(text: string, where: string): Incoming {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RconError('protocol', `The server at ${where} sent a message that isn't JSON`);
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw notWebRcon(where);
  const { Identifier: identifier, Message: message, Type: type } = data as Record<string, unknown>;
  if (typeof identifier !== 'number' || !Number.isInteger(identifier)) throw notWebRcon(where);
  if (typeof message !== 'string' && message !== null && message !== undefined) throw notWebRcon(where);
  return {
    identifier,
    text: message ?? '',
    type: typeof type === 'string' ? type : typeof type === 'number' ? String(type) : undefined,
  };
}

function notWebRcon(where: string): RconError {
  return new RconError('protocol', `The server at ${where} sent a message that isn't WebRCON's`);
}
