import { RconError } from '../src/index';
import type { Encoding, ProtocolContext, ProtocolSession, RconErrorCode, RconProtocol } from '../src/index';

/**
 * A scripted result for one `open()`:
 * - `'ok'` opens a session;
 * - `{ fail: code }` rejects with an RconError of that code;
 * - `'hang'` never settles and ignores its signal, like a protocol whose server never answers;
 * - `{ after: promise }` opens a session once `promise` settles.
 */
export type OpenScript = 'ok' | 'hang' | { fail: RconErrorCode } | { after: Promise<unknown> };

export interface FakeProtocolOptions {
  /** The sessions' `maxInFlight`. Default 1. */
  maxInFlight?: number;
  checkPassword?(password: string, encoding: Encoding): void;
  checkCommand?(command: string, encoding: Encoding, password: string): void;
}

/**
 * A scriptable protocol for the core's tests. It uses only the package's public protocol interface, as a custom
 * protocol would, so it doubles as the custom-protocol test.
 */
export class FakeProtocol implements RconProtocol {
  readonly name = 'fake';
  /** Scripted results, used up one per `open()`; when empty, `open()` succeeds. */
  opens: OpenScript[] = [];
  /** How many times `open()` was called. */
  opened = 0;
  /** Each `open()`'s context and signal, in order. */
  readonly contexts: ProtocolContext[] = [];
  readonly signals: AbortSignal[] = [];
  readonly sessions: FakeSession[] = [];
  /** Every command any session received, in order. */
  readonly sent: string[] = [];
  readonly checkPassword?: (password: string, encoding: Encoding) => void;
  readonly checkCommand?: (command: string, encoding: Encoding, password: string) => void;
  readonly #maxInFlight: number;

  constructor(options: FakeProtocolOptions = {}) {
    this.#maxInFlight = options.maxInFlight ?? 1;
    if (options.checkPassword) this.checkPassword = options.checkPassword;
    if (options.checkCommand) this.checkCommand = options.checkCommand;
  }

  /** The latest session. */
  get session(): FakeSession {
    const session = this.sessions.at(-1);
    if (!session) throw new Error('no session was opened yet');
    return session;
  }

  async open(context: ProtocolContext, signal: AbortSignal): Promise<ProtocolSession> {
    this.opened++;
    this.contexts.push(context);
    this.signals.push(signal);
    const script = this.opens.shift() ?? 'ok';
    if (script === 'hang') return new Promise<never>(() => {});
    if (typeof script === 'object' && 'fail' in script) {
      throw new RconError(script.fail, `fake open failed with ${script.fail}`);
    }
    if (typeof script === 'object') await script.after;
    const session = new FakeSession(this, context, this.#maxInFlight);
    this.sessions.push(session);
    return session;
  }
}

interface Pending {
  readonly command: string;
  readonly resolve: (reply: string) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

export class FakeSession implements ProtocolSession {
  /** The commands this session received, in order. */
  readonly sent: string[] = [];
  /** Each command whose signal aborted, with the abort reason. */
  readonly aborted: { command: string; reason: unknown }[] = [];
  /** The most commands that were in flight at once. */
  peakInFlight = 0;
  closed = false;
  readonly #protocol: FakeProtocol;
  readonly #pending: Pending[] = [];

  constructor(
    protocol: FakeProtocol,
    readonly context: ProtocolContext,
    readonly maxInFlight: number,
  ) {
    this.#protocol = protocol;
  }

  /** The commands waiting for their reply, in the order they were sent. */
  get pending(): string[] {
    return this.#pending.map((entry) => entry.command);
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    this.sent.push(command);
    this.#protocol.sent.push(command);
    return new Promise<string>((resolve, reject) => {
      const entry: Pending = {
        command,
        resolve,
        reject,
        signal,
        onAbort: () => {
          this.#take(entry);
          this.aborted.push({ command, reason: signal.reason });
          reject(signal.reason);
        },
      };
      this.#pending.push(entry);
      this.peakInFlight = Math.max(this.peakInFlight, this.#pending.length);
      if (signal.aborted) entry.onAbort();
      else signal.addEventListener('abort', entry.onAbort, { once: true });
    });
  }

  /** Answers the oldest pending `command` with `text`. */
  reply(command: string, text: string): void {
    this.#take(this.#find(command)).resolve(text);
  }

  /** Rejects the oldest pending `command` with an RconError of `code`. */
  fail(command: string, code: RconErrorCode): void {
    this.#take(this.#find(command)).reject(new RconError(code, `fake command failed with ${code}`));
  }

  /** Reports this session as dropped, with drop()'s `options` if given, and returns the error it reported. */
  dropNow(code: RconErrorCode, options?: Parameters<ProtocolContext['drop']>[1]): RconError {
    const error = new RconError(code, `fake drop with ${code}`);
    if (options === undefined) this.context.drop(error);
    else this.context.drop(error, options);
    return error;
  }

  /** Reports a message the server sent on its own. */
  message(text: string, type?: string): void {
    this.context.message(type === undefined ? { text } : { text, type });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  #find(command: string): Pending {
    const entry = this.#pending.find((pending) => pending.command === command);
    if (!entry) throw new Error(`"${command}" is not pending; pending: ${JSON.stringify(this.pending)}`);
    return entry;
  }

  #take(entry: Pending): Pending {
    this.#pending.splice(this.#pending.indexOf(entry), 1);
    entry.signal.removeEventListener('abort', entry.onAbort);
    return entry;
  }
}
