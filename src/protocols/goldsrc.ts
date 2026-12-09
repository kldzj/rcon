/**
 * The GoldSrc rcon protocol (UDP), used by Half-Life, Counter-Strike 1.6, Sven Co-op, Day of Defeat and TFC.
 *
 * Every fact below is from ReHLDS's engine (github.com/rehlds/rehlds at 8305936, 2026-11-16); file names are under
 * rehlds/engine/. Its behaviour is HLDS's: ReHLDS is a reverse-engineered copy of it.
 *
 * - A command is one packet, `\xFF\xFF\xFF\xFFrcon <challenge> "<password>" <command>`, and the challenge comes from a
 *   `challenge rcon` request (SVC_ServiceChallenge in sv_main.cpp).
 * - The server runs packets in arrival order, one at a time, and sends everything a command prints before it reads the
 *   next packet: SV_Rcon redirects the command's output into answer packets and flushes them when it is done.
 * - Every rcon packet gets at least one answer packet, also when the command prints nothing (SV_FlushRedirect).
 * - A packet with a wrong or forgotten challenge, as after a restart, is turned down with a reject packet
 *   (SV_CheckChallenge) and nothing else: so ReHLDS 3.15.0.896 and Valve's HLDS build 10211 (2024-10-08) answered
 *   (scripts/verify-servers/FINDINGS.md), though ReHLDS's source reads as if SV_Rcon then printed "Bad challenge".
 * - An answer carries no id and nothing marks the last one. So the module sends `echo <token>` right after each
 *   command, and the token's echo ends the reply.
 * - Every connectionless packet, rcon included, counts against a limit per client IP (CIPRateLimit::CheckIP in
 *   ipratelimit.cpp, called from SV_ReadPackets): a window starts at the first packet and lasts `max_queries_window`
 *   (60) seconds, timed with time(); a packet that brings its count over `max_queries_sec` (3) × that is dropped
 *   without an answer, and so is every later one until the window ends. So the module paces its packets.
 */
import { randomBytes } from 'node:crypto';
import { checkDelay } from '../connection';
import { RconError } from '../errors';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '../types';
import { sharedBudget } from './query-budget';
import { address, ReplyParts } from './shared';
import { oob, openUdp } from './udp';
import type { UdpLink } from './udp';

/** The first four bytes of a connectionless packet as a 32-bit integer (sv_main.cpp, SV_ReadPackets). */
const OOB = -1;
/** NET_HEADER_FLAG_SPLITPACKET (net_ws.h): one fragment of a packet too long for one datagram. */
const SPLIT = -2;
/**
 * MAX_ROUTEABLE_PACKET (net_ws.h): NET_SendLong (net_ws.cpp) splits every packet over 1,400 bytes, so an answer with
 * 1,394 bytes of text or more arrives as two fragments. It copies each fragment into a `char
 * packet[MAX_ROUTEABLE_PACKET]`, so a longer datagram isn't one; refusing it also bounds what the remembered split
 * packets hold.
 */
const MAX_ROUTEABLE_PACKET = 1400;
/**
 * The split header (SPLITPACKET in net_ws.h): the -2, a 32-bit sequence number and a byte with the fragment's number
 * in its high nibble and the count in the low one.
 */
const SPLIT_HEADER = 9;
/**
 * Sven Co-op's split header, as its server (engine 5.0.1.8, build 10269) sent it (scripts/verify-servers/FINDINGS.md):
 * the -2, the sequence number, a byte with the count and a byte with the fragment's number, so 1,390 bytes of the
 * packet per fragment. The two headers can be told apart by bytes 8 and 9. GoldSrc's byte 8 is under 16 only in a
 * first fragment, whose byte 9 starts the packet's own `\xFF\xFF\xFF\xFF`; Sven's byte 8 is the count and its byte 9 a
 * number below it. So a fragment whose byte 8 is under 16 and over its byte 9 is Sven's: a packet of at most 15
 * fragments, about 20 KB. Sven's answer packets were 1,403 bytes at most, two fragments.
 *
 * A Sven packet of 16 fragments or more, which no server was seen to send, reads as GoldSrc's: its byte 8, the count,
 * gives a count in the low nibble and a fragment number of at least 1 in the high one. A count of 0, or a number not
 * below the count (16, 17, 33, …), isn't GoldSrc's and drops the connection with `protocol`. Any other reads as the
 * same fragment again and again, so slot 0 stays empty: the packet never gets whole, and the reply it came in fails
 * with `timeout`, as lost. It never lands in a reply.
 */
const SVEN_SPLIT_HEADER = 10;
/**
 * How many split packets a session remembers, to recognize a copy of one of their fragments. NET_SendLong numbers split
 * packets with `static long gSequenceNumber = 1`: one counter for the server process, raised before each split packet
 * to any client, and back to 1 after it overflows. So numbers repeat after a restart, and a number alone doesn't tell a
 * copy from a new packet: only a fragment equal to one already here, byte for byte, is known to be a copy. They hold
 * at most 16 × 15 fragments × 1,391 bytes, about 330 KB; a print packet is two fragments, about 1.4 KB.
 */
