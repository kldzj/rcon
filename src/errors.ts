export type RconErrorCode = 'refused' | 'auth' | 'timeout' | 'closed' | 'protocol';

const CODES: readonly string[] = ['refused', 'auth', 'timeout', 'closed', 'protocol'] satisfies RconErrorCode[];

export function isRconErrorCode(value: unknown): value is RconErrorCode {
  return typeof value === 'string' && CODES.includes(value);
}

/** The one error class every failure of this package is wrapped in; `code` says what went wrong. */
export class RconError extends Error {
  readonly code: RconErrorCode;

  constructor(code: RconErrorCode, message: string, options?: { cause?: unknown }) {
    if (!isRconErrorCode(code)) throw new TypeError(`Unknown RconError code: ${String(code)}`);
    super(message, options);
    this.name = 'RconError';
    this.code = code;
  }
}
