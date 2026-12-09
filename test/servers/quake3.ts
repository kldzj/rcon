import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket } from 'node:dgram';
import { setTimeout as sleep } from 'node:timers/promises';

// What this server copies from ioquake3 (github.com/ioquake/ioq3 at 52088b9, 2026-11-04). File names are under code/.
//
// - SV_PacketEvent (server/sv_main.c): a packet starting with 0xFFFFFFFF goes to SV_ConnectionlessPacket, which reads
//   its first line with MSG_ReadStringLine (qcommon/msg.c) and splits it into words with Cmd_TokenizeString
//   (qcommon/cmd.c); the first word, in any case, picks the handler: `getinfo` → SVC_Info, `rcon` →
//   SVC_RemoteCommand. Packets are handled one at a time, in arrival order.
// - MSG_ReadStringLine: reads up to a NUL or a newline into `static char string[MAX_STRING_CHARS]` (1,024, in
//   qcommon/q_shared.h), so at most 1,023 bytes; the rest of a longer line is read and thrown away. It turns `%` and
//   every byte above 127 into `.`.
// - Cmd_TokenizeString: words are separated by bytes up to ' '; `"` starts a quoted word; `//` ends the line and `/*`
//   starts a comment.
// - SVC_RateLimit and SVC_RateLimitAddress (server/sv_main.c): see svcRateLimit() below. SVC_Info and
//   SVC_RemoteCommand first call SVC_RateLimitAddress(from, 10, 1000), one bucket per client IP (SVC_BucketForAddress
//   compares the address, not the port), and drop the packet without an answer when it says so. A new bucket starts
//   with `lastTime = now; burst = 0`. When a new address needs a bucket, SVC_BucketForAddress reclaims one that has
//   been idle for over `burst * period` (see svcReclaimable() below): the next packet from its address then gets a new
//   one, whose phase starts at that packet.
// - SVC_Info: also drops the packet when the server-wide `outboundLeakyBucket` (10 per 100 ms) is full, or when the
//   argument is over 128 characters; otherwise answers `\xFF\xFF\xFF\xFFinfoResponse\n<infostring>`, which echoes the
//   argument as `challenge`. Info_SetValueForKey (qcommon/q_shared.c) puts each new key in front, and skips an empty
//   value.
// - SVC_RemoteCommand: the password is Cmd_Argv(1), compared with strcmp. A wrong one, or a server without one, goes
//   through a server-wide `static leakyBucket_t bucket` (10 per 1,000 ms) and is dropped without an answer when it is
//   full. Then everything printed is redirected (Com_BeginRedirect, qcommon/common.c) into `sv_outputbuf[1024 - 16]`:
//   "No rconpassword set on the server.\n", "Bad rconpassword.\n", or what the command prints. The command is found by
//   walking the line: skip 4 characters, spaces, the password up to a space, spaces; it is run with
//   Cmd_ExecuteString.
// - Com_Printf with a redirect: a print that would take the buffer past 1,007 bytes flushes it first, then the print
//   is appended with Q_strcat, which cuts it to what fits. A print is formatted into `msg[MAXPRINTMSG]` (4,096) first.
//   Com_EndRedirect flushes once more, also when nothing was printed. A flush is SV_FlushRedirect:
//   NET_OutOfBandPrint (qcommon/net_chan.c) `\xFF\xFF\xFF\xFFprint\n<text>`, without a NUL. A full buffer is flushed
//   while the command still runs: a command that works between its prints, as `map` does while SV_SpawnServer
//   (server/sv_init.c) loads the map, sends its packets with pauses between them (see `flushPause`).
//   Com_BeginRedirect empties the buffer, so every rcon packet's output starts a packet of its own.
// - Cmd_Echo_f (qcommon/cmd.c): `echo a  b` prints Cmd_Args(), the words after the first joined by one space, and a
//   newline. Urban Terror 4.3's prints each word followed by a space, then a newline (see `echoEachWord`).

/** sv_outputbuf: SV_OUTPUTBUF_LENGTH, 1024 - 16. */
const OUTPUT_BUFFER = 1024 - 16;
/** The most bytes of text in one print packet: the output buffer less its NUL. */
export const SPLIT = OUTPUT_BUFFER - 1;
/** The most bytes of a line MSG_ReadStringLine keeps: MAX_STRING_CHARS less its NUL. */
export const MAX_LINE = 1024 - 1;
/** The most bytes of one print: Com_Printf's `msg[MAXPRINTMSG]` less its NUL. */
const MAX_PRINT = 4096 - 1;

