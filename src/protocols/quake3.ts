/**
 * The Quake 3 rcon protocol (UDP), as ioquake3 speaks it, and so OpenArena, which a real server checked
 * (scripts/verify-servers/FINDINGS.md). Other servers on a Quake 3 engine speak it with differences that options cover:
 * a gap the server wants between rcon packets (`gap`), and the words it turns rcon down with (`rejections`). The
 * urban-terror preset sets a gap and the et-legacy preset its rejections, from those servers' code and real servers;
 * see presets.ts.
 *
 * Every fact below is from ioquake3 (github.com/ioquake/ioq3 at 52088b9, 2026-11-04); file names are under code/.
 *
 * - A command is one packet, `\xFF\xFF\xFF\xFFrcon <password> <command>`. The server reads the line with
 *   MSG_ReadStringLine (qcommon/msg.c) into `string[MAX_STRING_CHARS]` (1,024): it keeps 1,023 bytes and throws the
 *   rest away, so a longer command would run cut short. It also turns `%` and every byte above 127 into `.`.
 * - The password is the line's second word, Cmd_Argv(1) from Cmd_TokenizeString (qcommon/cmd.c), compared with strcmp:
 *   words end at a byte up to ' ', `"` starts a quoted word, and `//` and `/*` start comments. The command is what
 *   follows the first space after the password (SVC_RemoteCommand in server/sv_main.c).
 * - The server handles packets one at a time, in arrival order, and runs a command at once. What it prints goes into
 *   `sv_outputbuf[1024 - 16]` (Com_BeginRedirect in qcommon/common.c, which empties it first) and out as
 *   `\xFF\xFF\xFF\xFFprint\n<text>` packets of at most 1,007 bytes of text (SV_FlushRedirect). Com_Printf flushes the
 *   buffer before a print that wouldn't fit, while the command still runs, and Com_EndRedirect flushes the rest once it
 *   is done, also when nothing was printed. So every command gets at least one packet; but a command that works between
 *   its prints, such as `map` (SV_SpawnServer in server/sv_init.c prints as it loads the files, the map and the game),
 *   sends its packets with pauses between them, as long as that work takes.
 * - A packet carries no id, and nothing marks the last one. So by default the module sends `echo <token>` after each
 *   command, in a packet of its own. Cmd_Echo_f (qcommon/cmd.c) prints its words joined by spaces and a newline, so its
 *   answer is a packet of its own too, exactly `<token>\n` (`<token> \n` from Urban Terror, which ends each word with
 *   a space), after everything the command printed; it ends the reply. With `replyEnd: 'quiet'`, a reply ends after a
 *   quiet period without a packet instead.
 * - A wrong password gets `Bad rconpassword.`, a server without one `No rconpassword set on the server.`; both first go
 *   through a server-wide limit, 10 and one more a second, over which they get no answer.
 * - rcon, getinfo and getstatus packets count against one leaky bucket per client address, 10 and one more a second
 *   (SVC_RateLimitAddress); a packet over it is dropped without an answer. So the module paces what it sends: see
 *   token-bucket.ts.
 * - `getinfo <challenge>` gets `\xFF\xFF\xFF\xFFinfoResponse\n<infostring>`, which echoes the challenge (SVC_Info). It
 *   carries no password, so it is the probe that checks the server is there.
 */
import { randomBytes } from 'node:crypto';
import { checkDelay } from '../connection';
import { RconError } from '../errors';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '../types';
import { address, ReplyParts } from './shared';
import { sharedBucket } from './token-bucket';
import type { Sent } from './token-bucket';
import { oob, openUdp } from './udp';
import type { UdpLink } from './udp';

/** The first four bytes of a connectionless packet as a 32-bit integer (SV_PacketEvent). */
const OOB = -1;
/** The most bytes of a line MSG_ReadStringLine keeps: MAX_STRING_CHARS less its NUL. */
const MAX_LINE = 1024 - 1;
/** The most bytes of password and command together: the line less `rcon ` and the space after the password. */
const MAX_PAYLOAD = MAX_LINE - 'rcon '.length - ' '.length;

/** Tokens are `rcon-end-<8 hex digits>-<n>`: one word, which Cmd_Echo_f prints back as `<token>\n`. */
const TOKEN_PREFIX = 'rcon-end-';
/** The longest echo command: n stays below 2^53, so it has at most 16 digits. */
const MAX_ECHO = 'echo '.length + TOKEN_PREFIX.length + 8 + '-'.length + 16;
/** The most bytes a password may have and still leave room for the echo, which the login check sends too. */
const MAX_PASSWORD = MAX_PAYLOAD - MAX_ECHO;

