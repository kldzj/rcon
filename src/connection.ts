import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { backoffDelay } from './backoff';
import { isRconErrorCode, RconError } from './errors';
import { address } from './protocols/shared';
import type {
  Encoding,
  ProtocolContext,
  ProtocolSession,
  RconEvents,
  RconProtocol,
  RconState,
  ReconnectOptions,
} from './types';

/** The longest delay setTimeout takes; Node runs longer ones after 1 ms, with a warning. */
export const MAX_DELAY = 2_147_483_647;

/** The validated options a connection runs on, as connect() builds them. */
export interface ConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly password: string;
  readonly protocol: RconProtocol;
  readonly encoding: Encoding;
  readonly timeout: number;
  readonly connectTimeout: number;
  readonly reconnect: Required<ReconnectOptions> | false;
}

/** Throws a TypeError unless `value` is a usable number of milliseconds for a timer. */
export function checkDelay(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !(value > 0 && value <= MAX_DELAY)) {
    throw new TypeError(`${name} must be a positive number of milliseconds, at most ${MAX_DELAY}`);
  }
}

/**
 * Throws a TypeError if `text` has a character that `encoding` can't carry. Latin-1 holds U+0000 to U+00FF only, and
 * Node would silently turn anything above into another byte. The message never quotes `text`, which can be a password.
 */
export function checkEncodable(what: 'password' | 'command', text: string, encoding: Encoding): void {
  if (encoding === 'latin1' && /[^\u0000-\u00ff]/.test(text)) {
    throw new TypeError(`The ${what} has a character above U+00FF, which encoding 'latin1' can't carry`);
  }
}

/** One command from send() until it settles. */
interface Command {
  readonly text: string;
  readonly resolve: (reply: string) => void;
  readonly reject: (error: unknown) => void;
  /** The signal the session gets for this command. */
  readonly controller: AbortController;
  /** The caller's signal, if any, and the listener on it. */
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  timer: NodeJS.Timeout | undefined;
  /** Handed to ProtocolSession.send(), which may still be waiting to write it. */
  dispatched: boolean;
  settled: boolean;
}

/** One open() and, once it succeeds, its session. Each open() gets a fresh one, so a stale drop() is ignored. */
interface Generation {
  /** Aborts the pending open(). */
  readonly controller: AbortController;
  readonly inFlight: Set<Command>;
  session: ProtocolSession | undefined;
  /** The session's maxInFlight, read once when it opened. */
  maxInFlight: number;
  /** When the session opened, by performance.now(). */
  openedAt: number;
  /** Set by a drop that ends the connection for good: `auth`, or `drop(error, { reconnect: false })`. */
  final: boolean;
  /** False once its open() failed, it dropped or the connection closed: then its context's calls are ignored. */
  live: boolean;
}

let openRcon: (config: ConnectionConfig, signal: AbortSignal | undefined) => Promise<Rcon>;

/** Opens a connection and resolves once the protocol has logged in. connect() checks the options first. */
export function openConnection(config: ConnectionConfig, signal?: AbortSignal): Promise<Rcon> {
  return openRcon(config, signal);
}

type EventName = keyof RconEvents;
type Emission<K extends EventName = EventName> = { [E in K]: [event: E, ...args: RconEvents[E]] }[K];
// Separate the zero-argument overload to stay assignable to Node's generic EventEmitter.
type EmptyEvent = Extract<Emission, [EventName]>[0];
// Node 26 includes the two listener lifecycle events in addition to the connection's events.
type ListenerEvent = Extract<'newListener' | 'removeListener', ReturnType<EventEmitter<RconEvents>['eventNames']>[number]>;
type ListenerArgs = Parameters<EventEmitter['on']>;
type Subscribe<T> = {
  (event: ListenerEvent, listener: (this: T, ...args: ListenerArgs) => void): T;
  (event: EmptyEvent, listener: (this: T) => void): T;
  <K extends EventName>(event: K, listener: (this: T, ...args: RconEvents[K]) => void): T;
};