export const BAD_PASSWORD = 'Bad rconpassword.\n';
export const NO_PASSWORD = 'No rconpassword set on the server.\n';

const OOB = Buffer.from([0xff, 0xff, 0xff, 0xff]);

/** leakyBucket_t (server/server.h): `burst` is how many packets it counts, `lastTime` in Sys_Milliseconds(). */
export interface LeakyBucket {
  burst: number;
  lastTime: number;
}

/**
 * SVC_RateLimit (server/sv_main.c), copied line by line, with `now` for Sys_Milliseconds(). Returns true when the
 * packet is dropped. A dropped packet isn't counted, but still moves `lastTime` on the same phase.
 */
export function svcRateLimit(bucket: LeakyBucket, burst: number, period: number, now: number): boolean {
  const interval = now - bucket.lastTime;
  const expired = Math.trunc(interval / period); // C's integer division
  const expiredRemainder = interval % period; // C's %, which keeps the dividend's sign, as JavaScript's does

  if (expired > bucket.burst || interval < 0) {
    bucket.burst = 0;
    bucket.lastTime = now;
  } else {
    bucket.burst -= expired;
    bucket.lastTime = now - expiredRemainder;
  }

  if (bucket.burst < burst) {
    bucket.burst++;
    return false;
  }
  return true;
}

/**
 * SVC_BucketForAddress's test for reclaiming a bucket (server/sv_main.c), with `now` for Sys_Milliseconds(): a bucket
 * in use (`lastTime > 0`) that has been idle for over `burst * period`, or whose clock went back. It runs when a new
 * address needs a bucket, with that caller's limit.
 */
export function svcReclaimable(bucket: LeakyBucket, burst: number, period: number, now: number): boolean {
  const interval = now - bucket.lastTime;
  return bucket.lastTime > 0 && (interval > burst * period || interval < 0);
}

/** Sys_Milliseconds(): whole milliseconds on a clock that never goes back. */
function milliseconds(): number {
  return Math.floor(performance.now());
}

/** One datagram the server is about to send. */
export interface Outgoing {
  /** 1 for the server's first datagram, counting every datagram it sends. */
  readonly index: number;
  readonly kind: 'print' | 'info';
  /** The text after `print\n` or `infoResponse\n`, decoded. */
  readonly text: string;
  /** The rcon command the packet answers, if any. */
  readonly command: string | undefined;
}

export type PacketMatch = (packet: Outgoing) => boolean;

/**
 * What happens to the first outgoing datagram that matches, once:
 * - `drop`: never sent;
 * - `delay`: sent `ms` later;
 * - `duplicate`: sent, and a copy follows right after or, with `after`, right after the next datagram that matches it;
 * - `reorder`: held back until the next datagram that matches `after` was sent.
 */
export type Fault =
  | { readonly kind: 'drop' }
  | { readonly kind: 'delay'; readonly ms: number }
  | { readonly kind: 'duplicate'; readonly after?: PacketMatch }
  | { readonly kind: 'reorder'; readonly after: PacketMatch };

/** The per-address limit: SVC_RateLimitAddress(from, burst, period). */
export interface RateLimit {
  readonly burst: number;
  readonly period: number;
}

/** ioquake3's: SVC_RateLimitAddress(from, 10, 1000). */
export const IOQUAKE3_RATE_LIMIT: RateLimit = { burst: 10, period: 1_000 };

/** How long a command takes: milliseconds, or a promise that holds its output until it settles. */
export type Delay = number | Promise<unknown>;