/** SV_FlushRedirect's packets: `print\n` and the text, without a NUL. */
const PRINT = Buffer.from('print\n', 'latin1');
/** SVC_Info's answer: `infoResponse\n` and the infostring. */
const INFO = Buffer.from('infoResponse\n', 'latin1');
/** ioquake3's answers that turn rcon down (SVC_RemoteCommand): the default `rejections`. */
const IOQUAKE3_REJECTIONS = ['Bad rconpassword.\n', 'No rconpassword set on the server.\n'];
const REJECTED = 'The server rejected the password';
const NO_PASSWORD = 'The server has no rcon password set';
/**
 * What the connection closes with for answers that turn rcon down, as servers on a Quake 3 engine word them: ioquake3,
 * ET: Legacy, Call of Duty 2 (as CoD2rev rebuilt it) and CoD4x. Any other in `rejections` closes it with REJECTED_ANY.
 */
const MESSAGES: ReadonlyMap<string, string> = new Map([
  ['Bad rconpassword.\n', REJECTED],
  ['Bad rconpassword\n', REJECTED],
  ['Invalid password.\n', REJECTED],
  ['Bad rcon', REJECTED],
  ['No rconpassword set on the server.\n', NO_PASSWORD],
  ['No rconpassword set on the server\n', NO_PASSWORD],
  ["The server must set 'rcon_password' for clients to use 'rcon'.\n", NO_PASSWORD],
  ['No rconpassword set on server or password is shorter than 8 characters.\n', `${NO_PASSWORD}, or a short one`],
]);
const REJECTED_ANY = 'The server turned rcon down';
/** Packets longer than this and the longest rejection are not a token's echo, so they are never decoded to compare. */
const LONGEST_ECHO = 64;

export interface Quake3Options {
  /**
   * How the module tells that a reply is complete: a Quake 3 reply is one or more packets with no id, and nothing
   * marks the last one.
   *
   * - `'echo'`, the default: each command is followed by `echo <token>`, and the token's echo ends the reply. The server
   *   handles packets in order, so this is exact, however long the command pauses between its packets. It costs two
   *   packets per command against the server's limit: at the defaults, 5 commands at once, then one every 2 s. Every
   *   command appears twice in the server's log.
   * - `'quiet'`: a reply ends once no packet arrived for `quietPeriod`; one packet per command, so at the defaults 10
   *   commands at once, then one a second. But the server sends a packet each time its 1,007-byte buffer is full,
   *   while the command still runs: a command that prints more than that and pauses between its prints, such as `map`
   *   while it loads, has its reply cut at the first pause longer than `quietPeriod`, and the rest lands in the next
   *   command's reply.
   */
  replyEnd?: 'echo' | 'quiet';
  /**
   * With `replyEnd: 'quiet'` only: milliseconds without a packet that end a reply. It counts from the first packet, so
   * a command that takes long before it prints just waits for that, within its timeout. A command also goes only once
   * no packet arrived for this long, so that a late packet can't land in its reply. Raise it for a server on a jittery
   * network, or one whose commands pause between packets. Default 150.
   */
  quietPeriod?: number;
  /**
   * How many packets the module may send the server at once, counting commands, their echoes, login checks and
   * getinfo probes. ioquake3 drops packets over a limit per client address without an answer: 10 at once, then one
   * more every second. So this counts every connection from this process to the server, and more wait their turn.
   * Default 10, ioquake3's; with `replyEnd: 'echo'` at least 2, as a command and its echo go together. `Infinity`
   * turns pacing off.
   */
  burst?: number;
  /** Milliseconds until the server takes one more packet after a burst. Default 1000, ioquake3's. */
  refillInterval?: number;
  /**
   * Milliseconds the server wants between two rcon packets, from anyone: it drops one that comes sooner after the last
   * it took, without an answer. Urban Terror 4.3 wants 180 (600 after a wrong password), Enemy Territory 2.60b 500;
   * ioquake3 none, the default. With a gap, a command and its echo go that far apart, and so do commands, paced with
   * the other connections from this process to the server. The server counts every client's packets against it, so
   * another client's rcon can still have one of these dropped.
   */
  gap?: number;
  /**
   * The exact answers with which the server turns rcon down, each a whole print packet: a wrong password, or none set.
   * Such an answer ends the connection with code `auth`. Default ioquake3's, `'Bad rconpassword.\n'` and
   * `'No rconpassword set on the server.\n'`; ET: Legacy leaves out the periods.
   */
  rejections?: readonly string[];
  /**
   * Milliseconds to wait for the server to answer a getinfo query, which carries no password. The module sends one
   * when connecting, after a command that went out timed out or was cancelled, and after the network reported the
   * server unreachable; the next command waits for its answer. No answer drops the connection, which then reconnects.
   * Default 5000.
   */
  probeTimeout?: number;
}

