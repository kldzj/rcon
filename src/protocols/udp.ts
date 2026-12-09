/**
 * A connected UDP socket for the UDP protocols (GoldSrc, Quake 3, BattlEye), and the out-of-band framing that GoldSrc
 * and Quake 3 share.
 */
import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { RconError } from '../errors';
import { address } from './shared';

export interface UdpLinkEvents {
  /** A datagram from the server. */
  packet: [data: Buffer];
  /** The network reported the server unreachable, such as an ICMP port unreachable answer to a packet sent. */
  unreachable: [];
}

/** A UDP socket connected to one address of the server. It never emits `'error'`. */
export interface UdpLink extends EventEmitter<UdpLinkEvents> {
  /** The address and port it is connected to, such as `127.0.0.1:27015` or `[::1]:27015`. */
  readonly remote: string;
  /**
   * Sends one datagram, and does nothing once the link is closed. A failure that means the server can't be reached
   * comes as `'unreachable'`; any other, such as EMSGSIZE for a datagram larger than the system sends, goes to
   * `onError` if given, otherwise it is ignored and the datagram is lost.
   */
  send(packet: Buffer, onError?: (error: NodeJS.ErrnoException) => void): void;
  /** Closes the socket, and resolves once it is closed. Calling it again returns the same promise. */
  close(): Promise<void>;
}

const OOB_HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);

/**
 * A connectionless (out-of-band) packet: four 0xFF bytes, then `text`. A string is taken as Latin-1, a byte per
 * character.
 */
export function oob(text: string | Buffer): Buffer {
  return Buffer.concat([OOB_HEADER, typeof text === 'string' ? Buffer.from(text, 'latin1') : text]);
}

/**
 * Errors with which the socket reports that the server can't be reached: ECONNREFUSED for an ICMP port unreachable
 * answer, and EHOSTUNREACH or ENETUNREACH for a host or network the system can't reach. ECONNRESET is Windows' name
 * for port unreachable, but libuv drops it there, so Node on Windows never reports a closed port. Linux reported each
 * one in CI; macOS reported the answer to a command but not the one to the probe after it. Where none comes, a closed
 * port is found once the probe times out.
 */
const UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * The receive buffer asked for. A game server sends a long reply's packets back to back, and Linux's default buffer
 * (208 KiB) holds only about 90 of GoldSrc's 1,400-byte packets; past that, packets are lost before they are read.
 * The system may cap it lower, which only makes losses in very long bursts likelier.
 */
const RECEIVE_BUFFER = 1024 * 1024;

class Link extends EventEmitter<UdpLinkEvents> implements UdpLink {
  readonly remote: string;
  readonly #socket: Socket;
  #closed: Promise<void> | undefined;

  constructor(socket: Socket, remote: string) {
    super();
    this.remote = remote;
    this.#socket = socket;
    socket.on('message', (data) => this.emit('packet', data));
    socket.on('error', (error) => this.#failed(error));
  }

  send(packet: Buffer, onError?: (error: NodeJS.ErrnoException) => void): void {
    if (this.#closed) return;
    this.#socket.send(packet, (error) => {
      if (error && !this.#failed(error)) onError?.(error);
    });
  }

  close(): Promise<void> {
    this.#closed ??= new Promise<void>((resolve) => this.#socket.close(() => resolve()));
    return this.#closed;
  }

  /** Emits `'unreachable'` for an error that means so, and returns whether the error is handled. */
  #failed(error: Error): boolean {
    if (this.#closed) return true;
    // Other errors, such as ENOBUFS, cost the packet at most: the send's onError gets them, or the protocol's
    // timeouts handle the loss.
    if (!UNREACHABLE.has((error as NodeJS.ErrnoException).code ?? '')) return false;
    this.emit('unreachable');
    return true;
  }
}

/**
 * Resolves `host` to every address it has and tries them in order: for each, a UDP socket is connected to it and
 * `probe` runs on it. Resolves with the first link whose probe succeeds; the others are closed.
 *
 * The probe's signal aborts when `signal` does, or with an RconError of code `refused` when the network reports the
 * address unreachable; the probe must reject promptly then, and must time out on its own. When every address fails,
 * rejects with the most telling of their errors: `auth`, then `protocol`, `timeout` and `refused`. A probe rejected
 * with `auth` ends the search at once, so that no other address gets a password the server rejected: servers ban
 * after repeated failures. Rejects with `signal.reason` as soon as `signal` aborts, with no socket left open.
 */
export async function openUdp(
  host: string,
  port: number,
  probe: (link: UdpLink, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<UdpLink> {
  signal.throwIfAborted();
  const where = address(host, port);
  let addresses: { address: string; family: number }[];
  try {
    addresses = await untilAborted(lookup(host, { all: true }), signal);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw new RconError('refused', `Could not resolve ${host}`, { cause: error });
  }

  const errors: unknown[] = [];
  for (const { address: ip, family } of addresses) {
    const socket = createSocket(family === 6 ? 'udp6' : 'udp4');
    const link = new Link(socket, address(ip, port));
    const attempt = new AbortController();
    const onAbort = () => attempt.abort(signal.reason);
    const onUnreachable = () => attempt.abort(new RconError('refused', `Nothing answers on ${where}`));
    signal.addEventListener('abort', onAbort, { once: true });
    link.on('unreachable', onUnreachable);
    try {
      await connectSocket(socket, port, ip, attempt.signal, where);
      try {
        socket.setRecvBufferSize(RECEIVE_BUFFER);
      } catch {
        // The system's limit is lower; its default buffer has to do.
      }
      await probe(link, attempt.signal);
      return link;
    } catch (error) {
      await link.close();
      if (signal.aborted) throw signal.reason;
      if (error instanceof RconError && error.code === 'auth') throw error;
      errors.push(error);
    } finally {
      signal.removeEventListener('abort', onAbort);
      link.off('unreachable', onUnreachable);
    }
  }
  throw mostTelling(errors) ?? new RconError('refused', `Could not resolve ${host}`);
}

/** Connects the socket, rejecting with `signal.reason` if it aborts first. */
function connectSocket(socket: Socket, port: number, ip: string, signal: AbortSignal, where: string): Promise<void> {
  const connecting = new Promise<void>((resolve, reject) => {
    socket.connect(port, ip, (error?: Error) => {
      if (error) reject(new RconError('refused', `Could not reach ${where}`, { cause: error }));
      else resolve();
    });
  });
  return untilAborted(connecting, signal);
}

/** Settles as `promise` does, or rejects with `signal.reason` as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const RANK: Record<string, number> = { auth: 4, protocol: 3, timeout: 2, refused: 1 };

/** The error that says most about why the server couldn't be reached; anything that isn't an RconError comes first. */
function mostTelling(errors: unknown[]): unknown {
  const rank = (error: unknown) => (error instanceof RconError ? (RANK[error.code] ?? 0) : 5);
  let best: unknown;
  for (const error of errors) if (best === undefined || rank(error) > rank(best)) best = error;
  return best;
}