export interface Quake3ServerOptions {
  /** The rcon password (`rconpassword`); `''` is a server without one. */
  readonly password: string;
  /** The address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  /** The port to listen on. Default: any free one. */
  readonly port?: number;
  /** What a command prints, one Com_Printf per line. Default: `ran <command>\n`. `echo` is the server's own. */
  readonly reply?: (command: string) => string;
  /** How long a command takes. The server is single-threaded, as ioquake3 is: nothing else is handled meanwhile. */
  readonly delay?: (command: string) => Delay;
  /**
   * Milliseconds a command keeps working each time Com_Printf has flushed a full buffer, before it prints on, as `map`
   * does while it loads: its packets leave with that pause between them. Default 0.
   */
  readonly flushPause?: (command: string) => number;
  /** How the server encodes what it prints. Default `utf8`. */
  readonly encoding?: 'utf8' | 'latin1';
  /** The per-address limit. Default ioquake3's, 10 packets and one more every 1,000 ms. */
  readonly rateLimit?: RateLimit;
  /** A server-wide gap after each rcon packet, as Urban Terror and Enemy Territory have it (see Gap). Default none. */
  readonly gap?: Gap;
  /** What turns rcon down. Default ioquake3's, BAD_PASSWORD and NO_PASSWORD. */
  readonly rejections?: Rejections;
  /**
   * Cmd_Echo_f as Urban Terror 4.3 has it (github.com/Barbatos/ioq3-for-UrbanTerror-4, code/qcommon/cmd.c): each word
   * followed by a space, then a newline, so `echo a b` prints `a b \n`. Default false: ioquake3's `a b\n`.
   */
  readonly echoEachWord?: boolean;
}

/**
 * SVC_RemoteCommand's `static lasttime` in Urban Terror 4.3 (github.com/Barbatos/ioq3-for-UrbanTerror-4,
 * code/server/sv_main.c) and Enemy Territory 2.60b (github.com/id-Software/Enemy-Territory, src/server/sv_main.c): an
 * rcon packet handled less than `valid` ms (with the right password) or `invalid` ms (without) after the last one the
 * server took, from any address, is dropped unanswered. Urban Terror: 180 and 600; Enemy Territory: 500 and 500.
 */
export interface Gap {
  readonly valid: number;
  readonly invalid: number;
}

/** The answers that turn rcon down: to a wrong password, and from a server without one. */
export interface Rejections {
  readonly bad: string;
  readonly none: string;
}

/** A received connectionless packet: its first line as MSG_ReadStringLine reads it. */
export interface Received {
  readonly text: string;
  /** The datagram's length, header included. */
  readonly length: number;
  /** When it arrived, by performance.now(). */
  readonly at: number;
}

interface FaultRule {
  readonly match: PacketMatch;
  readonly fault: Fault;
}

interface Held {
  readonly after: PacketMatch;
  readonly data: Buffer;
  readonly rinfo: RemoteInfo;
  readonly outgoing: Outgoing;
}

/** A simulated ioquake3 server's connectionless side, for the tests, with fault injection. Not part of the package. */
export class Quake3Server {
  /** The rcon password. Changing it affects the next packets. */
  password: string;
  reply: (command: string) => string;
  delay: (command: string) => Delay;
  flushPause: (command: string) => number;
  readonly encoding: 'utf8' | 'latin1';
  /** The per-address limit, as the next packets see it. */
  rateLimit: RateLimit;
  readonly gap: Gap | undefined;
  readonly rejections: Rejections;
  readonly echoEachWord: boolean;
  /** Every rcon packet the gap dropped. */
  readonly gapDropped: Received[] = [];
  /** When the server last took an rcon packet, by milliseconds(). */
  #lastRcon = -Infinity;
  /** False drops every packet unread, as a server that hangs or vanished without an ICMP answer. */
  answering = true;
  /** False drops every rcon packet unanswered, but still answers getinfo. */
  answersRcon = true;
  /**
   * True reclaims this client's bucket whenever SVC_BucketForAddress could, as on a server where new addresses keep
   * needing one: once the client has been idle for over `burst * period`, its next packet gets a new bucket.
   */
  reclaimExpired = false;
  /** Every command the server ran, in order, including the client's login checks. */
  readonly executed: string[] = [];
  /** Every connectionless packet the server read, in arrival order, also those it dropped or hasn't handled yet. */
  readonly received: Received[] = [];
  /** Every datagram the server sent, in order. */
  readonly sent: Outgoing[] = [];
  /** Every line MSG_ReadStringLine cut short: ioquake3 runs what is left of it. */
  readonly violations: string[] = [];
  /** Every packet the per-address limit dropped, in the order they were handled. */
  readonly rateLimited: Received[] = [];
  /** How many rcon packets had a wrong password, or came while the server had none, and were answered. */
  failures = 0;
  /** Every datagram a `reorder` or `duplicate … after` fault held back, once it was sent. */
  readonly released: Outgoing[] = [];
  readonly #addressBuckets = new Map<string, LeakyBucket>();
  /** SVC_RemoteCommand's `static leakyBucket_t bucket` and SVC_Info's `outboundLeakyBucket`: zeroed globals. */
  readonly #badRconBucket: LeakyBucket = { burst: 0, lastTime: 0 };
  readonly #outboundBucket: LeakyBucket = { burst: 0, lastTime: 0 };
  readonly #socket: Socket;
  #faults: FaultRule[] = [];
  #held: Held[] = [];
  /** Packets are handled one after another, in arrival order. */
  #queue: Promise<void> = Promise.resolve();
  readonly #closed = new AbortController();
  readonly #timers = new Set<NodeJS.Timeout>();
  #lastClient: RemoteInfo | undefined;

