import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket } from 'node:dgram';
import { setTimeout as sleep } from 'node:timers/promises';

// What this server copies from ReHLDS (github.com/rehlds/rehlds at 8305936, 2026-11-16). File names are under
// rehlds/engine/.
//
// - SV_ConnectionlessPacket (sv_main.cpp): a packet starting with 0xFFFFFFFF is read up to its first newline, NUL or
//   0xFF byte (MSG_ReadStringLine) and split into words; `challenge rcon` is answered by SVC_ServiceChallenge with
//   `\xFF\xFF\xFF\xFFchallenge rcon <%u>\n\0`, `rcon` goes to SV_Rcon.
// - SV_Rcon: everything after the 4-byte header has to fit `char rcon_buff[512]`, or the packet is dropped without an
//   answer. SV_Rcon_Validate then checks, in order: at least 3 words, a password set (else "No password set"), a ban
//   for failed attempts, the challenge (else "Bad challenge"), the password. The command is what follows the quoted
//   password, and runs up to its first newline (Cmd_TokenizeString). Everything it prints is redirected into the
//   answer (SV_BeginRedirect, SV_EndRedirect), and every rcon packet gets at least one answer packet, even when
//   nothing was printed.
// - SV_CheckChallenge: a wrong or unknown challenge gets a reject packet from SV_RejectConnection,
//   `\xFF\xFF\xFF\xFF9No challenge for your address.\n\0` (with REHLDS_FIXES, as ReHLDS builds; without them,
//   `9Bad challenge.\n` for a wrong challenge). The source reads as if SV_Rcon then printed "Bad challenge" too, but
//   ReHLDS 3.15.0.896 sent the reject packet alone (scripts/verify-servers/FINDINGS.md), and so does this server;
//   `printsBadChallenge` adds the print.
//
// The `hlds` flavor is Valve's HLDS, as build 10211 (2024-10-08) answered: a wrong or forgotten challenge gets
// `\xFF\xFF\xFF\xFF9Bad challenge.\n\0`, also alone.
//
// `splitHeader: 'sven'` splits as Sven Co-op's server did: Source's older header, `\xFE\xFF\xFF\xFF`, the sequence
// number, a byte with the count and a byte with the fragment's number, then up to 1,390 bytes of the packet.
// - SV_FlushRedirect: an answer packet is `\xFF\xFF\xFF\xFFl<text>\0\0`; `outputbuf[MAX_ROUTEABLE_PACKET]` holds at
//   most 1,399 bytes of text (Con_Printf_internal in sys_dll.cpp flushes when the next print wouldn't fit).
// - NET_SendLong (net_ws.cpp): a packet over MAX_ROUTEABLE_PACKET (1,400) bytes, so a text of 1,394 bytes or more, is
//   sent as split packets: `\xFE\xFF\xFF\xFF`, a 32-bit sequence number, a byte with the fragment's number in the
//   high nibble and the count in the low one, then up to 1,391 bytes of the packet.
// - Cmd_Echo_f (cmd.cpp): `echo a b` prints `a b \n`, each word followed by a space.
// - SV_SendBan (sv_main.cpp): a banned address gets `\xFF\xFF\xFF\xFFlYou have been banned from this server.\n\0` for
//   every packet.
// - CIPRateLimit::CheckIP (ipratelimit.cpp), called by SV_ReadPackets for every connectionless packet, rcon included:
//   per client IP, a window starts at the first packet and lasts max_queries_window seconds; a packet that brings the
//   window's count over max_queries_sec × max_queries_window (3 × 60) is dropped without an answer, and so is every
//   later one until the window ends. `rateLimit` copies that, in milliseconds.
//
// One difference: ReHLDS splits at print boundaries, so one print never straddles two packets. This server splits a
// reply at exactly SPLIT bytes, the harder case for a client, and what a single print of more than 1,399 bytes would
// look like if the server didn't truncate it.

/** Most bytes of text in one answer packet: outputbuf's 1,400 bytes minus its NUL. */
export const SPLIT = 1399;
/** NET_SendLong's MAX_ROUTEABLE_PACKET: longer packets go out in fragments. */
const MAX_ROUTEABLE_PACKET = 1400;
/** The bytes of a packet in one fragment: MAX_ROUTEABLE_PACKET minus the 9-byte split header. */
export const FRAGMENT = MAX_ROUTEABLE_PACKET - 9;
/** Most bytes after the 0xFFFFFFFF header of an rcon packet: SV_Rcon's `rcon_buff[512]` minus its NUL. */
export const MAX_RCON_LINE = 511;

const OOB = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const PRINT = 0x6c; // 'l', A2A_PRINT in net.h

