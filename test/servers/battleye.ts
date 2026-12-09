import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket } from 'node:dgram';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32 } from 'node:zlib';

// What this server copies from BattlEye's "BattlEye RCon Protocol Specification v2"
// (https://www.battleye.com/downloads/BERConProtocol.txt, fetched 2026-12-08); line numbers are that file's. BattlEye's
// server is closed source: where the text is silent, the comments below say what a real one did (BattlEye 1.220 on Arma
// Reforger 1.9.0.42, December 2026: scripts/verify-servers/FINDINGS.md), or what this server assumes.
//
// - Every packet, both ways, is `B`, `E`, a 4-byte CRC-32 of the bytes after it, 0xFF, then the payload (lines 11–15).
//   The text doesn't say the CRC's byte order: little-endian, as berconpy's client and server have it. The CRC here is
//   node:zlib's, an implementation independent of the client's. A packet whose CRC doesn't match is dropped (assumed).
// - Login (lines 23–35): `0x00 <password>` gets `0x00 0x01` when accepted and `0x00 0x00` when not. A server without a
//   password has RCon off and answers nothing. The real one answers no login with a password over 32 bytes, and keeps
//   only the first 32 bytes of its own: `maxPassword`. After a login it sent every logged-in client, the new one
//   included, the message `RCon admin #N (address:port) logged in`: `loginNotice`.
// - Commands (lines 38–52): `0x01 <sequence> <command>` gets `0x01 <sequence> <reply>`, or `0x01 <sequence>` alone for
//   a command that prints nothing. A reply longer than one packet goes out as several, each `0x01 <sequence> 0x00
//   <count> <index> <part>`. The real one answered nothing to a command from a client that isn't logged in, and sent
//   parts of 1,024 bytes (`partSize`). It runs and answers a command, an empty one too, only when its sequence number
//   is that of the last one it ran, which runs again, or the next; numbering starts afresh at each login, as if the
//   last were 255. Any other command it drops without an answer (`inOrder`). It drops a datagram over 1,400 bytes
//   unread (`maxDatagram`). It sends a reply's parts one per server frame, about 33 ms apart (`partInterval`), each
//   with the sequence number of the last command it ran when the part goes out, a keep-alive too, not that of the
//   command it answers; a new reply in parts replaces one still going out, whose other parts never come. Assumed: each
//   command runs on its own, so a slow one doesn't hold up the others and their answers can come in any order.
// - Keep-alive (lines 54–57): an empty command, which gets `0x01 <sequence>`. A client that sent no command packet for
//   45 seconds is logged out: `idleTimeout`.
// - Server messages (lines 60–73): `0x02 <sequence> <text>` to every logged-in client, each with its own sequence
//   numbers from 0; acknowledged with `0x02 <sequence>`. The server tries 5 times within 10 seconds, so every 2 seconds
//   (assumed), then logs the client out: `messageInterval`, `messageTries`.

const LOGIN = 0x00;
const COMMAND = 0x01;
const MESSAGE = 0x02;

/** `B`, `E`, the little-endian CRC-32 of 0xFF and the payload, 0xFF, then the payload. */
export function bePacket(payload: Buffer): Buffer {
  const body = Buffer.concat([Buffer.of(0xff), payload]);
  const header = Buffer.from('BE\0\0\0\0', 'latin1');
  header.writeUInt32LE(crc32(body), 2);
  return Buffer.concat([header, body]);
}

/** How long a command takes: milliseconds, or a promise that holds its answer until it settles. */
export type Delay = number | Promise<unknown>;

/** One datagram the server is about to send. */
export interface Outgoing {
  /** 1 for the server's first datagram, counting every datagram it sends. */
  readonly index: number;
  readonly kind: 'login' | 'reply' | 'message';
  /** The sequence number it carries; undefined for a login answer. */
  readonly seq: number | undefined;
  /** For a reply, the command it answers: `''` for a keep-alive. */
  readonly command: string | undefined;
  /** For a reply in several packets, this packet's index. */
  readonly part: number | undefined;
  /** For a message, its text. */
  readonly text: string | undefined;
  /** When it went, by performance.now(). */
  readonly at: number;
}

