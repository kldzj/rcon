/** Helpers for the protocol modules. Not part of the package's exports. */
import { RconError } from '../errors';
import type { Encoding } from '../types';

/**
 * The most bytes one reply may have, over all its packets. A protocol whose reply grows past it ends the session with
 * code `protocol`, so a server can't make the client buffer without limit.
 */
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;

/** `host:port`, with an IPv6 host in brackets, for error messages. */
export function address(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * What every packet of a reply costs against MAX_REPLY_BYTES on top of its bytes, in every protocol: Source's 14-byte
 * header. So a flood of empty packets reaches the limit too.
 */
export const PACKET_COST = 14;

/**
 * A reply's parts, one per packet, counted against a limit as their bytes plus PACKET_COST each. Every protocol
 * collects its replies here, so they all count the same way.
 *
 * The bytes are copied into one buffer that doubles as it fills, up to the limit. So no part keeps a larger network
 * buffer alive, there is no object per packet, and the memory kept stays within twice the counted bytes.
 */
export class ReplyParts {
  #bytes = Buffer.alloc(0);
  #length = 0;
  #cost = 0;

  constructor(readonly limit = MAX_REPLY_BYTES) {}

  /**
   * Whether one more part of `length` bytes stays within the limit. A protocol that learns a part's length before its
   * bytes, as the WebSocket's frames have it, checks this first, so it never buffers a part that can't be added.
   */
  fits(length: number): boolean {
    return this.#cost + length + PACKET_COST <= this.limit;
  }

  /** Adds one packet's part. Returns false once the reply is over the limit: the session then ends with `protocol`. */
  add(part: Buffer): boolean {
    this.#cost += part.length + PACKET_COST;
    if (this.#cost > this.limit) return false;
    const length = this.#length + part.length;
    if (length > this.#bytes.length) {
      // Never past the limit; nothing past #length is ever read, so the unfilled bytes needn't be zeroed.
      const grown = Buffer.allocUnsafe(Math.min(this.limit, Math.max(length, this.#bytes.length * 2, 4096)));
      this.#bytes.copy(grown, 0, 0, this.#length);
      this.#bytes = grown;
    }
    part.copy(this.#bytes, this.#length);
    this.#length = length;
    return true;
  }

  /** The parts joined, without a copy: valid until the next add(). */
  bytes(): Buffer {
    return this.#bytes.subarray(0, this.#length);
  }

  /**
   * Joins the parts as bytes and decodes them once, so a character split between two parts stays whole. Throws an
   * RconError with code `protocol` if that fails; the caller ends the session with it instead of throwing out of a
   * socket listener.
   */
  decode(encoding: Encoding): string {
    try {
      return this.#bytes.subarray(0, this.#length).toString(encoding);
    } catch (error) {
      throw new RconError('protocol', 'The reply could not be decoded', { cause: error });
    }
  }
}
