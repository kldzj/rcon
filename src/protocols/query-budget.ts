import { MAX_DELAY } from '../connection';

/**
 * Client-side pacing for servers that drop connectionless packets over a per-address limit, such as GoldSrc's
 * (CIPRateLimit::CheckIP in ReHLDS's ipratelimit.cpp): at most so many packets in a window of time, counted by the
 * server per client IP, so across every connection from this process.
 */

/**
 * Added to the window: ReHLDS times its window with time(), in whole seconds, so a window of 60 s can last up to 61 s
 * by our clock; the rest covers the network's delay.
 */
export const CLOCK_SLACK = 2_000;

interface Waiting {
  readonly cost: number;
  readonly go: () => void;
}

/**
 * A sliding log of send times: a packet may go only while fewer than `limit` went in the last `span` ms. Takes that
 * don't fit wait, in order, and are granted whole: a take of 2 never sends 1.
 */
export class QueryBudget {
  readonly #limit: number;
  readonly #span: number;
  readonly #onIdle: () => void;
  readonly #now: () => number;
  /** When each packet in the span was sent, oldest first. */
  readonly #sent: number[] = [];
  readonly #waiting: Waiting[] = [];
  #timer: NodeJS.Timeout | undefined;

  /** `onIdle` runs once nothing is in the log and nothing waits, so that a registry can forget the budget. */
  constructor(limit: number, span: number, onIdle: () => void = () => {}, now: () => number = () => performance.now()) {
    this.#limit = limit;
    this.#span = span;
    this.#onIdle = onIdle;
    this.#now = now;
  }

  /**
   * Reserves `cost` packets and calls `go` to send them: synchronously if they fit and nothing waits ahead, otherwise
   * once they do. Returns a function that cancels the wait; once `go` ran, the packets count whatever happens.
   */
  take(cost: number, go: () => void): () => void {
    if (cost > this.#limit) throw new RangeError(`${cost} packets can never fit a budget of ${this.#limit}`);
    const waiting: Waiting = { cost, go };
    this.#waiting.push(waiting);
    this.#update();
    return () => {
      const index = this.#waiting.indexOf(waiting);
      if (index === -1) return;
      this.#waiting.splice(index, 1);
      this.#update();
    };
  }

  /** Grants what fits, in order, and sets the timer for the next change. */
  #update(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = this.#now();
    let expired = 0;
    while (expired < this.#sent.length && this.#sent[expired]! <= now - this.#span) expired++;
    this.#sent.splice(0, expired);

    const granted: Waiting[] = [];
    while (this.#waiting.length > 0 && this.#sent.length + this.#waiting[0]!.cost <= this.#limit) {
      const waiting = this.#waiting.shift()!;
      for (let i = 0; i < waiting.cost; i++) this.#sent.push(now);
      granted.push(waiting);
    }

    if (this.#waiting.length > 0) {
      // The head waits for the oldest sends to leave the span, as many as it is over the limit.
      const over = this.#sent.length + this.#waiting[0]!.cost - this.#limit;
      this.#schedule(this.#sent[over - 1]! + this.#span - now);
    } else if (this.#sent.length > 0) {
      this.#schedule(this.#sent.at(-1)! + this.#span - now); // to forget the log once it is empty
    } else {
      this.#onIdle();
    }
    // Last, as `go` may take again.
    for (const waiting of granted) waiting.go();
  }

  #schedule(delay: number): void {
    // Unref'd: a command that waits has its own timeout timer, which keeps the process alive meanwhile.
    this.#timer = setTimeout(() => this.#update(), Math.min(Math.max(1, Math.ceil(delay)), MAX_DELAY));
    this.#timer.unref();
  }
}

const shared = new Map<string, QueryBudget>();

/**
 * The budget for packets to `server` (a resolved `ip:port`) with these settings, shared by every connection that
 * uses them. Forgotten once its log is empty, so a new one then is the same as keeping it.
 */
export function sharedBudget(server: string, limit: number, window: number): QueryBudget {
  const key = `${server} ${limit} ${window}`;
  let budget = shared.get(key);
  if (!budget) {
    const created = new QueryBudget(limit, window + CLOCK_SLACK, () => {
      if (shared.get(key) === created) shared.delete(key);
    });
    budget = created;
    shared.set(key, budget);
  }
  return budget;
}
