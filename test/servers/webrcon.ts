import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

// A simulated Rust WebRCON server, on the `ws` package: an independent WebSocket implementation, so the client's own
// is tested against someone else's reading of RFC 6455. Rust's server is closed source; this one copies what a real
// Rust server (2637, December 2026) did (scripts/verify-servers/FINDINGS.md):
//
// - The client connects to `ws://host:port/<password>`, the password URL-encoded. Assumed: the server decodes the path
//   before comparing it, as websocket-sharp's WebSocketServer does (HttpUtility.UrlDecode when the path holds `%` or
//   `+`).
// - A wrong password: Rust closes the connection without a byte (`reject: 'hang-up'`). By default this server answers
//   with HTTP 401 instead (the plan's choice); `reject: 'close-frame'` answers as gorcon/websocket reports older Rust
//   did: the 4 bytes of a WebSocket close frame with code 1000 (`88 02 03 E8`) where the HTTP status line belongs.
// - Commands arrive as `{ Identifier, Message, Name }` text messages. A connection's commands run one after another,
//   in the order they arrived: a command's `delay` holds the ones behind it too. A command answers with as many
//   messages as its reply has, each `{ Identifier, Message, Type: 'Generic', Stacktrace: '' }` with the command's
//   Identifier, and none for an empty list, as Rust does for a command it doesn't know.
// - What the server sends on its own (chat, log lines) carries Identifier 0 or -1 (`broadcast`).

/** How long a command takes: milliseconds, or a promise that holds its answer until it settles. */
export type Delay = number | Promise<unknown>;

/** A command's answer: one message, or a list of messages. */
export type Reply = string | readonly string[];

/** How the server turns down a wrong password. */
export type Rejection = 401 | 403 | 'close-frame' | 'hang-up';

export interface WebRconServerOptions {
  /** The RCon password. */
  readonly password: string;
  /** The address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  /**
   * What a command answers: one message, or each message of a list in turn (none for an empty one). Default:
   * `ran <command>`.
   */
  readonly reply?: (command: string) => Reply;
  /** How long a command takes before it answers, holding the commands behind it. Default 0. */
  readonly delay?: (command: string) => Delay;
  /** How a wrong password is turned down: HTTP 401 (default), 403, a close frame, or Rust's close (see above). */
  readonly reject?: Rejection;
}

/** A command as the server received it. */
export interface ReceivedCommand {
  readonly identifier: unknown;
  readonly message: unknown;
  readonly name: unknown;
}

/** A simulated Rust WebRCON server, for the tests. Not part of the package. */
export class WebRconServer {
  /** The RCon password. Changing it affects the next connections. */
  password: string;
  reply: (command: string) => Reply;
  delay: (command: string) => Delay;
  reject: Rejection;
  /** False leaves upgrade requests unanswered, as a server that hangs during the handshake. */
  answering = true;
  /** Every command the server ran, in order; a command counts once it starts, before its delay. */
  readonly executed: string[] = [];
  /** Every command message, in arrival order, as parsed. */
  readonly received: ReceivedCommand[] = [];
  /** The Identifier of every message sent in answer to a command, in the order they went out. */
  readonly answered: unknown[] = [];
  /** Every connection attempt, with whether its password was right. */
  readonly logins: { readonly accepted: boolean }[] = [];
  /** Every close frame a client sent, by its code. */
  readonly closeCodes: number[] = [];
  readonly #http: Server;
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<WebSocket>();
  /** Sockets still in the handshake, also those left unanswered. */
  readonly #pending = new Set<Duplex>();