export type PacketMatch = (packet: Outgoing) => boolean;

/**
 * What happens to the first outgoing datagram that matches, once:
 * - `drop`: never sent;
 * - `delay`: sent `ms` later;
 * - `duplicate`: sent twice in a row.
 */
export type Fault =
  | { readonly kind: 'drop' }
  | { readonly kind: 'delay'; readonly ms: number }
  | { readonly kind: 'duplicate' };

export interface BattlEyeServerOptions {
  /** The RCon password; `''` is a server without one, whose RCon is off. */
  readonly password: string;
  /** The address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  /** The port to listen on. Default: any free one. */
  readonly port?: number;
  /** What a command answers. Default: `ran <command>`. */
  readonly reply?: (command: string) => string;
  /** How long a command takes before it answers. Default 0. */
  readonly delay?: (command: string) => Delay;
  /** The most bytes of reply in one packet; a longer reply goes out in parts. Default 1,024, the real one's. */
  readonly partSize?: number;
  /** Milliseconds between a reply's parts. Default 33, the real one's at 30 frames a second. */
  readonly partInterval?: number;
  /** The longest datagram the server reads; a longer one is dropped unread. Default 1,400, the real one's. */
  readonly maxDatagram?: number;
  /**
   * The most bytes of password: a login with a longer one gets no answer, and a longer `password` is cut to this.
   * Default 32, the real one's.
   */
  readonly maxPassword?: number;
  /**
   * True runs a command only when its sequence number is the last one run or the next, as the real server does, and
   * drops any other unanswered. False runs every command. Default true.
   */
  readonly inOrder?: boolean;
  /** Milliseconds without a command packet after which a client is logged out. Default 45 000, BattlEye's. */
  readonly idleTimeout?: number;
  /** Milliseconds between the tries of an unacknowledged message. Default 2 000. */
  readonly messageInterval?: number;
  /** How many times a message is sent before an unacknowledged client is logged out. Default 5, BattlEye's. */
  readonly messageTries?: number;
  /** How the server encodes text. Default `utf8`. */
  readonly encoding?: 'utf8' | 'latin1';
  /**
   * True sends every logged-in client, the new one included, the message `RCon admin #N (address:port) logged in`
   * after each login's answer, as the real one does. Default true.
   */
  readonly loginNotice?: boolean;
}

/** A command packet from a logged-in client, keep-alives included. */
export interface ReceivedCommand {
  readonly seq: number;
  /** `''` for a keep-alive. */
  readonly command: string;
  /** When it arrived, by performance.now(). */
  readonly at: number;
}

interface Client {
  readonly rinfo: RemoteInfo;
  readonly idle: NodeJS.Timeout;
  /** The sequence number of the last command run: 255 at the login, so that 0 is the next. */
  last: number;
  /** The reply going out in parts: the timer of its next part. */
  sending: NodeJS.Timeout | undefined;
  /** The sequence number of the next message to this client. */
  nextMessage: number;
  /** Messages sent and not acknowledged, by sequence number, with their retry timer. */
  readonly unacknowledged: Map<number, NodeJS.Timeout>;
}

interface FaultRule {
  readonly match: PacketMatch;
  readonly fault: Fault;
}

