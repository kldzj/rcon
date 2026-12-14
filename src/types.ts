import type { RconError } from './errors';

/** How the byte protocols turn text into bytes and back. Old GoldSrc and Quake 3 servers often send Latin-1. */
export type Encoding = 'utf8' | 'latin1';

/** Something the server sent on its own, such as chat or a log line. */
export interface RconMessage {
  readonly text: string;
  /** The protocol's own label for the message, such as Rust's `Chat` or `Generic`. */
  readonly type?: string;
}

/**
 * What a protocol's session gets from the connection. Every `open()` gets a fresh context, so calls from an old
 * session after a reconnect are ignored.
 */
export interface ProtocolContext {
  readonly host: string;
  readonly port: number;
  readonly password: string;
  readonly encoding: Encoding;
  /** The server sent something on its own. */
  message(message: RconMessage): void;
  /**
   * This session is gone: the connection then reconnects or closes. The first call wins, later calls are ignored.
   * Use code `auth` when the server rejected the password, which closes the connection instead of reconnecting.
   *
   * `{ reconnect: false }` ends the connection for good, as `auth` does, whatever the error's code: for a server that
   * logging in again can't help, such as one that speaks another variant of the protocol. The connection doesn't
   * reconnect, closes with `error`, and fails the commands still in its queue with it. Once handed to
   * `ProtocolSession.send()`, a command is in flight, even if the protocol hasn't written it yet. In-flight commands
   * fail with code `closed` and `error` as the `cause`, or with `error` itself for `auth`. They are never replayed
   * after a reconnect, as the server may have run them. Called while a reconnect logs in, it ends the
   * reconnecting. Only `false` ends the connection: without it, or with `true`, the connection's own `reconnect`
   * option decides. Code `auth` ends it whatever either option says.
   */
  drop(error: RconError, options?: { readonly reconnect?: boolean }): void;
}

/** One logged-in connection to the server, as a protocol's `open()` returns it. */
export interface ProtocolSession {
  /** How many commands may wait for their reply at once: a positive whole number, or `Infinity`. */
  readonly maxInFlight: number;
  /**
   * Sends `command` and resolves with its full reply, decoded and without protocol framing.
   *
   * `signal` aborts with an RconError of code 'timeout' when the command timed out; with an RconError of code
   * 'closed' on close(), or on a drop, whose error is then its `cause`; with the drop's own error when its code is
   * 'auth', a rejected password; or with the caller's own reason. Reject when it aborts and discard the command's late
   * output. The caller's send() has rejected by then, but the command counts as in flight until the returned promise
   * settles, so reject at once unless the next command has to wait, as Quake 3's waits until a probe is answered.
   * Rejecting with code 'auth' ends the session, as `drop()` with that error would, so no other command goes out with
   * a rejected password.
   */
  send(command: string, signal: AbortSignal): Promise<string>;
  /** Closes the connection to the server and resolves once it is closed. Must not wait on the server indefinitely. */
  close(): Promise<void>;
}

/**
 * A protocol, built in or custom: it logs in, matches replies to commands and reports drops and messages.
 *
 * A protocol object holds no state of a connection: whatever a connection needs, such as ids or echo tokens, belongs to
 * the session `open()` returns, which every connect and reconnect gets anew. Any number of connections may share one
 * protocol object, at once or one after another, as all connections through a preset do; so it must never let one
 * connection learn or change anything of another. State that has to outlive a session, such as a rate limit the server
 * keeps per client address, belongs to the server it concerns, never to the protocol object.
 */
export interface RconProtocol {
  readonly name: string;
  /**
   * Throws a TypeError or RangeError for a password this protocol can't carry in `encoding`, the connection's. Runs in
   * connect(), before anything is sent.
   */
  checkPassword?(password: string, encoding: Encoding): void;
  /**
   * Throws a TypeError or RangeError for a command this protocol can't carry in `encoding`, the connection's. Runs in
   * send(), before the command is queued, so the error comes at once. `password` is the connection's, for protocols
   * that put it in every command's packet, where it takes room from the command; the error must never contain it.
   */
  checkCommand?(command: string, encoding: Encoding, password: string): void;
  /**
   * Connects and logs in, resolving only once the login is verified. Rejects with an RconError; `signal` aborts with
   * an RconError of code 'timeout' when `connectTimeout` runs out, or with the reason the caller gave.
   */
  open(context: ProtocolContext, signal: AbortSignal): Promise<ProtocolSession>;
}

/** How reconnecting after a drop backs off. */
export interface ReconnectOptions {
  /**
   * Milliseconds before the first attempt; doubled for each further one. After a session that stayed up for less than
   * `maxDelay`, the waits go on from the last reconnect's instead of starting again here. Default 1000.
   */
  initialDelay?: number;
  /**
   * The most milliseconds between two attempts, and how long a session must stay up for the next drop's waits to start
   * again at `initialDelay`. Default 30 000.
   */
  maxDelay?: number;
  /**
   * Attempts before the connection closes with the last one's error. Default `Infinity`. Each failed attempt before the
   * last emits `reconnectFailed`.
   */
  maxAttempts?: number;
}

/** The protocols this package ships. */
export type ProtocolName = 'source' | 'goldsrc' | 'quake3' | 'battleye' | 'webrcon';

/** `'reconnecting'` lasts from a drop until the next login or the final `close`. */
export type RconState = 'open' | 'reconnecting' | 'closed';

/** A reconnect attempt that failed, with another to follow: what the `reconnectFailed` event carries. */
export interface ReconnectFailure {
  /** Which attempt since the drop failed, from 1. */
  readonly attempt: number;
  /** Why: the error connect() would have rejected with, with its code and message. It never holds the password. */
  readonly error: RconError;
  /** Milliseconds until the next attempt. */
  readonly delay: number;
}

/** The events of a connection. There is no `'error'` event: failures arrive through promises and these events. */
export interface RconEvents {
  /** The server sent something on its own. */
  message: [message: RconMessage];
  /**
   * The connection dropped. Reconnecting starts next, if enabled, unless it can't help: after a rejected password, or
   * a server that speaks another variant of the protocol. Then `close` follows with the same error.
   */
  disconnect: [error: RconError];
  /**
   * A reconnect attempt failed, and the next follows after `failure.delay` ms. One after which none follows, the last
   * of `maxAttempts` or one that ended for good, as a rejected password does, emits `close` with its error instead.
   * Some servers can't tell a wrong password from a restart: Rust closes the connection without a byte for both, and
   * bans the address for 5 minutes after 5 failed logins. To stop, call close() from here, or give
   * `reconnect.maxAttempts`.
   */
  reconnectFailed: [failure: ReconnectFailure];
  /** Logged in again after a drop. */
  reconnect: [];
  /** Final: `undefined` after `close()`, otherwise the reason. */
  close: [error: RconError | undefined];
}
