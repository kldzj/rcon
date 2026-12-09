import type { ReconnectOptions } from './types';

/**
 * The wait in milliseconds before reconnect attempt `attempt` (the first is 1), counting the attempts since a session
 * last stayed up for maxDelay: `initialDelay` doubled for every earlier attempt, capped at `maxDelay`, then spread by
 * up to ±20% so many clients do not retry in lockstep. `random` returns a number in [0, 1). The result is rounded down
 * to whole milliseconds, so it stays below 1.2x.
 */
export function backoffDelay(
  attempt: number,
  options: Required<ReconnectOptions>,
  random: () => number = Math.random,
): number {
  const base = Math.min(options.maxDelay, options.initialDelay * 2 ** (attempt - 1));
  return Math.floor(base * (0.8 + 0.4 * random()));
}