  private constructor(options: WebRconServerOptions) {
    this.password = options.password;
    this.reply = options.reply ?? ((command) => `ran ${command}`);
    this.delay = options.delay ?? (() => 0);
    this.reject = options.reject ?? 401;
    this.#wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    this.#http = createServer((_request, response) => response.writeHead(426).end());
    this.#http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) =>
      this.#upgrade(request, socket, head),
    );
  }

  static async start(options: WebRconServerOptions): Promise<WebRconServer> {
    const server = new WebRconServer(options);
    await new Promise<void>((resolve) => server.#http.listen(0, options.host ?? '127.0.0.1', resolve));
    return server;
  }

  get port(): number {
    return (this.#http.address() as AddressInfo).port;
  }

  /** How many clients are connected. */
  get clients(): number {
    return this.#clients.size;
  }

  /** How many connections are still in the handshake, also those left unanswered. */
  get pending(): number {
    return this.#pending.size;
  }

  /** Sends what the server says on its own, such as chat, to every client. */
  broadcast(message: string, options: { type?: unknown; identifier?: number } = {}): void {
    const { type = 'Chat', identifier = -1 } = options;
    this.inject(JSON.stringify({ Identifier: identifier, Message: message, Type: type, Stacktrace: '' }));
  }

  /** Sends `data` to every client as it is: a string as a text message, a Buffer as a binary one. */
  inject(data: string | Buffer): void {
    for (const client of this.#clients) client.send(data, { binary: Buffer.isBuffer(data) });
  }

  /** Ends every connection: with a close frame and `code`, or, with `'tcp'`, by dropping the TCP connection. */
  disconnect(how: number | 'tcp' = 1000): void {
    for (const client of this.#clients) {
      if (how === 'tcp') client.terminate();
      else client.close(how);
    }
  }

  async close(): Promise<void> {
    for (const client of this.#clients) client.terminate();
    for (const socket of this.#pending) socket.destroy();
    this.#wss.close();
    await new Promise<void>((resolve) => this.#http.close(() => resolve()));
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => {}); // a client that went away is not a test failure
    this.#pending.add(socket);
    socket.once('close', () => this.#pending.delete(socket));
    if (!this.answering) {
      // Reads on, so the client's end of the connection is seen; node:http keeps its sockets half-open, so this one
      // then ends its own.
      socket.once('end', () => socket.end());
      socket.resume();
      return;
    }
    let password: string;
    try {
      password = decodeURIComponent((request.url ?? '/').slice(1));
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accepted = password === this.password;
    this.logins.push({ accepted });
    if (!accepted) {
      if (this.reject === 'hang-up') socket.end();
      else if (this.reject === 'close-frame') socket.end(Buffer.of(0x88, 0x02, 0x03, 0xe8));
      else socket.end(`HTTP/1.1 ${this.reject} Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    this.#wss.handleUpgrade(request, socket, head, (client) => {
      this.#pending.delete(socket);
      this.#connected(client);
    });
  }

  #connected(client: WebSocket): void {
    this.#clients.add(client);
    /** The connection's commands, run one after another. */
    let queue: Promise<void> = Promise.resolve();
    client.on('close', (code) => {
      this.#clients.delete(client);
      this.closeCodes.push(code);
    });
    client.on('error', () => {});
    client.on('message', (data, binary) => {
      if (binary) return;
      let command: { Identifier?: unknown; Message?: unknown; Name?: unknown };
      try {
        command = JSON.parse(data.toString()) as typeof command;
      } catch {
        return; // assumed: Rust ignores what it can't parse
      }
      this.received.push({ identifier: command.Identifier, message: command.Message, name: command.Name });
      const { Identifier: identifier } = command;
      const text = String(command.Message);
      queue = queue.then(() => this.#run(client, identifier, text));
    });
  }

  async #run(client: WebSocket, identifier: unknown, command: string): Promise<void> {
    if (client.readyState !== WebSocket.OPEN) return;
    this.executed.push(command);
    const delay = this.delay(command);
    if (typeof delay === 'number') {
      if (delay === Infinity) return new Promise(() => {}); // holds the commands behind it for good
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    } else {
      await delay;
    }
    if (client.readyState !== WebSocket.OPEN) return;
    const reply = this.reply(command);
    for (const message of typeof reply === 'string' ? [reply] : reply) {
      this.answered.push(identifier);
      client.send(JSON.stringify({ Identifier: identifier, Message: message, Type: 'Generic', Stacktrace: '' }));
    }
  }
}

/**
 * What a real Rust server (2637) answered to a few commands over WebRCON, message by message: each line a command
 * logs while it runs comes first, and its return value last, empty when it returns nothing. A command Rust doesn't
 * know, and an empty one, get no message at all. Anything else answers `ran <command>`, as by default.
 */
export function rustReply(command: string): Reply {
  const words = command.trim().split(/\s+/);
  switch (words[0]) {
    case '':
    case 'no.such.command':
      return [];
    case 'echo':
      return [words.slice(1).join(' '), ''];
    case 'server.save':
      return [
        'Invalidate Network Cache took 0.00 seconds',
        'Saved 995 ents, cache(0.01), write(0.01), disk(0.00), navmesh(0.02).',
        'Saving complete',
        '',
      ];
    case 'say':
      return [''];
    case 'rcon.web':
      return ['rcon.web: "True"'];
    default:
      return `ran ${command}`;
  }
}