/**
 * A connection to a game server's rcon, as connect() returns it. Commands queue up and run as the protocol allows;
 * after a drop it reconnects by itself unless `reconnect: false` was given. It never emits an `'error'` event.
 */
export class Rcon extends EventEmitter<RconEvents> {
  // Node 26's EventEmitter<T> accepts unknown names. Check subscriptions and emissions here.
  // Keep Node's inspection and removal methods paired: off() accepts what listeners() returns.
  declare on: Subscribe<this>;
  declare once: Subscribe<this>;
  declare addListener: Subscribe<this>;
  declare prependListener: Subscribe<this>;
  declare prependOnceListener: Subscribe<this>;
  declare emit: {
    (event: ListenerEvent, ...args: ListenerArgs): boolean;
    (event: EmptyEvent): boolean;
    <K extends EventName>(...args: Emission<K>): boolean;
  };

  readonly host: string;
  readonly port: number;
  /** The protocol's name, such as `'source'`. */
  readonly protocol: string;
  readonly #config: ConnectionConfig;
  /** 'closed' until the first login succeeds; connect() returns the connection only then. */
  #state: RconState = 'closed';
  #current: Generation | undefined;
  /** Commands still waiting for a protocol slot, oldest first. */
  readonly #queue: Command[] = [];
  readonly #closingSessions = new Set<Promise<void>>();
  /** Stops the backoff wait and the open() of the current reconnect. */
  #reconnecting: AbortController | undefined;
  /**
   * The backoff waits since a session last stayed up for maxDelay, or since connect(): the next wait is the one after.
   * So a server that takes the login and drops at once is tried less and less often, not every initialDelay.
   */
  #backoff = 0;
  #closing: Promise<void> | undefined;

  static {
    openRcon = async (config, signal) => {
      const rcon = new Rcon(config);
      await rcon.#open(signal, () => (rcon.#state = 'open'));
      return rcon;
    };
  }

  private constructor(config: ConnectionConfig) {
    super();
    this.#config = config;
    this.host = config.host;
    this.port = config.port;
    this.protocol = config.protocol.name;
  }

  /** `'open'`, `'reconnecting'` after a drop, or `'closed'` for good. */
  get state(): RconState {
    return this.#state;
  }