/** The options of one quake3() object, which every connection made with it uses, and none changes. */
interface Settings {
  readonly replyEnd: 'echo' | 'quiet';
  readonly quietPeriod: number;
  readonly burst: number;
  readonly refillInterval: number;
  /** 0 for none. */
  readonly gap: number;
  readonly probeTimeout: number;
  /** The answers that turn rcon down, with the message the connection closes with. */
  readonly rejections: ReadonlyMap<string, string>;
  /** The longest print packet that may be a signal, an echo or a rejection; longer ones are never compared. */
  readonly longestSignal: number;
}

/**
 * The Quake 3 rcon protocol (UDP), as ioquake3 speaks it. `connect({ protocol: 'quake3' })` uses the default options.
 *
 * One command runs at a time. By default each is followed by `echo <token>`, whose answer ends its reply; so every
 * command appears twice in the server's rcon log. Quake 3's packets carry no id: if the network reorders packets, part
 * of one reply can land in another's, and a packet lost from the middle of a reply goes unnoticed. A reply lost whole
 * fails its command with `timeout`; so does the command after one that timed out or was cancelled, if that one's echo
 * was lost.
 *
 * The server drops packets over a limit per client address, so the module paces what it sends, shared by every
 * connection from this process to the server: with the defaults, 10 packets at once, then one a second. The server
 * counts a packet when it handles it, and what queued up behind a long command all at once, so a packet counts from its
 * answer once that comes.
 */
