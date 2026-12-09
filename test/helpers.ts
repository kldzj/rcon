import { spawn } from 'node:child_process';
import { inspect } from 'node:util';
import * as assert from 'node:assert/strict';
import type { ProtocolConnectOptions } from '../src/index';

/** Options a test passes on to connect() next to its fixture's protocol and port: any a protocol connection takes. */
export type ConnectOverrides = Partial<ProtocolConnectOptions>;

/**
 * Asserts that `secret` appears nowhere a thrown error can show it: its message, stack, cause, or what console.log /
 * util.inspect would print (every own property, hidden ones included).
 */
export function assertNoSecret(err: unknown, secret: string): void {
  const error = err as Error;
  const places: Record<string, string> = {
    message: String(error.message),
    stack: String(error.stack),
    cause: String(error.cause),
    inspect: inspect(err, { depth: Infinity, showHidden: true }),
  };
  for (const [place, text] of Object.entries(places)) {
    assert.ok(!text.includes(secret), `the secret appears in the error's ${place}: ${text}`);
  }
}

/**
 * The echo tokens among the commands a GoldSrc or Quake 3 server ran (`echo rcon-end-<8 hex>-<n>`), grouped by their
 * prefix in the order each first appeared: each group's token numbers, in order. A session's tokens share a prefix.
 */
export function echoTokens(executed: readonly string[]): Map<string, number[]> {
  const sessions = new Map<string, number[]>();
  for (const command of executed) {
    const match = /^echo (rcon-end-[0-9a-f]{8}-)(\d+)$/.exec(command);
    if (!match) continue;
    const numbers = sessions.get(match[1]!) ?? [];
    numbers.push(Number(match[2]));
    sessions.set(match[1]!, numbers);
  }
  return sessions;
}

/** Waits until `condition()` is true, checking every millisecond; throws after `timeout` ms. */
export async function until(condition: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`until(): still false after ${timeout} ms: ${condition.toString()}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export interface RunNodeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Runs `node -e code` in a child process (killed after `timeout` ms) and collects its output. */
export function runNode(code: string, timeout = 20_000): Promise<RunNodeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', reject);
    child.once('close', (c, signal) => resolve({ code: c, signal, stdout, stderr }));
  });
}
