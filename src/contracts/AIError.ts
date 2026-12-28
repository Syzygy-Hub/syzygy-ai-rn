import { SyzygyErrorCode, SyzygyErrorSeverity } from 'syzygy-foundation-rn';
import type { SyzygyError } from 'syzygy-foundation-rn';

export type AIErrorCode =
  | 'authentication'
  | 'permission_denied'
  | 'rate_limited'
  | 'network'
  | 'timeout'
  | 'invalid_request'
  | 'not_found'
  | 'context_length_exceeded'
  | 'provider'
  | 'invalid_response'
  | 'stream_interrupted'
  | 'cancelled';

export interface AIErrorOptions {
  /** HTTP status, when the error came from an HTTP response. */
  status?: number;
  /** How long to wait before retrying, in milliseconds. */
  retryAfterMs?: number;
  /** The underlying error. */
  cause?: unknown;
}

const FOUNDATION_CODES: Record<AIErrorCode, SyzygyErrorCode> = {
  authentication: SyzygyErrorCode.unauthenticated,
  permission_denied: SyzygyErrorCode.forbidden,
  rate_limited: SyzygyErrorCode.serverError,
  provider: SyzygyErrorCode.serverError,
  network: SyzygyErrorCode.networkUnavailable,
  stream_interrupted: SyzygyErrorCode.networkUnavailable,
  timeout: SyzygyErrorCode.timeout,
  not_found: SyzygyErrorCode.notFound,
  invalid_response: SyzygyErrorCode.decodingFailed,
  cancelled: SyzygyErrorCode.cancelled,
  invalid_request: new SyzygyErrorCode('invalid_request'),
  context_length_exceeded: new SyzygyErrorCode('context_length_exceeded'),
};

/**
 * Every failure of this library. Its `code` is a string, so where a Foundation `SyzygyError`
 * is needed use {@link AIError.toSyzygyError}.
 */
export class AIError extends Error {
  readonly code: AIErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;

  constructor(code: AIErrorCode, message: string, options: AIErrorOptions = {}) {
    super(message);
    this.name = 'AIError';
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.cause = options.cause;
  }

  /** The Foundation code for {@link AIError.code}. */
  get foundationCode(): SyzygyErrorCode {
    return FOUNDATION_CODES[this.code];
  }

  /** `Info` when cancelled, otherwise `Error`. */
  get severity(): SyzygyErrorSeverity {
    return this.code === 'cancelled' ? SyzygyErrorSeverity.Info : SyzygyErrorSeverity.Error;
  }

  /** This error as a Foundation `SyzygyError`; `underlyingError` is this `AIError`. */
  toSyzygyError(): SyzygyError {
    return Object.assign(new Error(this.message), {
      name: this.name,
      code: this.foundationCode,
      severity: this.severity,
      underlyingError: this,
    });
  }
}