  private constructor(socket: Socket, options: Quake3ServerOptions) {
    this.#socket = socket;
    this.password = options.password;
    this.reply = options.reply ?? ((command) => `ran ${command}\n`);
    this.delay = options.delay ?? (() => 0);
    this.flushPause = options.flushPause ?? (() => 0);
    this.encoding = options.encoding ?? 'utf8';
    this.rateLimit = options.rateLimit ?? IOQUAKE3_RATE_LIMIT;
    this.gap = options.gap;
    this.rejections = options.rejections ?? { bad: BAD_PASSWORD, none: NO_PASSWORD };
    this.echoEachWord = options.echoEachWord ?? false;
  }

  static async start(options: Quake3ServerOptions): Promise<Quake3Server> {
    const host = options.host ?? '127.0.0.1';
    const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4');
    const server = new Quake3Server(socket, options);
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

  /** The getinfo packets the server read. */
  get infoRequests(): Received[] {
    return this.received.filter((packet) => /^getinfo(\s|$)/i.test(packet.text));
  }

  /** The rcon packets the server read. */
  get rconPackets(): Received[] {
    return this.received.filter((packet) => /^rcon(\s|$)/i.test(packet.text));
  }

  /** Sends raw bytes to the client that sent the last packet, such as a packet that isn't Quake 3's. */
  inject(data: Buffer): void {
    if (this.#lastClient) this.#socket.send(data, this.#lastClient.port, this.#lastClient.address);
  }

  /** Sends a print packet with `text` to the client that sent the last packet, as if it were part of a reply. */
  injectPrint(text: string): void {
    this.inject(Buffer.concat([OOB, Buffer.from('print\n'), Buffer.from(text, this.encoding)]));
  }

  /** Applies `fault` to the first outgoing datagram that matches, once. */
  fault(match: PacketMatch, fault: Fault): void {
    this.#faults.push({ match, fault });
  }

  /** Closes the socket, once; a later call resolves at once. */
  async close(): Promise<void> {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();
    for (const timer of this.#timers) clearTimeout(timer);
    await new Promise<void>((resolve) => this.#socket.close(() => resolve()));
  }

  /** Records a packet as it arrives, and queues it: the server handles one packet at a time, in arrival order. */
  #receive(data: Buffer, rinfo: RemoteInfo): void {
    if (this.#closed.signal.aborted) return;
    this.#lastClient = rinfo;
    if (data.length < 4 || data.readInt32LE(0) !== -1) return; // a client's netchan packet; there are no clients
    const { line, cut } = readStringLine(data);
    if (cut) this.violations.push(`a line of more than ${MAX_LINE} bytes, cut to ${line}`);
    const packet = { text: line, length: data.length, at: performance.now() };
    this.received.push(packet);
    if (!this.answering) return;
    this.#queue = this.#queue.then(() => this.#handle(packet, rinfo)).catch(() => {});
  }

  /** SV_ConnectionlessPacket. */
  async #handle(packet: Received, rinfo: RemoteInfo): Promise<void> {
    if (this.#closed.signal.aborted) return;
    const words = tokenize(packet.text);
    const name = (words[0] ?? '').toLowerCase(); // Q_stricmp
    if (name === 'getinfo') return this.#info(packet, words, rinfo);
    if (name === 'rcon') return this.#rcon(packet, words, rinfo);
  }

  /** SVC_RateLimitAddress with this server's limit; records a dropped packet. */
  #rateLimited(packet: Received, rinfo: RemoteInfo): boolean {
    const now = milliseconds();
    const { burst, period } = this.rateLimit;
    let bucket = this.#addressBuckets.get(rinfo.address);
    if (bucket && this.reclaimExpired && svcReclaimable(bucket, burst, period, now)) bucket = undefined;
    if (!bucket) {
      bucket = { burst: 0, lastTime: now }; // SVC_BucketForAddress
      this.#addressBuckets.set(rinfo.address, bucket);
    }
    const dropped = svcRateLimit(bucket, burst, period, now);
    if (dropped) this.rateLimited.push(packet);
    return dropped;
  }

  /** SVC_Info. */
  #info(packet: Received, words: string[], rinfo: RemoteInfo): void {
    if (this.#rateLimited(packet, rinfo)) return;
    if (svcRateLimit(this.#outboundBucket, 10, 100, milliseconds())) return;
    const challenge = words[1] ?? '';
    if (challenge.length > 128) return;
    // Info_SetValueForKey puts each key in front, so the first one set, `challenge`, comes last; it skips an empty
    // value, and one with a backslash, a semicolon or a double quote.
    const info: [string, string][] = [
      ['g_needpass', '0'],
      ['pure', '0'],
      ['gametype', '0'],
      ['sv_maxclients', '8'],
      ['g_humanplayers', '0'],
      ['clients', '0'],
      ['mapname', 'q3dm17'],
      ['hostname', 'noname'],
      ['protocol', '68'],
      ['gamename', 'Quake3Arena'],
    ];
    if (challenge !== '' && !/[\\;"]/.test(challenge)) info.push(['challenge', challenge]);
    const text = info.map(([key, value]) => `\\${key}\\${value}`).join('');
    const data = Buffer.concat([OOB, Buffer.from(`infoResponse\n${text}`, 'latin1')]);
    this.#datagram(rinfo, data, { kind: 'info', text, command: undefined });
  }

  /** SVC_RemoteCommand. */
  async #rcon(packet: Received, words: string[], rinfo: RemoteInfo): Promise<void> {
    if (this.#rateLimited(packet, rinfo)) return;
    if (!this.answersRcon) return;
    const valid = this.password !== '' && (words[1] ?? '') === this.password;
    if (!valid) {
      if (svcRateLimit(this.#badRconBucket, 10, 1_000, milliseconds())) return;
    }
    if (this.gap) {
      const now = milliseconds();
      if (now - this.#lastRcon < (valid ? this.gap.valid : this.gap.invalid)) {
        this.gapDropped.push(packet);
        return;
      }
      this.#lastRcon = now;
    }
    if (!valid) this.failures++;

    const command = commandAfterPassword(packet.text);
    const redirect = new Redirect(this.encoding, (text) => {
      const data = Buffer.concat([OOB, Buffer.from('print\n'), text]);
      this.#datagram(rinfo, data, { kind: 'print', text: text.toString(this.encoding), command });
    });
    if (this.password === '') redirect.print(this.rejections.none);
    else if (!valid) redirect.print(this.rejections.bad);
    else {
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
        if (!(await this.#execute(command, redirect))) return;
      } catch {
        return; // the server closed meanwhile
      }
    }
    redirect.end();
  }

  /**
   * Cmd_ExecuteString: nothing for a line without words, Cmd_Echo_f for `echo`, otherwise the test's reply, one print
   * per line, pausing after each flush of a full buffer. Resolves false if the server closed meanwhile.
   */
  async #execute(command: string, redirect: Redirect): Promise<boolean> {
    const words = tokenize(command);
    if (words.length === 0) return true;
    if (words[0]!.toLowerCase() === 'echo') {
      const args = words.slice(1);
      redirect.print(this.echoEachWord ? `${args.map((word) => `${word} `).join('')}\n` : `${args.join(' ')}\n`);
      return true;
    }
    const pause = this.flushPause(command);
    for (const line of this.reply(command).match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (redirect.print(line) && pause > 0) await sleep(pause, undefined, { signal: this.#closed.signal });
    }
    return !this.#closed.signal.aborted;
  }

  /** Sends one datagram, through the faults. */
  #datagram(rinfo: RemoteInfo, data: Buffer, packet: Omit<Outgoing, 'index'>): void {
    const outgoing: Outgoing = { ...packet, index: this.sent.length + 1 };
    this.sent.push(outgoing);
    const rule = this.#faults.find((candidate) => candidate.match(outgoing));
    if (rule) this.#faults = this.#faults.filter((candidate) => candidate !== rule);
    const fault = rule?.fault;
    switch (fault?.kind) {
      case 'drop':
        break;
      case 'delay': {
        const timer = setTimeout(() => {
          this.#timers.delete(timer);
          this.#write(data, rinfo, outgoing);
        }, fault.ms);
        this.#timers.add(timer);
        break;
      }
      case 'reorder':
        this.#held.push({ after: fault.after, data, rinfo, outgoing });
        break;
      case 'duplicate':
        this.#write(data, rinfo, outgoing);
        if (fault.after) this.#held.push({ after: fault.after, data, rinfo, outgoing });
        else this.#write(data, rinfo, outgoing);
        break;
      default:
        this.#write(data, rinfo, outgoing);
    }
  }

  /** Writes a datagram, then any held one that was waiting for it. */
  #write(data: Buffer, rinfo: RemoteInfo, outgoing: Outgoing): void {
    if (this.#closed.signal.aborted) return;
    this.#socket.send(data, rinfo.port, rinfo.address);
    const released = this.#held.filter((held) => held.after(outgoing));
    this.#held = this.#held.filter((held) => !released.includes(held));
    for (const held of released) {
      this.#socket.send(held.data, held.rinfo.port, held.rinfo.address);
      this.released.push(held.outgoing);
    }
  }
}

/** Com_BeginRedirect, Com_Printf with a redirect, and Com_EndRedirect, on bytes. */
class Redirect {
  #buffer = Buffer.alloc(0);

  constructor(
    private readonly encoding: 'utf8' | 'latin1',
    private readonly flush: (text: Buffer) => void,
  ) {}

  /** Com_Printf; returns whether it flushed the buffer first. */
  print(text: string): boolean {
    const message = Buffer.from(text, this.encoding).subarray(0, MAX_PRINT);
    const flushed = message.length + this.#buffer.length > OUTPUT_BUFFER - 1;
    if (flushed) {
      this.flush(this.#buffer);
      this.#buffer = Buffer.alloc(0);
    }
    // Q_strcat: what fits the buffer with its NUL.
    const room = OUTPUT_BUFFER - 1 - this.#buffer.length;
    this.#buffer = Buffer.concat([this.#buffer, message.subarray(0, room)]);
    return flushed;
  }

  end(): void {
    this.flush(this.#buffer);
  }
}

/** MSG_ReadStringLine on a connectionless packet, after its 4-byte header; `cut` if the line was longer. */
function readStringLine(data: Buffer): { line: string; cut: boolean } {
  const bytes: number[] = [];
  let cut = false;
  for (let i = 4; i < data.length; i++) {
    let c = data[i]!;
    if (c === 0 || c === 0x0a) break;
    if (c === 0x25) c = 0x2e; // '%' → '.'
    if (c > 127) c = 0x2e;
    if (bytes.length >= MAX_LINE) {
      cut = true;
      break;
    }
    bytes.push(c);
  }
  return { line: Buffer.from(bytes).toString('latin1'), cut };
}

/** Cmd_TokenizeString: words split at bytes up to ' ', a quoted word kept whole, `//` and `/* *\/` comments. */
export function tokenize(text: string): string[] {
  const words: string[] = [];
  let i = 0;
  const at = (offset: number) => text.charCodeAt(i + offset);
  for (;;) {
    for (;;) {
      while (i < text.length && at(0) <= 0x20) i++;
      if (i >= text.length) return words;
      if (text.startsWith('//', i)) return words;
      if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i);
        if (end === -1) return words;
        i = end + 2;
      } else break;
    }
    if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      words.push(text.slice(i + 1, end === -1 ? undefined : end));
      if (end === -1) return words;
      i = end + 1;
      continue;
    }
    const start = i;
    while (i < text.length && at(0) > 0x20 && text[i] !== '"' && !text.startsWith('//', i) && !text.startsWith('/*', i)) {
      i++;
    }
    words.push(text.slice(start, i));
    if (i >= text.length) return words;
  }
}

/** SVC_RemoteCommand's walk to the command: skip 4 characters, spaces, the password up to a space, and spaces. */
function commandAfterPassword(line: string): string {
  let i = 4;
  while (line[i] === ' ') i++;
  while (i < line.length && line[i] !== ' ') i++;
  while (line[i] === ' ') i++;
  return line.slice(i); // Q_strcat into `remaining[1024]`: the line is shorter
}