  /**
   * Sends `command` and resolves with its full reply. Commands that can't be sent yet wait in a queue; `timeout`
   * counts from this call, queue time included. Rejects with an RconError, with `signal.reason` when `signal` aborts,
   * or with a TypeError or RangeError, before anything is sent, for a command the protocol can't carry.
   */
  async send(command: string, options: { timeout?: number; signal?: AbortSignal } = {}): Promise<string> {
    if (typeof command !== 'string') throw new TypeError('The command must be a string');
    if (typeof options !== 'object' || options === null) throw new TypeError('The options must be an object');
    const { timeout = this.#config.timeout, signal } = options;
    checkDelay('timeout', timeout);
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
    checkEncodable('command', command, this.#config.encoding);
    this.#config.protocol.checkCommand?.(command, this.#config.encoding, this.#config.password);
    signal?.throwIfAborted();
    if (this.#state === 'closed') throw new RconError('closed', 'The connection is closed');

    return new Promise<string>((resolve, reject) => {
      const entry: Command = {
        text: command,
        resolve,
        reject,
        controller: new AbortController(),
        signal,
        onAbort: () => this.#fail(entry, signal?.reason),
        timer: undefined,
        dispatched: false,
        settled: false,
      };
      const timedOut = () => this.#fail(entry, new RconError('timeout', `No reply within ${timeout} ms`));
      entry.timer = setTimeout(timedOut, timeout);
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.#queue.push(entry);
      this.#pump();
    });
  }

  /**
   * Closes the connection for good: stops reconnecting, rejects every waiting command with code `closed`, and
   * resolves once the protocol's session is closed. Calling it again returns the same promise.
   */
  close(): Promise<void> {
    return this.#closeWith(undefined);
  }

  /** Calls close(), so `await using rcon = await connect(…)` closes the connection at the end of the block. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /**
   * With `EventEmitter.captureRejections` set for the whole process, Node calls this for a listener's rejected promise
   * instead of emitting `'error'`; `super({ captureRejections: false })` can't turn the setting off, as Node takes only
   * `true` from the option. The rejection is left unhandled, as it is without the setting. The connection's own events
   * don't go through emit() (see #emit), so this is for emit() called from outside.
   */
  [EventEmitter.captureRejectionSymbol](error: unknown, ..._event: unknown[]): void {
    void Promise.reject(error);
  }

  /** Runs the protocol's open() under `connectTimeout`; on success makes it the current session and calls `onOpen`. */
  #open(signal: AbortSignal | undefined, onOpen: () => void): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { host, port, password, encoding, protocol, connectTimeout } = this.#config;
    const controller = new AbortController();
    const generation: Generation = {
      controller,
      inFlight: new Set(),
      session: undefined,
      maxInFlight: 0,
      openedAt: 0,
      final: false,
      live: true,
    };
    const context: ProtocolContext = {
      host,
      port,
      password,
      encoding,
      message: (message) => {
        if (generation.live) this.#emit('message', message);
      },
      drop: (error, options) => this.#drop(generation, error, options?.reconnect === false),
    };
    this.#current = generation;

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const where = address(host, port);
        const message = `Could not connect and log in to ${where} within ${connectTimeout} ms`;
        controller.abort(new RconError('timeout', message));
      }, connectTimeout);
      const onOuterAbort = () => controller.abort(signal?.reason);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onOuterAbort);
        controller.signal.removeEventListener('abort', onAbort);
      };
      const fail = (error: unknown) => {
        done();
        generation.live = false;
        reject(error);
      };
      const onAbort = () => fail(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      signal?.addEventListener('abort', onOuterAbort, { once: true });

      let opening: Promise<ProtocolSession>;
      try {
        opening = Promise.resolve(protocol.open(context, controller.signal));
      } catch (error) {
        opening = Promise.reject(error);
      }
      opening.then(
        (session) => {
          if (!generation.live) return this.#closeSession(session);
          try {
            generation.maxInFlight = checkSession(session);
          } catch (error) {
            this.#closeSession(session); // calls its close() if it has one, so a half-made socket isn't leaked
            const message = `The ${protocol.name} protocol opened an unusable session`;
            return fail(new RconError('protocol', message, { cause: error }));
          }
          done();
          generation.session = session;
          generation.openedAt = performance.now();
          onOpen();
          resolve();
        },
        (error: unknown) => {
          if (!generation.live) return;
          const message = `The ${protocol.name} protocol failed to connect`;
          fail(asRconError(error, () => new RconError('protocol', message, { cause: error })));
        },
      );
    });
  }

  /** Sends queued commands while the session has room. */
  #pump(): void {
    const generation = this.#current;
    const session = generation?.session;
    if (!generation || !session) return;
    while (
      this.#state === 'open' &&
      generation.live &&
      this.#queue.length > 0 &&
      generation.inFlight.size < generation.maxInFlight
    ) {
      this.#dispatch(this.#queue.shift()!, generation, session);
    }
  }

  #dispatch(entry: Command, generation: Generation, session: ProtocolSession): void {
    entry.dispatched = true;
    generation.inFlight.add(entry);
    let reply: Promise<string>;
    try {
      reply = Promise.resolve(session.send(entry.text, entry.controller.signal));
    } catch (error) {
      reply = Promise.reject(error);
    }
    // The command holds its place in flight until the session settles it, even when it timed out or was cancelled.
    void reply
      .then(
        (text) => this.#succeed(entry, text),
        (error: unknown) => {
          const failure = sendError(error, this.#config.protocol.name);
          // A rejected password ends the session, also when the protocol didn't call drop() first: otherwise the next
          // command would go out with the password the server rejected, and servers ban after repeated failures.
          const rejectedPassword = failure instanceof RconError && failure.code === 'auth';
          if (rejectedPassword && generation.live) this.#drop(generation, failure);
          this.#fail(entry, failure, false);
        },
      )
      .finally(() => {
        generation.inFlight.delete(entry);
        this.#pump();
      });
  }

  #succeed(entry: Command, reply: string): void {
    if (this.#settle(entry)) entry.resolve(reply);
  }

  /** Rejects the command, and unless the session itself failed it, aborts the session's signal for it. */
  #fail(entry: Command, error: unknown, abortSession = true): void {
    if (!this.#settle(entry)) return;
    if (entry.dispatched && abortSession) entry.controller.abort(error);
    entry.reject(error);
  }

  /** Marks the command settled and drops its timer, listener and place in the queue. False if it already was. */
  #settle(entry: Command): boolean {
    if (entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
    const queued = entry.dispatched ? -1 : this.#queue.indexOf(entry);
    if (queued !== -1) this.#queue.splice(queued, 1);
    return true;
  }

  /** The protocol reported a session gone: fail what it had in flight, then reconnect or close. */
  #drop(generation: Generation, reported: unknown, forGood = false): void {
    if (!generation.live) return;
    generation.live = false;
    const error = asRconError(reported, () => new RconError('closed', 'The connection dropped', { cause: reported }));
    // A rejected password is never retried: servers ban after repeated failures. Nor is a drop the protocol says
    // logging in again can't help, such as a server that speaks another variant of the protocol.
    generation.final = forGood || error.code === 'auth';
    const session = generation.session;
    if (!session) return generation.controller.abort(error); // still opening: open() fails with this error

    // The protocol may already have written any command in flight. Never replay it on a new session.
    const inFlightError =
      error.code === 'auth'
        ? error
        : new RconError('closed', 'The connection dropped before the reply arrived', { cause: error });
    for (const entry of generation.inFlight) this.#fail(entry, inFlightError);
    this.#closeSession(session);

    if (this.#config.reconnect === false || generation.final) {
      void this.#closeWith(error, generation.final);
      this.#emit('disconnect', error);
      return;
    }
    // After a session that stayed up for maxDelay, the backoff starts afresh; after a shorter one it goes on.
    if (performance.now() - generation.openedAt >= this.#config.reconnect.maxDelay) this.#backoff = 0;
    this.#state = 'reconnecting';
    this.#emit('disconnect', error);
    if (this.#state === 'reconnecting') void this.#reconnect(this.#config.reconnect, error);
  }

  /**
   * Tries to log in again, with backoff. A failed attempt with another to follow emits `reconnectFailed`; the last one,
   * or one that ended for good (#drop), closes the connection with its error. Attempts count from 1 at each drop; the
   * waits go on from the last reconnect's unless the session between them stayed up for maxDelay (#backoff).
   */
  async #reconnect(options: Required<ReconnectOptions>, lastError: RconError): Promise<void> {
    const controller = new AbortController();
    this.#reconnecting = controller;
    let delay = this.#nextDelay(options);
    let final = false;
    for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
      try {
        await sleep(delay, undefined, { signal: controller.signal });
        await this.#open(controller.signal, () => {
          this.#state = 'open';
          this.#reconnecting = undefined;
          this.#emit('reconnect');
          this.#pump();
        });
        return;
      } catch (error) {
        if (controller.signal.aborted) return; // closed meanwhile
        lastError = error as RconError; // #open() rejects with RconErrors, apart from its signal's reason
        // #current is this attempt's generation: #open() sets it before anything can fail.
        final = lastError.code === 'auth' || this.#current?.final === true;
        if (final || attempt === options.maxAttempts) break;
        delay = this.#nextDelay(options);
        this.#emit('reconnectFailed', Object.freeze({ attempt, error: lastError, delay }));
        if (controller.signal.aborted) return; // close() from a listener
      }
    }
    void this.#closeWith(lastError, final);
  }

  /** The wait before the next reconnect attempt: one step further in the backoff. */
  #nextDelay(options: Required<ReconnectOptions>): number {
    this.#backoff++;
    return Math.min(backoffDelay(this.#backoff, options), MAX_DELAY);
  }

  /** With `final`, the reason ends the connection for good and also fails the commands still in its queue. */
  #closeWith(reason: RconError | undefined, final = false): Promise<void> {
    this.#closing ??= this.#shutdown(reason, final);
    return this.#closing;
  }

  #shutdown(reason: RconError | undefined, final: boolean): Promise<void> {
    this.#state = 'closed';
    const closed = new RconError('closed', 'The connection was closed');
    this.#reconnecting?.abort(closed);
    const generation = this.#current;
    if (generation?.live) {
      generation.live = false;
      if (!generation.session) generation.controller.abort(closed);
      for (const entry of generation.inFlight) this.#fail(entry, closed);
      if (generation.session) this.#closeSession(generation.session);
    }
    const queuedError =
      reason === undefined
        ? closed
        : final
          ? reason
          : new RconError('closed', 'The connection closed before the command was sent', { cause: reason });
    for (const entry of [...this.#queue]) this.#fail(entry, queuedError);
    return Promise.all(this.#closingSessions).then(() => this.#emit('close', reason));
  }

  /** Waits at most `connectTimeout` for the session's close(), so close() settles even if the protocol's doesn't. */
  #closeSession(session: ProtocolSession): void {
    let timer: NodeJS.Timeout | undefined;
    const closed = (async () => session.close())().catch(() => {}); // the session is gone either way
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.#config.connectTimeout)));
    const closing: Promise<void> = Promise.race([closed, limit]).finally(() => {
      clearTimeout(timer);
      this.#closingSessions.delete(closing);
    });
    this.#closingSessions.add(closing);
  }

  /**
   * Calls each listener in its own try/catch, in order and with the connection as `this`, as emit() would. So a
   * throwing listener stops neither a state change half-way nor the listeners after it; its error is rethrown as
   * uncaught. rawListeners() is a copy, as emit() takes one, with the wrappers of once() listeners, which remove
   * themselves when called.
   */
  #emit<K extends keyof RconEvents>(event: K, ...args: RconEvents[K]): void {
    for (const listener of this.rawListeners(event)) {
      try {
        Reflect.apply(listener, this, args);
      } catch (error) {
        process.nextTick(() => {
          throw error;
        });
      }
    }
  }
}