const REMEMBERED_SPLITS = 16;
/**
 * A2A_PRINT (net.h): the answer packet, `\xFF\xFF\xFF\xFFl<text>\0\0` (SV_FlushRedirect). Its text is at most 1,399
 * bytes: what fits `outputbuf[MAX_ROUTEABLE_PACKET]` with its NUL (Con_Printf_internal in sys_dll.cpp flushes before a
 * print that wouldn't fit).
 */
const PRINT = 0x6c;
/**
 * S2C_CONNREJECT (protocol.h): SV_RejectConnection's packet, `\xFF\xFF\xFF\xFF9<text>\0`. SV_CheckChallenge sends it
 * for an rcon packet whose challenge is wrong or forgotten, with one of these texts: ReHLDS's and Valve HLDS's.
 */
const REJECT = 0x39;
const REJECTED_CHALLENGES: ReadonlySet<string> = new Set(['No challenge for your address.\n', 'Bad challenge.\n']);

/**
 * Everything after the 0xFFFFFFFF header of an rcon packet must fit SV_Rcon's `char rcon_buff[512]` with a NUL:
 * `len = net_message.cursize - Q_strlen("rcon")`, and a packet with `len >= sizeof(rcon_buff)` is dropped without an
 * answer.
 */
const MAX_LINE = 511;
/**
 * SVC_ServiceChallenge prints the challenge with %u, and SV_GetChallenge keeps it within 31 bits: at most ten digits.
 * The limits assume ten, so a command that fits once fits with every challenge.
 */
const CHALLENGE_DIGITS = 10;
/** The most bytes of password and command together: the line less `rcon <challenge> "` and `" `. */
const MAX_PAYLOAD = MAX_LINE - 'rcon '.length - CHALLENGE_DIGITS - ' "'.length - '" '.length;

/** Tokens are `rcon-end-<8 hex digits>-<n>`; Cmd_Echo_f (cmd.cpp) prints `echo <token>` back as `<token> \n`. */
const TOKEN_PREFIX = 'rcon-end-';
/** The longest echo command: n stays below 2^53, so it has at most 16 digits. */
const MAX_ECHO = 'echo '.length + TOKEN_PREFIX.length + 8 + '-'.length + 16;
/** The most bytes a password may have and still leave room for the echo. */
const MAX_PASSWORD = MAX_PAYLOAD - MAX_ECHO;

/**
 * The print that answers a packet whose challenge is out of date, as ReHLDS's source reads (SV_Rcon); neither real
 * server sent it, but it is taken as Bad challenge all the same.
 */
const BAD_CHALLENGE = 'Bad rcon_password.\nBad challenge.\n';
/** SV_SendBan's answer to every packet from a banned address. */
const BANNED = 'You have been banned from this server.\n';
/** SV_Rcon's answers that turn rcon down for good, with the message the connection closes with. */
const REJECTIONS: ReadonlyMap<string, string> = new Map([
  // A wrong password, also while the address is being banned for too many of them (RCON_RESULT_BANNING).
  ['Bad rcon_password.\n', 'The server rejected the password'],
  ['Bad rcon_password.\nNo password set for this server.\n', 'The server has no rcon password set'],
  // A right password from an address missing from rcon_adduser's list, which the server then bans.
  ['Bad rcon_password.\nNo privilege.\n', "The server doesn't allow rcon from this address"],
  [BANNED, 'The server has banned this address'],
]);
/** Longer answers are neither a token's echo nor one of the above, so they are never decoded to be compared. */
const LONGEST_SIGNAL = 64;

/** SVC_ServiceChallenge answers `challenge rcon` with `\xFF\xFF\xFF\xFFchallenge rcon <challenge>\n\0`. */
const CHALLENGE_REQUEST = oob('challenge rcon\n');
const CHALLENGE_ANSWER = /^challenge rcon (\d{1,10})\n?$/;

export interface GoldSrcOptions {
  /**
   * Milliseconds to wait for the server to answer a challenge request, which carries no password. The module sends
   * one when connecting, and after a command timed out or the network reported the server unreachable, to check that
   * it is still there. No answer drops the connection, which then reconnects. Default 5000.
   */
  probeTimeout?: number;
  /**
   * The most packets the module sends the server in `queryWindow`, counting commands, their echoes and challenge
   * requests; more wait their turn. HLDS drops packets over a limit per client address, without an answer, until the
   * window ends; so this counts every connection from this process to the server. Default 180, the server's
   * `max_queries_sec` (3) × `max_queries_window` (60): if the server changed those cvars, set it to their product.
   * `Infinity` turns pacing off.
   */
  queryLimit?: number;
  /**
   * Milliseconds in which at most `queryLimit` packets go to the server: its `max_queries_window` × 1000. The module
   * adds 2 s, because the server times its window in whole seconds. Default 60000.
   */
  queryWindow?: number;
}

