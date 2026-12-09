/**
 * Client-side pacing for Quake 3 servers, which drop connectionless packets over a leaky bucket per client address.
 *
 * From ioquake3 (github.com/ioquake/ioq3 at 52088b9, 2026-11-04), code/server/sv_main.c:
 * - SVC_RemoteCommand, SVC_Info and SVC_Status each start with `SVC_RateLimitAddress(from, 10, 1000)`, and drop the
 *   packet without an answer when it says so. SVC_BucketForAddress keeps one bucket per client IP, without the port,
 *   so rcon and getinfo share it, and so does every socket of this process.
 * - SVC_RateLimit's arithmetic, on `leakyBucket_t { int lastTime; signed char burst; }`, where `burst` counts packets
 *   and `now` is Sys_Milliseconds():
 *
 *       interval = now - lastTime; expired = interval / period; expiredRemainder = interval % period;
 *       if (expired > burst || interval < 0) { burst = 0; lastTime = now; }
 *       else { burst -= expired; lastTime = now - expiredRemainder; }
 *       if (burst < limit) { burst++; let it in } else drop it;
 *
 *   So a packet goes in while fewer than `limit` are counted, and one is forgotten every `period` ms, on a phase that
 *   starts at the packet that found the bucket empty (expired > burst). A dropped packet isn't counted.
 * - SVC_BucketForAddress gives a new address a bucket with `lastTime = now; burst = 0`, and to find one it reclaims a
 *   bucket idle for over `burst * period`. So after such an idle, the server may count the client's next packet in a
 *   new bucket, whose phase starts at that packet.
 *
 * What that lets in: when the k-th packet after one that started a phase arrives, `elapsed` ms after it, the bucket
 * counts `k - floor(elapsed / period)`, so it goes in if `elapsed >= (k + 1 - limit) × period`. So the server takes
 * every packet as long as any `n` packets in a row, `n` more than `limit`, arrive at least `(n - limit) × period`
 * apart, first to last: whatever its phase, and whether or not it reclaimed its bucket.
 *
 * The client can't see when the server takes a packet, only when it sent it, and the network delays some packets more
 * than others. So TokenBucket keeps `n > burst` packets in a row at least `(n - burst) × refill + margin` apart when
 * they are sent: as long as no packet is delayed `margin` more than one sent before it, they arrive far enough apart.
 * Packets within a burst can go at once, as the server takes them whatever their order.
 *
 * But the server counts a packet when it handles it (Sys_Milliseconds() then), and it handles one at a time: while a
 * command runs, such as `map` loading for seconds, what arrives queues up, and is counted all at once when it is done.
 * The client learns of that only from the answers. So once the server answers a packet, the packet and every one that
 * went before it, from any connection, count from then instead, if they weren't answered yet: the server handled them
 * in that order, by then. Each moves to the end of the order the bucket counts in, as the server counted the packets
 * between before it. See Sent.answered().
 *
 * Some servers also drop an rcon packet that comes too soon after the last one they took, from anyone: Urban Terror 4.3
 * within 180 ms (600 for a wrong password), Enemy Territory 2.60b within 500 ms (SVC_RemoteCommand's `static
 * lasttime`). With a `gap`, each packet goes at least the gap and the margin after the last one counted, which an
 * answer moves to its arrival, as it moves the packets it answers.
 */
import { MAX_DELAY } from '../connection';

/**
 * How much more the network, and the server's own frame, may delay a packet than one sent before it, in milliseconds,
 * without the server dropping it. It delays only packets beyond a burst; it costs latency, not throughput, as long as
 * `(burst - 1) × refill` is longer, as with ioquake3's limit.
 */
export const ARRIVAL_MARGIN = 100;

export interface TokenBucketOptions {
  /** Milliseconds the server wants between two packets, whatever the burst. Default 0: none. */
  readonly gap?: number;
  /** See ARRIVAL_MARGIN, the default. */
  readonly margin?: number;
  /** The clock, in milliseconds. Default `performance.now()`. */
  readonly now?: () => number;
  /**
   * Runs once the bucket is as good as new, nobody waits, and every packet was answered or released, so that a registry
   * can forget it.
   */
  readonly onIdle?: () => void;
}

/** A packet the bucket counts, from `time`: when it went, or once the server answered it, then. */
interface Counted {
  time: number;
}

/**
 * The packets a take let go. Tell the bucket once the server answers them, or once no answer will come that this
 * process could see.
 */
export class Sent {
  readonly #bucket: TokenBucket;
  /** @internal */
  readonly packets: readonly Counted[];

  /** @internal */
  constructor(bucket: TokenBucket, packets: readonly Counted[]) {
    this.#bucket = bucket;
    this.packets = packets;
  }