/** A simulated BattlEye RCon server, for the tests, with fault injection. Not part of the package. */
export class BattlEyeServer {
  /** The RCon password. Changing it affects the next logins. */
  password: string;
  reply: (command: string) => string;
  delay: (command: string) => Delay;
  partSize: number;
  readonly partInterval: number;
  readonly maxDatagram: number;
  readonly maxPassword: number;
  readonly inOrder: boolean;
  readonly idleTimeout: number;
  readonly messageInterval: number;
  readonly messageTries: number;
  readonly encoding: 'utf8' | 'latin1';
  /** The order in which a reply's parts go out, given their count. Default: in order. */
  partOrder: ((count: number) => number[]) | undefined;
  /** False drops every packet unread, as a server that hangs or vanished without an ICMP answer. */
  answering = true;
  /** False drops keep-alives unanswered, but still answers commands. */
  answersKeepAlives = true;
  /** Whether a login sends every logged-in client the message `RCon admin #N (address:port) logged in`. */
  loginNotice: boolean;
  /** How many of the next message acknowledgements to treat as lost, so that the message is sent again. */
  ignoreAcks = 0;
  /** How many of the next login packets to drop unanswered, as an address that drops packets does. */
  dropLogins = 0;
  /** How many login packets the server read, also those it dropped or left unanswered. */
  loginPackets = 0;
  /** Every command the server ran, in order; not the keep-alives. */
  readonly executed: string[] = [];
  /** Every command packet from a logged-in client, in arrival order, keep-alives included. */
  readonly commands: ReceivedCommand[] = [];
  /** Every login, in arrival order. */
  readonly logins: { readonly accepted: boolean }[] = [];
  /** The sequence numbers of every message acknowledgement from a logged-in client, in arrival order. */
  readonly acks: number[] = [];
  /** Every client logged out, and why. */
  readonly loggedOut: { readonly reason: 'idle' | 'unacknowledged' }[] = [];
  /** Every datagram the server sent, in order. */
  readonly sent: Outgoing[] = [];
  /** How many packets were dropped for a CRC that didn't match. */
  corrupt = 0;
  /** How many command packets came from a client that isn't logged in, and got no answer. */
  unauthorized = 0;
  /** The command packets dropped unanswered for a sequence number out of order, keep-alives included. */
  readonly outOfOrder: ReceivedCommand[] = [];
  /** The command packets lost on the way, by lose(): the server never read them. */
  readonly lost: ReceivedCommand[] = [];
  /** How many datagrams were dropped unread for being over maxDatagram. */
  oversize = 0;
  readonly #socket: Socket;
  /** The logged-in clients, by `address:port`. */
  readonly #clients = new Map<string, Client>();
  #faults: FaultRule[] = [];
  #losses: ((command: ReceivedCommand) => boolean)[] = [];
  readonly #closed = new AbortController();
  readonly #timers = new Set<NodeJS.Timeout>();
  #lastClient: RemoteInfo | undefined;
  /** The number of the next admin to log in, for the login notice. */
  #nextAdmin = 0;

  private constructor(socket: Socket, options: BattlEyeServerOptions) {
    this.#socket = socket;
    this.password = options.password;
    this.reply = options.reply ?? ((command) => `ran ${command}`);
    this.delay = options.delay ?? (() => 0);
    this.partSize = options.partSize ?? 1_024;
    this.partInterval = options.partInterval ?? 33;
    this.maxDatagram = options.maxDatagram ?? 1_400;
    this.maxPassword = options.maxPassword ?? 32;
    this.inOrder = options.inOrder ?? true;
    this.idleTimeout = options.idleTimeout ?? 45_000;
    this.messageInterval = options.messageInterval ?? 2_000;
    this.messageTries = options.messageTries ?? 5;
    this.encoding = options.encoding ?? 'utf8';
    this.loginNotice = options.loginNotice ?? true;
  }