/** The options of one goldsrc() object, which every connection made with it uses, and none changes. */
interface Settings {
  readonly probeTimeout: number;
  readonly queryLimit: number;
  readonly queryWindow: number;
}

/**
 * The GoldSrc rcon protocol (UDP), as HLDS speaks it. `connect({ protocol: 'goldsrc' })` uses the default options.
 *
 * One command runs at a time, and each is followed by `echo <token>`, whose answer ends its reply; so every command
 * appears twice in the server's rcon log. GoldSrc's answers carry no id: if the network reorders packets, part of one
 * reply can land in another's. A lost packet fails the command with `timeout` where the loss shows.
 *
 * The server drops packets over a limit per client address, so the module paces what it sends, shared by every
 * connection from this process to the server: with the defaults, about 90 commands a minute, and more wait their turn.
 */
export function goldsrc(options: GoldSrcOptions = {}): RconProtocol {
  if (typeof options !== 'object' || options === null) throw new TypeError('goldsrc() options must be an object');
  const { probeTimeout = 5_000, queryLimit = 180, queryWindow = 60_000 } = options;
  checkDelay('probeTimeout', probeTimeout);
  // A command takes two packets, itself and its echo, which go together.
  if (queryLimit !== Infinity && !(Number.isInteger(queryLimit) && queryLimit >= 2)) {
    throw new TypeError('queryLimit must be a whole number of packets, at least 2, or Infinity');
  }
  checkDelay('queryWindow', queryWindow);
  const settings: Settings = { probeTimeout, queryLimit, queryWindow };
  return {
    name: 'goldsrc',
    checkPassword(password, encoding) {
      // The server compares the packet's second word: the first line is read up to a newline, a NUL or a 0xFF byte
      // (MSG_ReadStringLine in common.cpp), and the quoted word ends at the next double quote (COM_Parse).
      if (/["\n\0]/.test(password)) {
        throw new TypeError('A GoldSrc rcon password cannot contain a double quote, a newline or a NUL character');
      }
      if (encoding === 'latin1' && password.includes('\u00ff')) {
        throw new TypeError("In encoding 'latin1', a GoldSrc rcon password cannot contain ÿ: it ends the line");
      }
      if (Buffer.byteLength(password, encoding) > MAX_PASSWORD) {
        throw new RangeError(`A GoldSrc rcon password can be at most ${MAX_PASSWORD} bytes`);
      }
    },
    checkCommand(command, encoding, password) {
      // The server runs a command up to its first newline (Cmd_TokenizeString in cmd.cpp), and a NUL ends the line.
      if (/[\n\0]/.test(command)) {
        throw new TypeError('A GoldSrc rcon command cannot contain a newline or a NUL character');
      }
      // The password goes in the same packet; checkPassword() kept it short enough to leave room.
      // The message names no limit for this password, which would tell the password's length.
      if (Buffer.byteLength(command, encoding) + Buffer.byteLength(password, encoding) > MAX_PAYLOAD) {
        throw new RangeError(
          `A GoldSrc rcon command and the password together can be at most ${MAX_PAYLOAD} bytes; ` +
            'this command is too long',
        );
      }
    },
    open: (context, signal) => GoldSrcSession.open(context, signal, settings),
  };
}

/**
 * The echo tokens of one session: a random prefix of their own, and numbers from 1. They are numbered, so an echo
 * tells whether it belongs to the command waiting, an earlier one or a later one.
 *
 * They belong to the session, not to the protocol object, which any number of connections share, as through a preset:
 * shared tokens would tell one server the prefix used with another, and let anyone who can spoof that server's address
 * forge an echo that cuts a reply short. A reconnect's session gets new ones; it has a socket of its own, on a new
 * local port, which an earlier session's echoes don't reach.
 */
class Tokens {
  readonly #prefix = `${TOKEN_PREFIX}${randomBytes(4).toString('hex')}-`;
  #last = 0;

  next(): { readonly number: number; readonly text: string } {
    const number = ++this.#last;
    return { number, text: `${this.#prefix}${number}` };
  }

  /** The token's number if `text` is the echo of one of these tokens. */
  parse(text: string): number | undefined {
    if (!text.startsWith(this.#prefix)) return undefined;
    const match = /^(\d{1,16})\s*$/.exec(text.slice(this.#prefix.length));
    return match ? Number(match[1]) : undefined;
  }
}

/**
 * - `gated`: not sent yet, because a new challenge is on its way;
 * - `paced`: not sent yet, because the query budget is used up;
 * - `sent`: the command and its echo are out, and the reply is collected until the echo's answer;
 * - `refetching`: a Bad challenge answered the command, so the server didn't run it; it is sent again, once, with the
 *   new challenge.
 */
type State = 'gated' | 'paced' | 'sent' | 'refetching';

/** A command, or the login check, from send() until its reply is complete or it is abandoned. */
interface Exchange {
  /** The command; undefined for the login check, which sends only the echo. */
  readonly command: Buffer | undefined;
  readonly signal: AbortSignal;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  readonly parts: ReplyParts;
  state: State;
  /** While `paced`: gives up its turn for the budget. */
  cancelPacing: (() => void) | undefined;
  /** The number of the token whose echo ends the reply, once sent. */
  token: number;
  /** The challenge it was sent with. */
  challenge: string;
  /** How many answer packets arrived for it. */
  packets: number;
  /** A packet of the reply was lost on the way, so the reply can only fail. */
  lost: boolean;
  /** It was sent again after a Bad challenge. */
  resent: boolean;
}

/** A challenge request the server hasn't answered yet, sent or waiting for the budget. */
interface ChallengeRequest {
  sent: boolean;
  readonly resolve: (challenge: string) => void;
  readonly reject: (error: unknown) => void;
}

/** The fragments of one split packet. */
interface Fragments {
  readonly parts: (Buffer | undefined)[];
  received: number;
}

class GoldSrcSession implements ProtocolSession {
  readonly maxInFlight = 1;
  readonly #context: ProtocolContext;
  readonly #link: UdpLink;
  readonly #settings: Settings;
  /** This session's echo tokens; see Tokens. */
  readonly #tokens = new Tokens();
  readonly #where: string;
  readonly #password: Buffer;
  #challenge: string;
  /** The command being answered, or the login check while logging in. One at a time: maxInFlight is 1. */
  #current: Exchange | undefined;
  #loggingIn = true;
  /**
   * The last abandoned command whose echo hasn't arrived: its token, and the challenge it was sent with. Until the echo
   * arrives, what arrives is that command's late output (or an earlier one's), and is discarded.
   */
  #discarding: { readonly token: number; readonly challenge: string } | undefined;
  /**
   * A Bad challenge answered the current command, and a new challenge is on its way. Its echo is answered with a Bad
   * challenge too; the new challenge arrives after that, so answers are ignored until then.
   */
  #refetching = false;
  /**
   * Reject packets for a challenge since the last print. HLDS and ReHLDS answer a packet with a wrong challenge with
   * nothing else, so they stand for a Bad challenge. While a command is out, only once both its packets got one: one
   * alone may be a stray copy, and taking it for the command's would send again a command the server may be running.
   * Otherwise one is enough, as for the login's echo, or the echo of an abandoned command that ran before a restart.
   */
  #rejects = 0;
  /** A probe is out. */
  #probing = false;
  /** The challenge requests not answered yet, oldest first; they go out in this order. */
  readonly #challengeRequests: ChallengeRequest[] = [];
  /** The split packet being put together, the newest in `#splits`. */
  #fragments: Fragments | undefined;
  /**
   * The last split packets by sequence number, oldest first: put together, given up or being put together. Forgotten
   * when the challenge changes, as after a restart, when the numbers start over.
   */
  readonly #splits = new Map<number, Fragments>();
  /** Set once the session is over, with the error that ended it. */
  #ended: { readonly error: unknown } | undefined;
  #closed: Promise<void> | undefined;

  /**
   * Finds an address that answers a challenge request, then sends the login check: an echo with the password. Rejects
   * with an RconError, or with `signal.reason` as soon as `signal` aborts.
   */
  static async open(context: ProtocolContext, signal: AbortSignal, settings: Settings): Promise<ProtocolSession> {
    signal.throwIfAborted();
    const where = address(context.host, context.port);
    let challenge = '';
    const probe = async (link: UdpLink, probeSignal: AbortSignal) => {
      challenge = await requestChallenge(link, probeSignal, settings, where);
    };
    const link = await openUdp(context.host, context.port, probe, signal);
    const session = new GoldSrcSession(context, link, challenge, settings, where);
    await session.#exchange(undefined, signal);
    session.#loggingIn = false;
    return session;
  }

  private constructor(context: ProtocolContext, link: UdpLink, challenge: string, settings: Settings, where: string) {
    this.#context = context;
    this.#link = link;
    this.#challenge = challenge;
    this.#settings = settings;
    this.#where = where;
    this.#password = Buffer.from(context.password, context.encoding);
    link.on('packet', (data) => this.#onPacket(data));
    link.on('unreachable', () => this.#onUnreachable());
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended.error);
    return this.#exchange(Buffer.from(command, this.#context.encoding), signal); // checkCommand() checked its length
  }

  close(): Promise<void> {
    this.#end(new RconError('closed', 'The connection was closed'), false);
    return this.#closed!;
  }

  /** Sends the command (or, without one, only an echo) and resolves with its reply. */
  #exchange(command: Buffer | undefined, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        if (this.#loggingIn) this.#end(signal.reason, false);
        return reject(signal.reason);
      }
      const exchange: Exchange = {
        command,
        signal,
        resolve,
        reject,
        onAbort: () => this.#abandon(exchange),
        parts: new ReplyParts(),
        state: 'gated',
        cancelPacing: undefined,
        token: 0,
        challenge: '',
        packets: 0,
        lost: false,
        resent: false,
      };
      this.#current = exchange;
      signal.addEventListener('abort', exchange.onAbort, { once: true });
      if (!this.#refetching) this.#write(exchange);
    });
  }

  /** Sends the exchange's packets once the budget has room for all of them: the command and its echo go together. */
  #write(exchange: Exchange): void {
    exchange.state = 'paced';
    exchange.cancelPacing = this.#pace(exchange.command ? 2 : 1, () => {
      exchange.cancelPacing = undefined;
      // The challenge is being replaced meanwhile: these packets would only get a Bad challenge.
      if (this.#refetching) exchange.state = 'gated';
      else this.#send(exchange);
    });
  }

  #send(exchange: Exchange): void {
    const token = this.#tokens.next();
    // Nothing that arrived before the command goes out can be part of its reply: a split packet still being put
    // together is given up, so a late fragment of it fails the reply as lost.
    this.#fragments = undefined;
    this.#rejects = 0;
    exchange.lost = false; // a reply marked lost before a Bad challenge starts over
    exchange.token = token.number;
    exchange.challenge = this.#challenge;
    exchange.state = 'sent';
    if (exchange.command) this.#link.send(this.#rcon(exchange.command));
    this.#link.send(this.#rcon(Buffer.from(`echo ${token.text}`, 'latin1')));
  }

  /** `\xFF\xFF\xFF\xFFrcon <challenge> "<password>" <command>`, with no newline or NUL after it. */
  #rcon(command: Buffer): Buffer {
    const before = Buffer.from(`rcon ${this.#challenge} "`, 'latin1');
    return oob(Buffer.concat([before, this.#password, Buffer.from('" ', 'latin1'), command]));
  }

  #onPacket(data: Buffer): void {
    if (this.#ended) return;
    // Nothing may throw out of a socket listener: a failure ends the session instead.
    try {
      if (data.length >= 4 && data.readInt32LE(0) === SPLIT) {
        const packet = this.#reassemble(data);
        if (packet) this.#receive(packet);
      } else {
        this.#receive(data);
      }
    } catch (error) {
      const unexpected = () => new RconError('protocol', 'Could not handle what the server sent', { cause: error });
      this.#end(error instanceof RconError ? error : unexpected(), true);
    }
  }

  #receive(packet: Buffer): void {
    if (packet.length < 4 || packet.readInt32LE(0) !== OOB) throw notGoldSrc(this.#where);
    if (packet[4] === PRINT || packet[4] === REJECT) {
      const end = packet.indexOf(0, 5);
      const body = packet.subarray(5, end === -1 ? undefined : end);
      return packet[4] === PRINT ? this.#onPrint(body) : this.#onReject(body);
    }
    // The server answers challenge requests in the order they came, so an answer is the oldest request's.
    const challenge = readChallenge(packet, this.#where);
    if (challenge !== undefined) this.#challengeRequests.find((request) => request.sent)?.resolve(challenge);
  }

  /**
   * Puts a split packet together from its fragments; returns it once all have arrived. Only a copy of a fragment
   * already here is ignored. Any other is part of the packet being put together, or of a new one; or it is too late to
   * be part of its packet. Either way, a fragment that doesn't end up in a whole packet fails the reply being collected
   * as lost, so a reply is never cut short.
   */
  #reassemble(data: Buffer): Buffer | undefined {
    if (data.length < SPLIT_HEADER || data.length > MAX_ROUTEABLE_PACKET) throw notGoldSrc(this.#where);
    const sven = data.length >= SVEN_SPLIT_HEADER && data[8]! < 16 && data[9]! < data[8]!;
    const sequence = data.readInt32LE(4);
    const count = sven ? data[8]! : data[8]! & 0x0f;
    const number = sven ? data[9]! : data[8]! >> 4;
    if (count === 0 || number >= count) throw notGoldSrc(this.#where);
    // A copy: the datagram's buffer isn't kept.
    const payload = Buffer.from(data.subarray(sven ? SVEN_SPLIT_HEADER : SPLIT_HEADER));
    const remembered = this.#splits.get(sequence);
    const same = remembered?.parts.length === count ? remembered : undefined; // the same packet, as far as can be told
    const seen = same?.parts[number];
    if (seen?.equals(payload)) return undefined; // UDP delivered it twice
    if (same && !seen && same !== this.#fragments) {
      // Its packet was given up without it, so it is too late, and ignored. Nothing proves it isn't part of the reply
      // being collected, so that reply fails rather than be cut short.
      same.parts[number] = payload; // so that a copy of it is recognized
      this.#lostPart();
      return undefined;
    }
    let fragments = same;
    if (!fragments || seen) {
      // A server sends one packet's fragments back to back: a new packet means the last one lost a fragment.
      if (this.#fragments) this.#incomplete();
      // A packet remembered with this number but another count or other bytes was another one: the server numbered it
      // before it restarted.
      this.#splits.delete(sequence);
      fragments = { parts: new Array<Buffer | undefined>(count), received: 0 };
      this.#splits.set(sequence, fragments);
      if (this.#splits.size > REMEMBERED_SPLITS) this.#splits.delete(this.#splits.keys().next().value!);
      this.#fragments = fragments;
    }
    fragments.parts[number] = payload;
    fragments.received++;
    if (fragments.received < count) return undefined;
    this.#fragments = undefined;
    return Buffer.concat(fragments.parts as Buffer[]);
  }

  /** The split packet being put together will never be whole: the reply it belongs to is incomplete. */
  #incomplete(): void {
    this.#fragments = undefined;
    this.#lostPart();
  }

  /** Part of what the server sent is missing or can't be placed: the reply being collected, if any, can only fail. */
  #lostPart(): void {
    const current = this.#current;
    if (!this.#discarding && current?.state === 'sent') current.lost = true;
  }

  #onPrint(bytes: Buffer): void {
    this.#rejects = 0;
    const text = bytes.length <= LONGEST_SIGNAL ? bytes.toString('latin1') : '';
    // A banned address gets this answer to every packet, challenge requests included.
    if (text === BANNED && this.#challengeRequests.some((request) => request.sent)) return this.#end(banned(), true);
    if (this.#refetching) return;
    const token = this.#tokens.parse(text);
    if (token !== undefined) return this.#onToken(token);
    // A whole packet between the fragments of another: a fragment was lost.
    if (this.#fragments) this.#incomplete();

    const current = this.#current;
    const discarding = this.#discarding;
    // A rejection is the only answer to a packet, so it can only come first. While discarding, it can't be told apart
    // from the abandoned command's output, but a server that turns a password down turns every packet down.
    if (this.#rejectionMayCome()) {
      const rejection = REJECTIONS.get(text);
      if (rejection) return this.#end(new RconError('auth', rejection), true);
      if (text === BAD_CHALLENGE) return this.#onBadChallenge();
    }
    if (discarding || current?.state !== 'sent') return; // late output of an abandoned command
    current.packets++;
    if (!current.parts.add(bytes)) {
      throw new RconError('protocol', `The server sent a reply over ${current.parts.limit} bytes`);
    }
  }

  /** A reject packet: for a wrong challenge, it counts towards a Bad challenge (see `#rejects`). */
  #onReject(bytes: Buffer): void {
    if (this.#refetching || bytes.length > LONGEST_SIGNAL || !REJECTED_CHALLENGES.has(bytes.toString('latin1'))) return;
    const current = this.#current;
    const needed = current?.state === 'sent' && current.command ? 2 : 1;
    if (++this.#rejects < needed || !this.#rejectionMayCome()) return;
    this.#onBadChallenge();
  }

  /** Whether a rejection can answer what was sent: while discarding, or before the waiting reply's first packet. */
  #rejectionMayCome(): boolean {
    const current = this.#current;
    return this.#discarding !== undefined || (current?.state === 'sent' && current.packets === 0);
  }

  /** The server turned a packet down for its challenge, at a moment when a rejection may come. */
  #onBadChallenge(): void {
    this.#rejects = 0;
    const current = this.#current;
    const discarding = this.#discarding;
    if (!discarding) return this.#badChallenge(current);
    // While discarding, it answers a packet of the abandoned command or of the current one. If the current one hasn't
    // gone out, or went out with the same challenge, that challenge is out of date for all of them, as after a restart:
    // nothing more of the abandoned command will come, and the current one, if it went out, is turned down too, so it
    // is sent again. Until the new challenge comes, every answer is ignored, so neither command's output can land in
    // the other's.
    const sent = current?.state === 'sent' ? current : undefined;
    if (!sent || sent.challenge === discarding.challenge) {
      this.#discarding = undefined;
      return this.#badChallenge(sent);
    }
    // Otherwise it isn't known which command it answers, so none is sent again; the challenge is out of date all the
    // same, and the probe fetches a new one.
    this.#probe();
  }

  #onToken(token: number): void {
    const current = this.#current;
    const discardUntil = this.#discarding?.token;
    if (discardUntil !== undefined) {
      if (token < discardUntil) return; // an earlier command's: still discarding
      // The abandoned command's output is over: a split packet of it still missing a fragment won't be whole.
      if (this.#fragments) this.#incomplete();
      this.#discarding = undefined;
      // A later echo arrived first, so the abandoned command's was lost, and this command's output was discarded
      // along with the abandoned one's.
      if (token > discardUntil && current?.state === 'sent' && token === current.token) this.#fail(current, lost());
      return;
    }
    // The echo of a command that is over, arriving again: ignored, so that it can't cut into the current reply.
    if (current?.state !== 'sent' || token !== current.token) return;
    // The reply's packets all arrived before its echo: a split packet still missing a fragment lost one.
    if (this.#fragments) this.#incomplete();
    this.#complete(current);
  }

  #complete(exchange: Exchange): void {
    // Every command gets at least one answer packet, so none means it was lost.
    if (exchange.lost || (exchange.command && exchange.packets === 0)) return this.#fail(exchange, lost());
    let text: string;
    try {
      text = exchange.parts.decode(this.#context.encoding);
    } catch (error) {
      return this.#end(error, true); // the command is still waiting, so it fails with the session
    }
    this.#settle(exchange);
    exchange.resolve(text);
  }

  /**
   * A Bad challenge answered the command, if any: the server didn't run it. It is sent again with a new challenge,
   * once.
   */
  #badChallenge(exchange: Exchange | undefined): void {
    if (exchange?.resent) {
      const error = new RconError('protocol', 'The server turned down a challenge it had just handed out');
      if (this.#loggingIn) return this.#end(error, true);
      this.#fail(exchange, error);
    } else if (exchange) {
      exchange.resent = true;
      exchange.state = 'refetching';
    }
    // Also after a second Bad challenge: its echo's answer is still to come, and the new challenge arrives after it.
    this.#refetching = true;
    this.#requestChallenge().then(
      (challenge) => {
        if (this.#ended) return;
        this.#useChallenge(challenge);
        this.#refetching = false;
        const current = this.#current;
        // The same command again, or one that waited for the challenge.
        if (current?.state === 'refetching' || current?.state === 'gated') this.#write(current);
      },
      (error: unknown) => this.#end(error, true),
    );
  }

  /**
   * Sends the next packets with `challenge`. A new challenge means the server forgot the old one, most likely because
   * it restarted, and then it numbers its split packets from the start again: a fragment with a number remembered
   * from before, even one with the same bytes, is new output. So the split packets from before are forgotten, and one
   * still being put together is given up.
   */
  #useChallenge(challenge: string): void {
    if (challenge === this.#challenge) return;
    this.#challenge = challenge;
    if (this.#fragments) this.#incomplete();
    this.#splits.clear();
  }

  /** The command timed out or was cancelled. Its late output is discarded until its echo arrives. */
  #abandon(exchange: Exchange): void {
    const reason = exchange.signal.reason;
    if (this.#loggingIn) return this.#end(reason, false);
    this.#settle(exchange);
    exchange.reject(reason);
    // Not sent, or turned down with a Bad challenge, so that its echo was too: nothing of it is still to come.
    if (exchange.state !== 'sent') return;
    this.#discarding = { token: exchange.token, challenge: exchange.challenge };
    if (reason instanceof RconError && reason.code === 'timeout') this.#probe();
  }

  #fail(exchange: Exchange, error: RconError): void {
    if (this.#loggingIn) return this.#end(error, true);
    this.#settle(exchange);
    exchange.reject(error);
  }

  #settle(exchange: Exchange): void {
    exchange.signal.removeEventListener('abort', exchange.onAbort);
    exchange.cancelPacing?.(); // if it was still waiting for the budget, it takes none
    exchange.cancelPacing = undefined;
    if (this.#current === exchange) this.#current = undefined;
  }

  #onUnreachable(): void {
    if (this.#ended) return;
    const sent = this.#challengeRequests.filter((request) => request.sent);
    if (sent.length === 0) return this.#probe();
    // A challenge request, or a packet sent before it, got an ICMP answer: the request will get none.
    const error = new RconError('refused', `Nothing answers on ${this.#where}`);
    for (const request of sent) request.reject(error);
  }

  /** Checks that the server still answers, with a request that carries no password; ends the session if not. */
  #probe(): void {
    if (this.#probing || this.#ended) return;
    this.#probing = true;
    this.#requestChallenge().then(
      (challenge) => {
        this.#probing = false;
        if (!this.#ended) this.#useChallenge(challenge);
      },
      (error: unknown) => {
        this.#probing = false;
        this.#end(error, true);
      },
    );
  }

  /**
   * Sends a challenge request, and resolves with the challenge the server answers with; rejects with code `timeout`
   * after the probe timeout without one.
   *
   * An answer doesn't say which request it answers, but the server answers in order, so it is the oldest request's.
   * That matters when a probe is out as a Bad challenge arrives: the answer to the request sent then comes after the
   * Bad challenges for every packet sent before it, the probe's answer among them, so they are all ignored until it
   * arrives, and none is taken for the answer to the command sent again.
   */
  #requestChallenge(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let cancelPacing: (() => void) | undefined;
      const settle = () => {
        clearTimeout(timer);
        cancelPacing?.();
        const requests = this.#challengeRequests;
        requests.splice(requests.indexOf(request), 1);
      };
      const request: ChallengeRequest = {
        sent: false,
        resolve: (challenge) => {
          settle();
          resolve(challenge);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      };
      this.#challengeRequests.push(request);
      const timeout = this.#settings.probeTimeout;
      const message = `${this.#where} did not answer within ${timeout} ms`;
      const timedOut = () => request.reject(new RconError('timeout', message));
      cancelPacing = this.#pace(1, () => {
        cancelPacing = undefined;
        request.sent = true;
        // From the moment it goes out: the time spent waiting for the budget isn't the server's.
        timer = setTimeout(timedOut, timeout);
        this.#link.send(CHALLENGE_REQUEST);
      });
    });
  }

  #rejectChallengeRequests(error: unknown): void {
    for (const request of [...this.#challengeRequests]) request.reject(error);
  }

  /** Calls `go` to send `cost` packets once the shared budget has room; returns a function that gives up the wait. */
  #pace(cost: number, go: () => void): () => void {
    return pace(this.#settings, this.#link.remote, cost, go);
  }

  /**
   * Ends the session, once: closes the socket, then fails the login, or reports the drop (if `report`) and fails the
   * command. The drop is reported first, so the connection sends nothing more here, even for a rejected password.
   */
  #end(error: unknown, report: boolean): void {
    if (this.#ended) return;
    this.#ended = { error };
    this.#rejectChallengeRequests(error);
    this.#closed = this.#link.close();
    const current = this.#current;
    if (current) this.#settle(current);
    if (!this.#loggingIn && report) this.#context.drop(error as RconError);
    current?.reject(error);
  }
}

function lost(): RconError {
  return new RconError('timeout', 'Part of the reply was lost on the network');
}

function notGoldSrc(where: string): RconError {
  return new RconError('protocol', `The server at ${where} sent a packet that isn't GoldSrc's`);
}

function banned(): RconError {
  return new RconError('auth', REJECTIONS.get(BANNED)!);
}

/**
 * Calls `go` to send `cost` packets to `server` once the shared budget has room for all of them, at once if it has;
 * returns a function that gives up the wait.
 */
function pace(settings: Settings, server: string, cost: number, go: () => void): () => void {
  if (settings.queryLimit === Infinity) {
    go();
    return () => {};
  }
  return sharedBudget(server, settings.queryLimit, settings.queryWindow).take(cost, go);
}

/**
 * The login's probe: sends a challenge request on a new link, once the budget allows, and resolves with the challenge
 * the server answers with. Rejects with code `timeout` after the probe timeout without one, `auth` for a ban,
 * `protocol` for a packet that isn't GoldSrc's, or with `signal.reason` when `signal` aborts.
 */
function requestChallenge(link: UdpLink, signal: AbortSignal, settings: Settings, where: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    let timer: NodeJS.Timeout | undefined;
    let cancelPacing: (() => void) | undefined;
    const done = (error: unknown, challenge?: string) => {
      clearTimeout(timer);
      cancelPacing?.();
      signal.removeEventListener('abort', onAbort);
      link.off('packet', onPacket);
      if (challenge === undefined) reject(error);
      else resolve(challenge);
    };
    const onAbort = () => done(signal.reason);
    const onPacket = (data: Buffer) => {
      // Nothing may throw out of a socket listener: a failure rejects instead.
      try {
        const header = data.length >= 4 ? data.readInt32LE(0) : 0;
        if (header === SPLIT) return; // a fragment of a long answer, so not one to a challenge request
        if (header !== OOB) throw notGoldSrc(where);
        if (data[4] === PRINT) {
          const end = data.indexOf(0, 5);
          if (data.toString('latin1', 5, end === -1 ? undefined : end) === BANNED) throw banned();
          return;
        }
        const challenge = readChallenge(data, where);
        if (challenge !== undefined) done(undefined, challenge);
      } catch (error) {
        done(error);
      }
    };
    const { probeTimeout } = settings;
    const timedOut = () => done(new RconError('timeout', `${where} did not answer within ${probeTimeout} ms`));
    signal.addEventListener('abort', onAbort, { once: true });
    link.on('packet', onPacket);
    cancelPacing = pace(settings, link.remote, 1, () => {
      cancelPacing = undefined;
      // From the moment it goes out: the time spent waiting for the budget isn't the server's.
      timer = setTimeout(timedOut, probeTimeout);
      link.send(CHALLENGE_REQUEST);
    });
  });
}

/**
 * The challenge in a connectionless packet that answers a challenge request, undefined for any other packet. Throws
 * code `protocol` for an answer that isn't GoldSrc's.
 */
function readChallenge(packet: Buffer, where: string): string | undefined {
  let end = packet.indexOf(0, 4);
  if (end === -1) end = packet.length;
  if (end - 4 > LONGEST_SIGNAL) return undefined;
  const text = packet.toString('latin1', 4, end);
  if (!text.startsWith('challenge ')) return undefined;
  const match = CHALLENGE_ANSWER.exec(text);
  if (!match) throw new RconError('protocol', `The server at ${where} sent a challenge that isn't GoldSrc's`);
  return match[1];
}