  /**
   * The server answered these packets, or one it handled after them, just now. So it handled them, and every packet
   * that went to it before them, by now: those not answered yet count from now, after every other packet.
   */
  answered(): void {
    this.#bucket.answered(this);
  }

  /**
   * No answer to these packets will come that this process could see, or they never went: they count from when they
   * were let go, and the bucket no longer waits for their answer to forget itself.
   */
  released(): void {
    this.#bucket.released(this);
  }
}

interface Waiter {
  /** How many packets it sends. */
  readonly cost: number;
  readonly signal: AbortSignal;
  readonly resolve: (sent: Sent) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
}

/**
 * The packets this process sent a server, and when the next may go: `take()` resolves when the server won't drop it.
 * Takes are granted in order.
 */
export class TokenBucket {
  readonly #burst: number;
  readonly #refill: number;
  readonly #gap: number;
  readonly #margin: number;
  readonly #now: () => number;
  readonly #onIdle: () => void;
  /** How many packets went. In the order they count in, the i-th is number i. */
  #sent = 0;
  /**
   * The last `burst` packets in that order, the last one number `#sent`. Packet k may go once, for every packet i at
   * least `burst` before it, `now >= time_i + (k + 1 - i - burst) × refill + margin`: once
   * `now >= value_i + (k + 1 - burst) × refill + margin`, where `value_i = time_i - i × refill`.
   */
  readonly #recent: Counted[] = [];
  /** The highest value of the packets before those. */
  #older = -Infinity;
  /** When the packet counted last went, or was answered; with a gap, the next goes the gap and margin after it. */
  #lastTime = -Infinity;
  /**
   * The packets not answered or released yet, in the order they went. A busy server may still count them all at once
   * later, so the bucket isn't idle while there are any.
   */
  #unanswered: Counted[] = [];
  readonly #waiting: Waiter[] = [];
  #timer: NodeJS.Timeout | undefined;

  /**
   * `burst` packets at once, and one more every `refillMs` milliseconds: the server's `SVC_RateLimit(…, burst, period)`.
   * A burst of Infinity counts nothing against a limit, for a server with only a gap.
   */
  constructor(burst: number, refillMs: number, options: TokenBucketOptions = {}) {
    if (!((Number.isInteger(burst) && burst >= 1) || burst === Infinity)) {
      throw new RangeError('burst must be a whole number from 1, or Infinity');
    }
    if (!(refillMs > 0)) throw new RangeError('refillMs must be a positive number of milliseconds');
    const { gap = 0 } = options;
    if (!(gap >= 0 && gap < Infinity)) throw new RangeError('gap must be a number of milliseconds');
    this.#burst = burst;
    this.#refill = refillMs;
    this.#gap = gap;
    this.#margin = options.margin ?? ARRIVAL_MARGIN;
    this.#now = options.now ?? (() => performance.now());
    this.#onIdle = options.onIdle ?? (() => {});
  }