export function quake3(options: Quake3Options = {}): RconProtocol {
  if (typeof options !== 'object' || options === null) throw new TypeError('quake3() options must be an object');
  const {
    replyEnd = 'echo',
    quietPeriod,
    burst = 10,
    refillInterval = 1_000,
    gap,
    probeTimeout = 5_000,
    rejections = IOQUAKE3_REJECTIONS,
  } = options;
  if (replyEnd !== 'echo' && replyEnd !== 'quiet') throw new TypeError("replyEnd must be 'echo' or 'quiet'");
  if (quietPeriod !== undefined) {
    if (replyEnd !== 'quiet') {
      throw new TypeError(
        "quietPeriod applies only with replyEnd: 'quiet'; with replyEnd: 'echo', the default, a reply ends with the " +
          'echo of a token sent after the command, not after a pause',
      );
    }
    checkDelay('quietPeriod', quietPeriod);
  }
  if (gap !== undefined) checkDelay('gap', gap);
  // With echo, a command takes two packets, itself and its echo, which go together unless there is a gap.
  const least = replyEnd === 'echo' && gap === undefined ? 2 : 1;
  if (burst !== Infinity && !(Number.isInteger(burst) && burst >= least)) {
    const why = least === 2 ? ", as a command and its echo go together; with replyEnd: 'quiet' or a gap, 1" : '';
    throw new TypeError(`burst must be a whole number of packets, at least ${least}${why}, or Infinity`);
  }
  checkDelay('refillInterval', refillInterval);
  checkDelay('probeTimeout', probeTimeout);
  if (
    !Array.isArray(rejections) ||
    rejections.length === 0 ||
    !rejections.every((text: unknown) => typeof text === 'string' && text !== '')
  ) {
    throw new TypeError('rejections must be a list of the texts that turn rcon down, none of them empty');
  }
  const settings: Settings = {
    replyEnd,
    quietPeriod: quietPeriod ?? 150,
    burst,
    refillInterval,
    gap: gap ?? 0,
    probeTimeout,
    rejections: new Map(rejections.map((text) => [text, MESSAGES.get(text) ?? REJECTED_ANY])),
    longestSignal: Math.max(LONGEST_ECHO, ...rejections.map((text) => Buffer.byteLength(text, 'latin1'))),
  };
  return {
    name: 'quake3',
    checkPassword(password) {
      // What the server compares is Cmd_Argv(1) of the line MSG_ReadStringLine read: see the top of this file.
      const cannot = 'A Quake 3 rcon password cannot';
      if (password === '') throw new TypeError(`${cannot} be empty: the server accepts none without one`);
      if (/[\x00-\x20]/.test(password)) {
        throw new TypeError(
          `${cannot} contain a space or a control character: the server reads it up to the first one`,
        );
      }
      if (password.includes('"')) {
        throw new TypeError(`${cannot} contain a double quote: the server reads one as the start of a quoted word`);
      }
      if (/\/[/*]/.test(password)) {
        throw new TypeError(`${cannot} contain // or /*: the server reads them as the start of a comment`);
      }
      if (/[^\x21-\x7f]|%/.test(password)) {
        throw new TypeError(`${cannot} contain % or a character outside ASCII: the server turns them into "."`);
      }
      // The echo goes in a line with the password, and has to fit as well as any command.
      if (password.length > MAX_PASSWORD) {
        throw new RangeError(`A Quake 3 rcon password can be at most ${MAX_PASSWORD} bytes`);
      }
    },
    checkCommand(command, encoding, password) {
      // The server reads the line up to its first newline or NUL, and runs what it got.
      if (/[\n\0]/.test(command)) {
        throw new TypeError('A Quake 3 rcon command cannot contain a newline or a NUL character');
      }
      // The password goes in the same line; checkPassword() kept it short enough to leave room.
      // The message names no limit for this password, which would tell the password's length.
      if (Buffer.byteLength(command, encoding) + Buffer.byteLength(password, encoding) > MAX_PAYLOAD) {
        throw new RangeError(
          `A Quake 3 rcon command and the password together can be at most ${MAX_PAYLOAD} bytes; ` +
            'this command is too long',
        );
      }
    },
    open: (context, signal) => Quake3Session.open(context, signal, settings),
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

  /**
   * The token's number if `text` is the whole answer to `echo` with one of these tokens: `<token>\n`, or `<token> \n`
   * from Urban Terror 4.3, whose Cmd_Echo_f ends each word with a space (code/qcommon/cmd.c,
   * github.com/Barbatos/ioq3-for-UrbanTerror-4).
   */
  parse(text: string): number | undefined {
    if (!text.startsWith(this.#prefix)) return undefined;
    const match = /^(\d{1,16}) ?\n$/.exec(text.slice(this.#prefix.length));
    return match ? Number(match[1]) : undefined;
  }
}

/**
 * - `gated`: waiting until no probe is out, and with `replyEnd: 'quiet'` until no print arrived for a quiet period;
 * - `paced`: waiting for its tokens, and with `replyEnd: 'quiet'` then for the datagrams waiting on the socket to be
 *   read; it goes as soon as it has them, as the bucket counts them from then;
 * - `sent`: out; the reply is collected until its echo arrives, or a quiet period follows its last packet.
 */
type State = 'gated' | 'paced' | 'sent';

/** A command, or the login check, from send() until its reply is complete or it is abandoned. */
interface Exchange {
  /** The command; undefined for the login check, which sends only an echo. */
  readonly command: Buffer | undefined;
  /** Its echo ends the reply; otherwise a quiet period does. */
  readonly echoed: boolean;
  readonly signal: AbortSignal;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  readonly parts: ReplyParts;
  /** Gives up its wait for tokens. */
  readonly pacing: AbortController;
  state: State;
  /** The number of the token whose echo ends the reply, once sent. */
  token: number;
  /** How many print packets arrived for it. */
  packets: number;
}

/**
 * A getinfo query the server hasn't answered yet, sent or waiting for a token. No command goes while one is out, and
 * one goes when a command is abandoned after it went out; so it went after that command, and as the server handles
 * packets in order, it answers the probe only once it is done with that command. Until then a server still busy with
 * it gets nothing more from this connection, which would only queue up and be counted at once: see token-bucket.ts.
 * With `replyEnd: 'quiet'`, what arrives meanwhile is that command's late output, which nothing waits for.
 */
interface Probe {
  readonly challenge: string;
  /** Its timeout, from the moment it went out; undefined until then. */
  timer: NodeJS.Timeout | undefined;
  /** Gives up its wait for a token. */
  readonly pacing: AbortController;
}

class Quake3Session implements ProtocolSession {
  readonly maxInFlight = 1;
  readonly #context: ProtocolContext;
  readonly #link: UdpLink;
  readonly #settings: Settings;
  /** This session's echo tokens; see Tokens. */
  readonly #tokens = new Tokens();
  readonly #where: string;
  readonly #password: Buffer;
  /** The command being answered, or the login check while logging in. One at a time: maxInFlight is 1. */
  #current: Exchange | undefined;
  #loggingIn = true;
  /**
   * The token of the last command abandoned after it went out, whose echo hasn't arrived. Until the echo arrives, what
   * arrives is that command's late output (or an earlier one's), and is discarded.
   */
  #discarding: number | undefined;
  /** The probe out, if any. */
  #probe: Probe | undefined;
  /**
   * A command abandoned after it went out. The session's promise for it settles once the probe after it is answered,
   * or the session ends; the caller's send() has rejected already. Until then the next command stays in the
   * connection's queue, so if the probe gets no answer, it never went, and waits for the next session.
   */
  #held: Exchange | undefined;
  /**
   * What this session sent that the server hasn't answered, oldest first, and what answers it. The bucket learns of
   * each answer, and of what will never get one once the session ends. Empty without pacing.
   */
  readonly #unanswered: { readonly sent: Sent; readonly answer: Exchange | Probe }[] = [];
  /** How many print packets arrived, and when the last one did, by performance.now(). */
  #prints = 0;
  #lastPrint = -Infinity;
  /** The wait for a quiet period before the current command takes its token, and for the socket after it did. */
  #gateTimer: NodeJS.Timeout | undefined;
  #gateImmediate: NodeJS.Immediate | undefined;
  /** The token the current command holds while it waits for the socket. */
  #holding: Sent | undefined;
  /** The quiet period that ends the current reply. */
  #quietTimer: NodeJS.Timeout | undefined;
  #quietImmediate: NodeJS.Immediate | undefined;
  /** Gives up the waits for tokens that only the session's end stops: an echo's, once its command went. */
  readonly #pacing = new AbortController();
  /** Set once the session is over, with the error that ended it. */
  #ended: { readonly error: unknown } | undefined;
  #closed: Promise<void> | undefined;

  /**
   * Finds an address that answers getinfo, then sends the login check: an echo with the password. Rejects with an
   * RconError, or with `signal.reason` as soon as `signal` aborts.
   */
  static async open(context: ProtocolContext, signal: AbortSignal, settings: Settings): Promise<ProtocolSession> {
    signal.throwIfAborted();
    const where = address(context.host, context.port);
    const probe = (link: UdpLink, probeSignal: AbortSignal) => requestInfo(link, probeSignal, settings, where);
    const link = await openUdp(context.host, context.port, probe, signal);
    const session = new Quake3Session(context, link, settings, where);
    await session.#exchange(undefined, signal);
    session.#loggingIn = false;
    return session;
  }

  private constructor(context: ProtocolContext, link: UdpLink, settings: Settings, where: string) {
    this.#context = context;
    this.#link = link;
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

  /**
   * Sends the command (or, without one, only an echo) once no probe is out, with `replyEnd: 'quiet'` a quiet period
   * passed, and tokens allow; resolves with its reply.
   */
  #exchange(command: Buffer | undefined, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        if (this.#loggingIn) this.#end(signal.reason, false);
        return reject(signal.reason);
      }
      const echoed = this.#settings.replyEnd === 'echo' || command === undefined;
      const exchange: Exchange = {
        command,
        echoed,
        signal,
        resolve,
        reject,
        onAbort: () => this.#abandon(exchange),
        parts: new ReplyParts(),
        pacing: new AbortController(),
        state: 'gated',
        token: 0,
        packets: 0,
      };
      this.#current = exchange;
      signal.addEventListener('abort', exchange.onAbort, { once: true });
      this.#gate();
    });
  }

  /**
   * Takes the current command's tokens and sends it, once no probe is out, and with `replyEnd: 'quiet'` no print
   * arrived for a quiet period. The gate comes first: the bucket counts packets from when it lets them go.
   */
  #gate(): void {
    if (this.#gateTimer) return; // a check is due anyway
    const exchange = this.#current;
    if (this.#ended || exchange?.state !== 'gated' || this.#probe) return;
    if (!exchange.echoed) {
      const remaining = this.#lastPrint + this.#settings.quietPeriod - performance.now();
      if (remaining > 0) {
        this.#gateTimer = setTimeout(() => {
          this.#gateTimer = undefined;
          this.#gate();
        }, Math.ceil(remaining));
        return;
      }
    }
    exchange.state = 'paced';
    // A command and its echo take their tokens together, so that the command never goes without its echo; with a gap
    // they can't, and the echo takes its own once the command went (see #sendWithEcho).
    const together = exchange.command && exchange.echoed && this.#settings.gap === 0;
    this.#take(together ? 2 : 1, exchange.pacing.signal).then(
      (taken) => {
        if (this.#current !== exchange || this.#ended) return taken?.released();
        if (exchange.echoed) return this.#sendWithEcho(exchange, taken);
        // Datagrams that arrived while the event loop was busy are read in its poll phase, which comes before
        // setImmediate's callbacks; libuv reads up to 32 there for each socket. If a print is among them, or one
        // arrived less than a quiet period ago while the command waited for its token, it waits again, and that token
        // is spent; past 32 waiting, a print further back is read only after the command went. A probe that went
        // meanwhile holds it too.
        this.#holding = taken;
        this.#gateImmediate = setImmediate(() => {
          this.#gateImmediate = undefined;
          this.#holding = undefined;
          if (this.#current !== exchange || this.#ended) return taken?.released();
          if (this.#probe || performance.now() < this.#lastPrint + this.#settings.quietPeriod) {
            taken?.released();
            exchange.state = 'gated';
            return this.#gate();
          }
          exchange.state = 'sent';
          this.#link.send(this.#rcon(exchange.command!));
          this.#track(taken, exchange);
        });
      },
      () => {}, // it was abandoned meanwhile, and settled then
    );
  }

  /**
   * Sends the command, if any, and right after it `echo <token>`. With a gap, the echo waits for a token of its own,
   * and goes whatever becomes of the command meanwhile, so that its late output still ends with it: only the
   * session's end stops it.
   */
  #sendWithEcho(exchange: Exchange, taken: Sent | undefined): void {
    const token = this.#tokens.next();
    exchange.token = token.number;
    exchange.state = 'sent';
    const echo = this.#rcon(Buffer.from(`echo ${token.text}`, 'latin1'));
    if (!exchange.command || this.#settings.gap === 0) {
      if (exchange.command) this.#link.send(this.#rcon(exchange.command));
      this.#link.send(echo);
      return this.#track(taken, exchange);
    }
    this.#link.send(this.#rcon(exchange.command));
    this.#track(taken, exchange);
    this.#take(1, this.#pacing.signal).then(
      (echoTaken) => {
        if (this.#ended) return echoTaken?.released();
        this.#link.send(echo);
        this.#track(echoTaken, exchange);
      },
      () => {}, // the session ended meanwhile
    );
  }

  /** Keeps packets that went until the server answers them: see #unanswered. */
  #track(sent: Sent | undefined, answer: Exchange | Probe): void {
    if (sent) this.#unanswered.push({ sent, answer });
  }

  /**
   * The server answered `answer`'s packets: it handled them, and everything sent before them, by now. The bucket counts
   * them from now, and the others before them, this session's or not.
   */
  #answered(answer: Exchange | Probe): void {
    // The last of its packets: a command and its echo can have taken their tokens apart.
    let index = this.#unanswered.length - 1;
    while (index >= 0 && this.#unanswered[index]!.answer !== answer) index--;
    if (index === -1) return; // already answered, or sent without pacing
    const [{ sent }] = this.#unanswered.splice(index, 1);
    sent.answered();
    this.#unanswered.splice(0, index); // the bucket counted them from now along with it
  }

  /** The command, or the login check, whose echo carries `token`, if this session sent it. */
  #echoedWith(token: number): Exchange | undefined {
    for (const { answer } of this.#unanswered) {
      if ('token' in answer && answer.token === token) return answer;
    }
    return undefined;
  }

  /** `\xFF\xFF\xFF\xFFrcon <password> <command>`, with no newline or NUL after it. */
  #rcon(command: Buffer): Buffer {
    return oob(Buffer.concat([Buffer.from('rcon ', 'latin1'), this.#password, Buffer.from(' ', 'latin1'), command]));
  }

  #onPacket(data: Buffer): void {
    if (this.#ended) return;
    // Nothing may throw out of a socket listener: a failure ends the session instead.
    try {
      if (data.length < 4 || data.readInt32LE(0) !== OOB) throw notQuake3(this.#where);
      if (startsWith(data, PRINT)) return this.#onPrint(text(data, PRINT));
      if (startsWith(data, INFO)) return this.#onInfo(readChallenge(data));
      // Any other connectionless packet answers nothing this module sends.
    } catch (error) {
      const unexpected = () => new RconError('protocol', 'Could not handle what the server sent', { cause: error });
      this.#end(error instanceof RconError ? error : unexpected(), true);
    }
  }

  #onPrint(bytes: Buffer): void {
    this.#prints++;
    this.#lastPrint = performance.now();
    const text = bytes.length <= this.#settings.longestSignal ? bytes.toString('latin1') : '';
    const token = this.#tokens.parse(text);
    if (token !== undefined) return this.#onToken(token);

    const current = this.#current;
    const collecting = this.#discarding === undefined && current?.state === 'sent' ? current : undefined;
    // A rejection is the only answer to a packet, so it can only come first; or among output nothing waits for, which
    // the server turned down too.
    if (!collecting || collecting.packets === 0) {
      const rejection = this.#settings.rejections.get(text);
      if (rejection) throw new RconError('auth', rejection);
    }
    // The login check's only answer is its echo.
    if (this.#loggingIn) {
      const message = `The server at ${this.#where} did not answer the login check as a Quake 3 server does`;
      throw new RconError('protocol', message);
    }
    // Late output of an abandoned command, or a copy of a packet: a command waiting to go can't have caused it.
    if (!collecting) return;
    // With echo, the token answers the command and its echo together.
    if (collecting.packets === 0 && !collecting.echoed) this.#answered(collecting);
    collecting.packets++;
    if (!collecting.parts.add(bytes)) {
      throw new RconError('protocol', `The server sent a reply over ${collecting.parts.limit} bytes`);
    }
    if (!collecting.echoed) this.#armQuiet(collecting);
  }

  #onToken(token: number): void {
    const echoed = this.#echoedWith(token);
    if (echoed) this.#answered(echoed);
    const current = this.#current;
    const discardUntil = this.#discarding;
    if (discardUntil !== undefined) {
      if (token < discardUntil) return; // an earlier command's: still discarding
      this.#discarding = undefined;
      // A later echo arrived first, so the abandoned command's was lost, and this command's output was discarded
      // along with the abandoned one's.
      if (token > discardUntil && current?.state === 'sent' && token === current.token) this.#fail(current, lost());
      return;
    }
    // The echo of a command that is over, arriving again: ignored, so that it can't cut into the current reply.
    if (current?.state !== 'sent' || token !== current.token) return;
    this.#complete(current);
  }

  /** Starts the quiet period over: once it passes with no packet, the reply is complete. */
  #armQuiet(exchange: Exchange): void {
    clearTimeout(this.#quietTimer);
    clearImmediate(this.#quietImmediate);
    const prints = this.#prints;
    this.#quietTimer = setTimeout(() => {
      this.#quietTimer = undefined;
      // As in #gate(): a print the event loop hasn't read yet is most likely read before this runs, and starts the
      // period over.
      this.#quietImmediate = setImmediate(() => {
        this.#quietImmediate = undefined;
        if (this.#prints === prints && this.#current === exchange) this.#complete(exchange);
      });
    }, this.#settings.quietPeriod);
  }

  #complete(exchange: Exchange): void {
    // Every command gets at least one print packet, so none before its echo means it was lost.
    if (exchange.command && exchange.packets === 0) return this.#fail(exchange, lost());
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
   * The command timed out or was cancelled. If it went out, its late output is discarded: until its echo arrives, or
   * with `replyEnd: 'quiet'` until the server answers a probe sent after it. Either way the next command waits for
   * that probe's answer, which also shows whether the server is still there: see Probe. It waits in the connection's
   * queue, as the session's promise for this command stays pending until then (see #held), so that a drop leaves it
   * unsent.
   */
  #abandon(exchange: Exchange): void {
    const reason = exchange.signal.reason;
    if (this.#loggingIn) return this.#end(reason, false);
    const sent = exchange.state === 'sent';
    this.#settle(exchange);
    if (!sent) return exchange.reject(reason);
    if (exchange.echoed) this.#discarding = exchange.token;
    this.#held = exchange;
    if (!this.#probe) this.#startProbe();
  }

  #fail(exchange: Exchange, error: RconError): void {
    if (this.#loggingIn) return this.#end(error, true);
    this.#settle(exchange);
    exchange.reject(error);
  }

  #settle(exchange: Exchange): void {
    exchange.signal.removeEventListener('abort', exchange.onAbort);
    exchange.pacing.abort(); // if it still waits for tokens, it takes none
    if (this.#current !== exchange) return;
    this.#current = undefined;
    this.#clearGate();
    clearTimeout(this.#quietTimer);
    clearImmediate(this.#quietImmediate);
    this.#quietTimer = undefined;
    this.#quietImmediate = undefined;
  }

  /** Stops the current command's wait to go; a token it held never went. */
  #clearGate(): void {
    clearTimeout(this.#gateTimer);
    clearImmediate(this.#gateImmediate);
    this.#gateTimer = undefined;
    this.#gateImmediate = undefined;
    this.#holding?.released();
    this.#holding = undefined;
  }

  #onUnreachable(): void {
    if (this.#ended) return;
    // The login check, a probe, or a packet sent before it, got an ICMP answer: they will get no other.
    if (this.#loggingIn || this.#probe?.timer !== undefined) {
      return this.#end(new RconError('refused', `Nothing answers on ${this.#where}`), true);
    }
    if (!this.#probe) this.#startProbe();
  }

  /** Sends a getinfo query, which carries no password, once a token allows; no answer ends the session. */
  #startProbe(): void {
    const probe: Probe = { challenge: newChallenge(), timer: undefined, pacing: new AbortController() };
    this.#probe = probe;
    this.#take(1, probe.pacing.signal).then(
      (taken) => {
        if (this.#probe !== probe || this.#ended) return taken?.released();
        const { probeTimeout } = this.#settings;
        const message = `${this.#where} did not answer within ${probeTimeout} ms`;
        const timedOut = () => this.#end(new RconError('timeout', message), true);
        // From the moment it goes out: the time spent waiting for a token isn't the server's.
        probe.timer = setTimeout(timedOut, probeTimeout);
        this.#link.send(getinfo(probe.challenge));
        this.#track(taken, probe);
      },
      () => {}, // the session ended meanwhile
    );
  }

  /** An infoResponse: the probe's answer, if it echoes the probe's challenge, or none. */
  #onInfo(challenge: string | undefined): void {
    const probe = this.#probe;
    if (probe?.timer === undefined) return;
    if (challenge !== undefined && challenge !== probe.challenge) return; // another probe's, such as a late copy
    clearTimeout(probe.timer);
    this.#probe = undefined;
    this.#answered(probe);
    const held = this.#held;
    this.#held = undefined;
    held?.reject(held.signal.reason); // the connection sends the next command now
    this.#gate();
  }

  #take(cost: number, signal: AbortSignal): Promise<Sent | undefined> {
    return take(this.#settings, this.#link.remote, cost, signal);
  }

  /**
   * Ends the session, once: closes the socket, then fails the login, or reports the drop (if `report`) and fails the
   * command. The drop is reported first, so the connection sends nothing more here, even for a rejected password.
   */
  #end(error: unknown, report: boolean): void {
    if (this.#ended) return;
    this.#ended = { error };
    this.#clearGate();
    this.#pacing.abort();
    if (this.#probe) {
      clearTimeout(this.#probe.timer);
      this.#probe.pacing.abort();
      this.#probe = undefined;
    }
    this.#closed = this.#link.close();
    // Their answers, if any come, go to the closed socket.
    for (const { sent } of this.#unanswered.splice(0)) sent.released();
    const current = this.#current;
    if (current) this.#settle(current);
    const held = this.#held;
    this.#held = undefined;
    if (!this.#loggingIn && report) this.#context.drop(error as RconError);
    current?.reject(error);
    held?.reject(held.signal.reason);
  }
}

function lost(): RconError {
  return new RconError('timeout', 'Part of the reply was lost on the network');
}

/**
 * Resolves once `cost` packets to `server` may go back to back: at once without pacing, otherwise from the shared
 * bucket, with what to tell it once the server answers them, or once no answer can come.
 */
function take(settings: Settings, server: string, cost: number, signal: AbortSignal): Promise<Sent | undefined> {
  const { burst, refillInterval, gap } = settings;
  if (burst === Infinity && gap === 0) {
    return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve(undefined);
  }
  // Looked up for every take: a bucket kept from before could have been forgotten, and be counting apart.
  return sharedBucket(server, burst, refillInterval, gap).take(signal, cost);
}

/**
 * The login's probe: sends a getinfo query on a new link, once a token allows, and resolves when the server answers
 * it. Rejects with code `timeout` after the probe timeout without an answer, `protocol` for a packet that isn't Quake
 * 3's, or with `signal.reason` when `signal` aborts.
 */
function requestInfo(link: UdpLink, signal: AbortSignal, settings: Settings, where: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const challenge = newChallenge();
    const pacing = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let sent: Sent | undefined;
    let settled = false;
    const done = (failure?: { readonly error: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pacing.abort();
      signal.removeEventListener('abort', onAbort);
      link.off('packet', onPacket);
      if (failure) {
        sent?.released();
        reject(failure.error);
      } else {
        sent?.answered();
        resolve();
      }
    };
    const onAbort = () => done({ error: signal.reason });
    const onPacket = (data: Buffer) => {
      // Nothing may throw out of a socket listener: a failure rejects instead.
      try {
        if (data.length < 4 || data.readInt32LE(0) !== OOB) throw notQuake3(where);
        if (!startsWith(data, INFO)) return;
        const answered = readChallenge(data);
        if (answered !== undefined && answered !== challenge) return;
        done();
      } catch (error) {
        done({ error });
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    link.on('packet', onPacket);
    take(settings, link.remote, 1, pacing.signal).then(
      (taken) => {
        if (settled) return taken?.released();
        const { probeTimeout } = settings;
        const message = `${where} did not answer within ${probeTimeout} ms`;
        const timedOut = () => done({ error: new RconError('timeout', message) });
        // From the moment it goes out: the time spent waiting for a token isn't the server's.
        timer = setTimeout(timedOut, probeTimeout);
        link.send(getinfo(challenge));
        sent = taken;
      },
      () => {}, // given up meanwhile
    );
  });
}

/** A fresh challenge for getinfo: 16 hex digits. SVC_Info echoes at most 128 characters, without `\`, `;` or `"`. */
function newChallenge(): string {
  return randomBytes(8).toString('hex');
}

function getinfo(challenge: string): Buffer {
  return oob(`getinfo ${challenge}`);
}

/** Whether a connectionless packet's text starts with `prefix`. */
function startsWith(data: Buffer, prefix: Buffer): boolean {
  return data.length >= 4 + prefix.length && data.compare(prefix, 0, prefix.length, 4, 4 + prefix.length) === 0;
}

/** The text after `prefix`, up to a NUL if there is one: a C string, as the server sends it, can't hold one. */
function text(data: Buffer, prefix: Buffer): Buffer {
  const start = 4 + prefix.length;
  const end = data.indexOf(0, start);
  return data.subarray(start, end === -1 ? undefined : end);
}

/** The `challenge` key of an infoResponse's infostring, `\key\value\key\value…`, if it has one. */
function readChallenge(data: Buffer): string | undefined {
  const info = data.toString('latin1', 4 + INFO.length).split(/[\n\0]/)[0]!;
  const fields = info.split('\\');
  for (let i = 1; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'challenge') return fields[i + 1];
  }
  return undefined;
}

function notQuake3(where: string): RconError {
  return new RconError('protocol', `The server at ${where} sent a packet that isn't Quake 3's`);
}