/** Returns the session's maxInFlight; throws unless `session` is a usable ProtocolSession, whatever open() gave. */
function checkSession(session: unknown): number {
  if (typeof session !== 'object' || session === null) throw new TypeError('open() did not resolve to an object');
  const { send, close, maxInFlight } = session as Partial<ProtocolSession>;
  if (typeof send !== 'function' || typeof close !== 'function') throw new TypeError('send or close is not a function');
  const whole = typeof maxInFlight === 'number' && Number.isInteger(maxInFlight) && maxInFlight >= 1;
  if (!whole && maxInFlight !== Infinity) throw new TypeError('maxInFlight is not a whole number from 1, or Infinity');
  return maxInFlight;
}

/** An RconError as is; one from another copy of this package keeps its code, so `auth` still stops reconnecting. */
function asRconError(error: unknown, fallback: () => RconError): RconError {
  if (error instanceof RconError) return error;
  if (error instanceof Error && error.name === 'RconError') {
    const { code } = error as { code?: unknown };
    if (isRconErrorCode(code)) return new RconError(code, error.message, { cause: error });
  }
  return fallback();
}

/** What send() rejects with when the session failed a command: argument errors as they are, the rest as RconErrors. */
function sendError(error: unknown, protocol: string): unknown {
  if (error instanceof TypeError || error instanceof RangeError) return error;
  const message = `The ${protocol} protocol failed to send the command`;
  return asRconError(error, () => new RconError('protocol', message, { cause: error }));
}