  static async start(options: BattlEyeServerOptions): Promise<BattlEyeServer> {
    const host = options.host ?? '127.0.0.1';
    const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4');
    const server = new BattlEyeServer(socket, options);
    socket.on('error', () => {}); // an ICMP error for a client that went away is not a test failure
    socket.on('message', (data, rinfo) => server.#receive(data, rinfo));
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(options.port ?? 0, host, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    return server;
  }

  get port(): number {
    return this.#socket.address().port;
  }

  /** How many clients are logged in. */
  get clients(): number {
    return this.#clients.size;
  }

  /** The keep-alives among the command packets. */
  get keepAlives(): ReceivedCommand[] {
    return this.commands.filter((packet) => packet.command === '');
  }

  /** Sends `text` as a server message to every logged-in client, until each acknowledges it. */
  message(text: string): void {
    for (const client of this.#clients.values()) this.#sendMessage(client, text);
  }

  /** Sends raw bytes to the client that sent the last packet. */
  inject(data: Buffer): void {
    if (this.#lastClient) this.#socket.send(data, this.#lastClient.port, this.#lastClient.address);
  }

  /** Applies `fault` to the first outgoing datagram that matches, once. */
  fault(match: PacketMatch, fault: Fault): void {
    this.#faults.push({ match, fault });
  }

  /** Loses the first incoming command packet that matches, keep-alives included, once: the server never reads it. */
  lose(match: (command: ReceivedCommand) => boolean): void {
    this.#losses.push(match);
  }

  /** Closes the socket, once; a later call resolves at once. */
  async close(): Promise<void> {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();
    for (const timer of this.#timers) clearTimeout(timer);
    for (const client of this.#clients.values()) this.#forget(client);
    await new Promise<void>((resolve) => this.#socket.close(() => resolve()));
  }

  #receive(data: Buffer, rinfo: RemoteInfo): void {
    if (this.#closed.signal.aborted || !this.answering) return;
    this.#lastClient = rinfo;
    if (data.length > this.maxDatagram) {
      this.oversize++;
      return;
    }
    if (data.length < 8 || data.toString('latin1', 0, 2) !== 'BE' || data[6] !== 0xff) return; // not BattlEye's
    if (data.readUInt32LE(2) !== crc32(data.subarray(6))) {
      this.corrupt++;
      return;
    }
    const payload = data.subarray(7);
    const client = this.#clients.get(key(rinfo));
    switch (payload[0]) {
      case LOGIN:
        return this.#login(payload.subarray(1), rinfo);
      case COMMAND:
        if (payload.length < 2) return;
        if (!client) {
          this.unauthorized++;
          return;
        }
        void this.#command(client, payload[1]!, payload.subarray(2));
        return;
      case MESSAGE:
        if (payload.length < 2 || !client) return;
        return this.#acknowledged(client, payload[1]!);
    }
  }

  #login(password: Buffer, rinfo: RemoteInfo): void {
    this.loginPackets++;
    if (this.dropLogins > 0) {
      this.dropLogins--;
      return;
    }
    if (this.password === '') return; // RCon is off
    if (password.length > this.maxPassword) return;
    const own = Buffer.from(this.password, this.encoding).subarray(0, this.maxPassword);
    const accepted = password.equals(own);
    this.logins.push({ accepted });
    if (accepted) {
      const existing = this.#clients.get(key(rinfo));
      if (existing) this.#forget(existing);
      const client: Client = {
        rinfo,
        idle: setTimeout(() => this.#logOut(client, 'idle'), this.idleTimeout),
        last: 255,
        sending: undefined,
        nextMessage: 0,
        unacknowledged: new Map(),
      };
      this.#clients.set(key(rinfo), client);
    }
    this.#datagram(rinfo, Buffer.of(LOGIN, accepted ? 1 : 0), { kind: 'login' });
    if (accepted && this.loginNotice) {
      this.message(`RCon admin #${this.#nextAdmin++} (${rinfo.address}:${rinfo.port}) logged in`);
    }
  }

  async #command(client: Client, seq: number, bytes: Buffer): Promise<void> {
    const command = bytes.toString(this.encoding);
    const received = { seq, command, at: performance.now() };
    const loss = this.#losses.find((match) => match(received));
    if (loss) {
      this.#losses = this.#losses.filter((match) => match !== loss);
      this.lost.push(received);
      return;
    }
    client.idle.refresh();
    this.commands.push(received);
    if (this.inOrder && seq !== client.last && seq !== (client.last + 1) % 256) {
      this.outOfOrder.push(received);
      return;
    }
    client.last = seq;
    if (command === '') {
      const answer = Buffer.of(COMMAND, seq);
      if (this.answersKeepAlives) this.#datagram(client.rinfo, answer, { kind: 'reply', seq, command });
      return;
    }
    this.executed.push(command);
    const delay = this.delay(command);
    const closed = this.#closed.signal;
    try {
      if (typeof delay === 'number') {
        if (delay > 0) await sleep(delay, undefined, { signal: closed });
      } else {
        const closing = new Promise((_, reject) => closed.addEventListener('abort', reject, { once: true }));
        await Promise.race([delay, closing]);
      }
    } catch {
      return; // the server closed meanwhile
    }
    if (closed.aborted) return;
    const text = Buffer.from(this.reply(command), this.encoding);
    if (text.length <= this.partSize) {
      this.#datagram(client.rinfo, Buffer.concat([Buffer.of(COMMAND, seq), text]), { kind: 'reply', seq, command });
      return;
    }
    const count = Math.ceil(text.length / this.partSize);
    if (count > 255) throw new Error(`a reply of ${count} parts doesn't fit the one-byte count`);
    const order = this.partOrder?.(count) ?? [...Array(count).keys()];
    // A new reply in parts replaces one still going out.
    clearTimeout(client.sending);
    let next = 0;
    const sendPart = () => {
      if (this.#clients.get(key(client.rinfo)) !== client) return;
      const index = order[next++]!;
      const part = text.subarray(index * this.partSize, (index + 1) * this.partSize);
      // The number of the last command run, as the real one sends it: the command's own only until another runs.
      const label = client.last;
      const payload = Buffer.concat([Buffer.of(COMMAND, label, 0x00, count, index), part]);
      this.#datagram(client.rinfo, payload, { kind: 'reply', seq: label, command, part: index });
      client.sending = next < order.length ? setTimeout(sendPart, this.partInterval) : undefined;
    };
    sendPart();
  }

  #sendMessage(client: Client, text: string): void {
    const seq = client.nextMessage;
    client.nextMessage = (seq + 1) % 256;
    const payload = Buffer.concat([Buffer.of(MESSAGE, seq), Buffer.from(text, this.encoding)]);
    let tries = 0;
    const attempt = () => {
      if (this.#clients.get(key(client.rinfo)) !== client) return;
      if (tries === this.messageTries) return this.#logOut(client, 'unacknowledged');
      tries++;
      this.#datagram(client.rinfo, payload, { kind: 'message', seq, text });
      client.unacknowledged.set(seq, setTimeout(attempt, this.messageInterval));
    };
    clearTimeout(client.unacknowledged.get(seq)); // a message 256 before this one, never acknowledged
    attempt();
  }

  #acknowledged(client: Client, seq: number): void {
    this.acks.push(seq);
    if (this.ignoreAcks > 0) {
      this.ignoreAcks--;
      return;
    }
    clearTimeout(client.unacknowledged.get(seq));
    client.unacknowledged.delete(seq);
  }

  #logOut(client: Client, reason: 'idle' | 'unacknowledged'): void {
    if (this.#clients.get(key(client.rinfo)) !== client) return;
    this.loggedOut.push({ reason });
    this.#forget(client);
  }

  #forget(client: Client): void {
    clearTimeout(client.idle);
    clearTimeout(client.sending);
    for (const timer of client.unacknowledged.values()) clearTimeout(timer);
    client.unacknowledged.clear();
    if (this.#clients.get(key(client.rinfo)) === client) this.#clients.delete(key(client.rinfo));
  }

  /** Sends one datagram with BattlEye's header, through the faults. */
  #datagram(rinfo: RemoteInfo, payload: Buffer, packet: Pick<Outgoing, 'kind'> & Partial<Outgoing>): void {
    const outgoing: Outgoing = {
      index: this.sent.length + 1,
      kind: packet.kind,
      seq: packet.seq,
      command: packet.command,
      part: packet.part,
      text: packet.text,
      at: performance.now(),
    };
    this.sent.push(outgoing);
    const data = bePacket(payload);
    const rule = this.#faults.find((candidate) => candidate.match(outgoing));
    if (rule) this.#faults = this.#faults.filter((candidate) => candidate !== rule);
    const fault = rule?.fault;
    switch (fault?.kind) {
      case 'drop':
        break;
      case 'delay': {
        const timer = setTimeout(() => {
          this.#timers.delete(timer);
          this.#write(data, rinfo);
        }, fault.ms);
        this.#timers.add(timer);
        break;
      }
      case 'duplicate':
        this.#write(data, rinfo);
        this.#write(data, rinfo);
        break;
      default:
        this.#write(data, rinfo);
    }
  }

  #write(data: Buffer, rinfo: RemoteInfo): void {
    if (!this.#closed.signal.aborted) this.#socket.send(data, rinfo.port, rinfo.address);
  }
}

function key(rinfo: RemoteInfo): string {
  return `${rinfo.address}:${rinfo.port}`;
}