export const BAD_PASSWORD = 'Bad rcon_password.\n';
export const NO_PASSWORD = 'Bad rcon_password.\nNo password set for this server.\n';
export const NO_PRIVILEGE = 'Bad rcon_password.\nNo privilege.\n';
export const BAD_CHALLENGE = 'Bad rcon_password.\nBad challenge.\n';
/** ReHLDS's reject packet text for a wrong or forgotten challenge, `9` and this text. */
export const NO_CHALLENGE = 'No challenge for your address.\n';
/** Valve HLDS's reject packet text for a wrong or forgotten challenge, its only answer to such a packet. */
export const HLDS_BAD_CHALLENGE = 'Bad challenge.\n';
export const BANNED = 'You have been banned from this server.\n';

/** An echo the client sends to mark the end of a reply. */
export function isMarker(command: string): boolean {
  return /^echo rcon-end-/.test(command);
}

/** One datagram the server is about to send. */
export interface Outgoing {
  /** 1 for the server's first datagram, counting every datagram it sends. */
  readonly index: number;
  /** What kind of packet the datagram is, or is a fragment of. */
  readonly kind: 'print' | 'challenge' | 'ban' | 'reject';
  /** The packet's text, decoded: for a print or a reject, without the `l` or `9` and the NULs. */
  readonly text: string;
  /** The rcon command the packet answers, if any. */
  readonly command: string | undefined;
  /** For a fragment of a split packet: its number from 0, and the count. */
  readonly fragment: { readonly number: number; readonly count: number } | undefined;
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

/** ReHLDS's limit on connectionless packets per client address: at most `limit` in a window of `window` ms. */
export interface RateLimit {
  readonly limit: number;
  readonly window: number;
}

/** How long a command takes: milliseconds, or a promise that holds its output until it settles. */
export type Delay = number | Promise<unknown>;

export interface GoldSrcServerOptions {
  /** The rcon password; `''` is a server without one. */
  readonly password: string;
  /** The address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  /** The port to listen on. Default: any free one. */
  readonly port?: number;
  /** What a command prints. Default: `ran <command>`. */
  readonly reply?: (command: string) => string;
  /** How long a command takes. The server is single-threaded, as HLDS is: nothing else is handled meanwhile. */
  readonly delay?: (command: string) => Delay;
  /** How the server decodes commands and encodes what it prints. Default `utf8`. */
  readonly encoding?: 'utf8' | 'latin1';
  /** `rehlds` (the default) or Valve's `hlds`: which text the reject packet for a wrong challenge has. */
  readonly flavor?: 'rehlds' | 'hlds';
  /** True prints BAD_CHALLENGE after the reject packet, as ReHLDS's source reads but no real server did. */
  readonly printsBadChallenge?: boolean;
  /** The split packet header: GoldSrc's (the default) or Sven Co-op's. */
  readonly splitHeader?: 'goldsrc' | 'sven';
}

/** A received rcon or challenge packet, decoded. */
export interface Received {
  readonly text: string;
  /** The datagram's length, header included. */
  readonly length: number;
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

/** A simulated GoldSrc (HLDS) rcon server for the tests, with fault injection. Not part of the package. */
export class GoldSrcServer {
  /** The rcon password. Changing it affects the next packets. */
  password: string;
  reply: (command: string) => string;
  delay: (command: string) => Delay;
  readonly encoding: 'utf8' | 'latin1';
  readonly flavor: 'rehlds' | 'hlds';
  readonly printsBadChallenge: boolean;
  readonly splitHeader: 'goldsrc' | 'sven';
  /** False drops every packet unanswered, as a server that hangs or vanished without an ICMP answer. */
  answering = true;
  /** False drops every rcon packet unanswered, but still answers challenge requests. */
  answersRcon = true;
  /** How many of the next rcon packets get `Bad challenge`, whatever challenge they carry. */
  badChallenges = 0;
  /** True answers every packet with the ban message, as SV_SendBan does. */
  banned = false;
  /** False answers a correct password with `No privilege`, as for an address missing from `rcon_adduser`. */
  privileged = true;
  /** The next challenge the server hands out for an address it has none for. Default: a random 31-bit number. */
  nextChallenge: () => number = () => Math.floor(Math.random() * 0x7fffffff) + 1;
  /** Every command the server ran, in order, including the client's echo markers (see isMarker()). */
  readonly executed: string[] = [];
  /** Every connectionless packet the server received, in arrival order, also those it didn't answer or hasn't yet. */
  readonly received: Received[] = [];
  /** Every datagram the server sent, in order. */
  readonly sent: Outgoing[] = [];
  /** Every rcon packet ReHLDS would drop without an answer, such as one over MAX_RCON_LINE bytes. */
  readonly violations: string[] = [];
  /** How many rcon packets carried a wrong password. */
  failures = 0;
  /** Every datagram a `reorder` or `duplicate … after` fault held back, once it was sent. */
  readonly released: Outgoing[] = [];
  /** Drops packets over this limit, as ReHLDS does (CIPRateLimit). Default: none. */
  rateLimit: RateLimit | undefined;
  /** Every connectionless packet the rate limit dropped, in arrival order. They are not in `received`. */
  readonly rateLimited: Received[] = [];
  /** Per client address: when its window started, and how many packets came in it. */
  readonly #rates = new Map<string, { start: number; count: number }>();
  readonly #socket: Socket;
  readonly #challenges = new Map<string, number>();
  #faults: FaultRule[] = [];
  #held: Held[] = [];
  #splitSequence = 0;
  /** Packets are handled one after another, in arrival order. */
  #queue: Promise<void> = Promise.resolve();
  readonly #closed = new AbortController();
  readonly #timers = new Set<NodeJS.Timeout>();
  #lastClient: RemoteInfo | undefined;

