import { RconError } from '../errors';

/**
 * The Source rcon packet: a little-endian int32 size, then the int32 id, the int32 type, the body and two NUL bytes.
 * The size counts everything after itself, so it is at least 10 (an empty body).
 */
export interface Packet {
  readonly id: number;
  readonly type: number;
  /** The bytes between the type and the two closing NULs. It can hold NULs itself, as srcds's marker answer does. */
  readonly body: Buffer;
}

/** The smallest size field: the id, the type and the two NULs of an empty body. */
export const MIN_SIZE = 10;
/**
 * The largest size field the reader accepts unless allow() raised it. srcds and Minecraft split long replies far below
 * this (into bodies of 4,096 bytes and 4,096 characters); single and cs2 mode, whose servers send a reply as one packet
 * however long, raise it to a reply's limit once logged in (see source.ts).
 */
export const MAX_SIZE = 4 * 1024 * 1024;
/** What a size the reader doesn't take says, unless allow() named something else for one too large. */
const INVALID_SIZE = 'The server sent a packet with an invalid size; it may not be a Source rcon server';
/** The largest id; the next one after it is 1 again. */
const MAX_ID = 0x7fffffff;

export function encodePacket(id: number, type: number, body: Buffer): Buffer {
  const packet = Buffer.alloc(body.length + 14); // zero-filled, so the two closing NULs are already there
  packet.writeInt32LE(body.length + MIN_SIZE, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  body.copy(packet, 12);
  return packet;
}

/**
 * The id after `id`. Ids run from 1 to 0x7fffffff and then start at 1 again, so they are never 0, which servers use
 * for messages of their own, or -1, which means a rejected password.
 */
export function nextId(id: number): number {
  return id >= 1 && id < MAX_ID ? id + 1 : 1;
}

/** Reassembles packets from a TCP stream, where one chunk can hold part of a packet or several packets. */
export class PacketReader {
  /** Bytes received but not yet returned as packets. */
  #chunks: Buffer[] = [];
  #length = 0;
  #maxSize = MAX_SIZE;
  #tooLarge = INVALID_SIZE;

  /**
   * From now on, takes packets with a size field up to `maxSize`, and throws an RconError with code `protocol` and
   * `message` for a larger one. Neither the size nor any byte received may go into `message`.
   */
  allow(maxSize: number, message: string): void {
    this.#maxSize = maxSize;
    this.#tooLarge = message;
  }

  /**
   * Adds a chunk and returns the packets it completes, in order. Throws an RconError with code `protocol` for a size
   * under 10 or over the largest it takes (4 MiB, unless allow() changed it), after which the stream can't be read any
   * further.
   */
  push(chunk: Buffer): Packet[] {
    if (chunk.length > 0) {
      this.#chunks.push(chunk);
      this.#length += chunk.length;
    }
    const packets: Packet[] = [];
    while (this.#length >= 4) {
      if (this.#chunks[0]!.length < 4) this.#chunks = [Buffer.concat(this.#chunks, this.#length)];
      const size = this.#chunks[0]!.readInt32LE(0);
      // Neither the size nor any other received byte goes into the message.
      if (size < MIN_SIZE) throw new RconError('protocol', INVALID_SIZE);
      if (size > this.#maxSize) throw new RconError('protocol', this.#tooLarge);
      if (this.#length < size + 4) break;
      const packet = this.#take(size + 4);
      packets.push({ id: packet.readInt32LE(4), type: packet.readInt32LE(8), body: packet.subarray(12, size + 2) });
    }
    return packets;
  }

  /** Removes and returns the first `length` bytes. Copies only when they span several chunks. */
  #take(length: number): Buffer {
    const first = this.#chunks[0]!;
    const merged = first.length < length;
    const all = merged ? Buffer.concat(this.#chunks, this.#length) : first;
    const rest = all.subarray(length);
    const later = merged ? [] : this.#chunks.slice(1);
    this.#chunks = rest.length > 0 ? [rest, ...later] : later;
    this.#length -= length;
    return all.subarray(0, length);
  }
}
