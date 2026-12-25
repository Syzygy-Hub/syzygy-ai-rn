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
}