  private constructor(socket: Socket, options: GoldSrcServerOptions) {
    this.#socket = socket;
    this.password = options.password;
    this.reply = options.reply ?? ((command) => `ran ${command}`);
    this.delay = options.delay ?? (() => 0);
    this.encoding = options.encoding ?? 'utf8';
    this.flavor = options.flavor ?? 'rehlds';
    this.printsBadChallenge = options.printsBadChallenge ?? false;
    this.splitHeader = options.splitHeader ?? 'goldsrc';
  }

  static async start(options: GoldSrcServerOptions): Promise<GoldSrcServer> {
    const host = options.host ?? '127.0.0.1';
    const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4');
    const server = new GoldSrcServer(socket, options);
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

  /** How many challenge requests the server answered. */
  get challengeRequests(): number {
    return this.received.filter((packet) => packet.text.startsWith('challenge')).length;
  }

  /** Forgets every challenge it handed out, as a restarted server does. */
  expireChallenges(): void {
    this.#challenges.clear();
  }

  /**
   * What a restart changes: the challenges are forgotten, and split packets are numbered from the start again
   * (NET_SendLong's `static long gSequenceNumber` lives as long as the process).
   */
  restart(): void {
    this.expireChallenges();
    this.#splitSequence = 0;
  }

  /** Sends raw bytes to the client that sent the last packet, such as a packet that isn't GoldSrc's. */
  inject(data: Buffer): void {
    if (this.#lastClient) this.#socket.send(data, this.#lastClient.port, this.#lastClient.address);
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
    if (data.length < 4 || data.readInt32LE(0) !== -1) return; // not connectionless: ReHLDS treats it as a client's
    // MSG_ReadStringLine: the words come from the first line only, which also ends at a NUL or a 0xFF byte.
    let end = 4;
    while (end < data.length && data[end] !== 0x0a && data[end] !== 0 && data[end] !== 0xff) end++;
    const line = data.subarray(4, end).toString(this.encoding);
    if (!this.#withinRateLimit(rinfo.address)) {
      this.rateLimited.push({ text: line, length: data.length });
      return;
    }
    this.received.push({ text: line, length: data.length });
    if (!this.answering) return;
    this.#queue = this.#queue.then(() => this.#handle(data, line, rinfo)).catch(() => {});
  }

  /** CIPRateLimit::CheckIP: every packet counts, also those it drops; a window resets only once it has passed. */
  #withinRateLimit(address: string): boolean {
    if (!this.rateLimit) return true;
    const now = Date.now();
    const rate = this.#rates.get(address);
    if (!rate) {
      this.#rates.set(address, { start: now, count: 1 });
      return true;
    }
    rate.count++;
    if (now - rate.start > this.rateLimit.window) {
      rate.start = now;
      rate.count = 1;
      return true;
    }
    return rate.count <= this.rateLimit.limit;
  }

  async #handle(data: Buffer, line: string, rinfo: RemoteInfo): Promise<void> {
    if (this.#closed.signal.aborted) return;
    if (this.banned) {
      const packet = Buffer.concat([OOB, Buffer.of(PRINT), Buffer.from(BANNED), Buffer.of(0)]);
      return this.#send(rinfo, 'ban', packet, BANNED, undefined);
    }

    const words = tokenize(line);
    if (words[0]?.toLowerCase() === 'challenge') {
      // SVC_ServiceChallenge: exactly two words, the second `rcon` in any case.
      if (words.length !== 2 || words[1]!.toLowerCase() !== 'rcon') return;
      const challenge = this.#challenge(rinfo.address);
      const text = `challenge ${words[1]} ${challenge}\n`;
      return this.#send(rinfo, 'challenge', Buffer.concat([OOB, Buffer.from(text), Buffer.of(0)]), text, undefined);
    }
    if (words[0] !== 'rcon' || !this.answersRcon) return;
    await this.#rcon(data, words, rinfo);
  }

  /** SV_Rcon and SV_Rcon_Validate. */
  async #rcon(data: Buffer, words: string[], rinfo: RemoteInfo): Promise<void> {
    const length = data.length - 4;
    if (length <= 0 || length > MAX_RCON_LINE) {
      this.violations.push(`an rcon packet of ${data.length} bytes`);
      return;
    }
    // The command: what follows the first three words of the whole packet, up to its first newline.
    const rest = data.subarray(4).toString(this.encoding);
    const command = commandAfterThreeWords(rest);
    let output: string;
    if (words.length < 3) output = BAD_PASSWORD;
    else if (this.password === '') output = NO_PASSWORD;
    else if (this.badChallenges > 0 || String(this.#challenges.get(rinfo.address)) !== words[1]) {
      this.badChallenges = Math.max(0, this.badChallenges - 1);
      const text = this.flavor === 'hlds' ? HLDS_BAD_CHALLENGE : NO_CHALLENGE;
      const reject = Buffer.concat([OOB, Buffer.from(`9${text}`), Buffer.of(0)]);
      this.#send(rinfo, 'reject', reject, text, command);
      if (!this.printsBadChallenge) return;
      output = BAD_CHALLENGE;
    }
    else if (words[2] !== this.password) {
      this.failures++;
      output = BAD_PASSWORD;
    } else if (!this.privileged) output = NO_PRIVILEGE;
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
      } catch {
        return; // the server closed meanwhile
      }
      output = /^echo(\s|$)/.test(command) ? echo(command) : this.reply(command);
    }
    this.#print(rinfo, output, command);
  }