  /**
   * Resolves once `cost` packets may go back to back, such as a command and its echo: at once if they fit and nobody
   * waits ahead, otherwise when they do; it takes them all or none. They count from then, so send them right away.
   * Rejects with `signal.reason` as soon as `signal` aborts; a take that never resolved takes nothing. With a gap, no
   * two packets go back to back: a take is of one.
   */
  take(signal: AbortSignal, cost = 1): Promise<Sent> {
    const most = this.#gap > 0 ? 1 : this.#burst;
    if (!(Number.isInteger(cost) && cost >= 1 && cost <= most)) {
      throw new RangeError(`cost must be a whole number of packets from 1 to ${most}`);
    }
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<Sent>((resolve, reject) => {
      const waiter: Waiter = {
        cost,
        signal,
        resolve,
        reject,
        onAbort: () => {
          this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
          reject(signal.reason);
          this.#update();
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
      this.#update();
    });
  }

  /**
   * When the next `cost` packets may go. The last of them is bound by the most packets before it, so it decides:
   * packet `sent + cost`, bound by every packet up to `sent + cost - burst`.
   */
  #due(cost: number): number {
    return Math.max(this.#bucketDue(cost), this.#gapDue());
  }

  #bucketDue(cost: number): number {
    if (this.#burst === Infinity) return -Infinity;
    // Of the recent packets, those at least `burst` before the last of these: the first `cost` once there are `burst`.
    const bound = Math.max(0, this.#recent.length + cost - this.#burst);
    return this.#latest(bound) + (this.#sent + cost + 1 - this.#burst) * this.#refill + this.#margin;
  }

  /** When the gap after the packet counted last has passed, on its arrival too. */
  #gapDue(): number {
    return this.#gap > 0 ? this.#lastTime + this.#gap + this.#margin : -Infinity;
  }

  /**
   * When a burst could go at once again, as from a new bucket: the last packet of `burst` more would be bound by every
   * packet so far.
   */
  #idleAt(): number {
    if (this.#burst === Infinity) return this.#gapDue();
    const bucket = this.#latest(this.#recent.length) + (this.#sent + 1) * this.#refill + this.#margin;
    return Math.max(bucket, this.#gapDue());
  }

  /** The highest value of the older packets and the first `count` recent ones; -Infinity for none. */
  #latest(count: number): number {
    let latest = this.#older;
    for (let index = 0; index < count; index++) latest = Math.max(latest, this.#value(index));
    return latest;
  }

  /** `time - i × refill` of the recent packet at `index`, which is number `sent - recent.length + index + 1`. */
  #value(index: number): number {
    return this.#recent[index]!.time - (this.#sent - this.#recent.length + index + 1) * this.#refill;
  }

  /** Counts a packet after all the others. */
  #append(packet: Counted): void {
    this.#lastTime = Math.max(this.#lastTime, packet.time);
    if (this.#burst === Infinity) return; // nothing to count against
    this.#recent.push(packet);
    if (this.#recent.length > this.#burst) {
      this.#older = Math.max(this.#older, this.#value(0));
      this.#recent.shift();
    }
  }

  /** @internal See Sent.answered(). */
  answered(sent: Sent): void {
    const last = Math.max(...sent.packets.map((packet) => this.#unanswered.indexOf(packet)));
    if (last === -1) return; // answered already, as a packet after them was
    const now = this.#now();
    for (const packet of this.#unanswered.splice(0, last + 1)) {
      if (packet.time >= now) continue;
      // It leaves its place, and the packets after it come one place earlier: their values go up by a refill.
      const index = this.#recent.indexOf(packet);
      if (index !== -1) {
        this.#recent.splice(index, 1);
      } else {
        // Among the older packets, of which only the highest value is kept: it goes up by a refill at most. The recent
        // packets come one place earlier below, as one more of them counts with the same total.
        this.#older += this.#refill;
      }
      packet.time = now;
      this.#append(packet);
    }
    this.#update();
  }

  /** @internal See Sent.released(). */
  released(sent: Sent): void {
    this.#unanswered = this.#unanswered.filter((packet) => !sent.packets.includes(packet));
    this.#update();
  }

  /** Grants what may go, in order, and sets the timer for the next change. */
  #update(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = this.#now();
    const granted: { readonly waiter: Waiter; readonly sent: Sent }[] = [];
    while (this.#waiting.length > 0 && this.#due(this.#waiting[0]!.cost) <= now) {
      const waiter = this.#waiting.shift()!;
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      const packets: Counted[] = [];
      for (let i = 0; i < waiter.cost; i++) {
        const packet = { time: now };
        this.#sent++;
        this.#append(packet);
        this.#unanswered.push(packet);
        packets.push(packet);
      }
      granted.push({ waiter, sent: new Sent(this, packets) });
    }

    if (this.#waiting.length > 0) this.#schedule(this.#due(this.#waiting[0]!.cost) - now);
    else if (this.#idleAt() > now) this.#schedule(this.#idleAt() - now); // to report idle
    else if (this.#unanswered.length === 0) this.#onIdle(); // otherwise once they are answered or released
    for (const { waiter, sent } of granted) waiter.resolve(sent);
  }

  #schedule(delay: number): void {
    // Unref'd: whoever waits has a timeout of their own, which keeps the process alive meanwhile.
    this.#timer = setTimeout(() => this.#update(), Math.min(Math.max(1, Math.ceil(delay)), MAX_DELAY));
    this.#timer.unref();
  }
}

const shared = new Map<string, TokenBucket>();

/**
 * The bucket for packets to `server` (a resolved `ip:port`) with these settings (`gap` as in TokenBucketOptions),
 * shared by every connection that uses them, reconnects included. Forgotten once it is as good as new, nobody waits and
 * no packet waits for an answer, so a new one then is the same as keeping it. Look it up for every take: a connection
 * that kept an old one would count apart from the others.
 */
export function sharedBucket(server: string, burst: number, refillMs: number, gap = 0): TokenBucket {
  const key = `${server} ${burst} ${refillMs} ${gap}`;
  let bucket = shared.get(key);
  if (!bucket) {
    const created = new TokenBucket(burst, refillMs, {
      gap,
      onIdle: () => {
        if (shared.get(key) === created) shared.delete(key);
      },
    });
    bucket = created;
    shared.set(key, bucket);
  }
  return bucket;
}