  #challenge(address: string): number {
    let challenge = this.#challenges.get(address);
    if (challenge === undefined) {
      challenge = this.nextChallenge();
      this.#challenges.set(address, challenge);
    }
    return challenge;
  }

  /** Sends `output` in packets of at most SPLIT bytes of text; nothing printed still gets one empty packet. */
  #print(rinfo: RemoteInfo, output: string, command: string): void {
    const bytes = Buffer.from(output, this.encoding);
    let offset = 0;
    do {
      const text = bytes.subarray(offset, offset + SPLIT);
      const packet = Buffer.concat([OOB, Buffer.of(PRINT), text, Buffer.of(0, 0)]);
      this.#send(rinfo, 'print', packet, text.toString(this.encoding), command);
      offset += SPLIT;
    } while (offset < bytes.length);
  }

  /** Sends a packet, in fragments if it is over MAX_ROUTEABLE_PACKET bytes, as NET_SendLong does. */
  #send(rinfo: RemoteInfo, kind: Outgoing['kind'], packet: Buffer, text: string, command: string | undefined): void {
    if (packet.length <= MAX_ROUTEABLE_PACKET) {
      return this.#datagram(rinfo, packet, { kind, text, command, fragment: undefined });
    }
    const sequence = ++this.#splitSequence;
    const sven = this.splitHeader === 'sven';
    const size = sven ? MAX_ROUTEABLE_PACKET - 10 : FRAGMENT;
    const count = Math.ceil(packet.length / size);
    for (let number = 0; number < count; number++) {
      const header = Buffer.alloc(sven ? 10 : 9);
      header.writeInt32LE(-2, 0);
      header.writeInt32LE(sequence, 4);
      if (sven) {
        header.writeUInt8(count, 8);
        header.writeUInt8(number, 9);
      } else {
        header.writeUInt8((number << 4) | count, 8);
      }
      const payload = packet.subarray(number * size, (number + 1) * size);
      this.#datagram(rinfo, Buffer.concat([header, payload]), { kind, text, command, fragment: { number, count } });
    }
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

/** Splits a line into words as Cmd_TokenizeString does: by whitespace, with a quoted word kept whole. */
function tokenize(line: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"?|(\S+)/g;
  for (const match of line.matchAll(pattern)) words.push(match[1] ?? match[2]!);
  return words;
}

/** SV_Rcon's three COM_Parse calls skip `rcon`, the challenge and the password; Cmd_ExecuteString runs one line. */
function commandAfterThreeWords(rest: string): string {
  const pattern = /^\s*\S+\s+\S+\s+("[^"]*"?|\S+)/;
  const match = pattern.exec(rest);
  const after = match ? rest.slice(match[0].length) : '';
  return after.split('\n')[0]!.trim();
}

/** Cmd_Echo_f: each word followed by a space, then a newline. */
function echo(command: string): string {
  return `${tokenize(command)
    .slice(1)
    .map((word) => `${word} `)
    .join('')}\n`;
}
