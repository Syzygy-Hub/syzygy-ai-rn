import { AIError } from '../contracts/AIError';
import type { AIErrorCode } from '../contracts/AIError';
import { JSONValue } from '../types/JSONValue';
import type { JSONObject } from '../types/JSONValue';

export function retryAfterMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function errorBody(body: string): JSONObject | undefined {
  try {
    return JSONValue.object(JSONValue.object(JSONValue.parse(body))?.error);
  } catch {
    return undefined;
  }
}

function codeFor(status: number, bodyCode: string | undefined): AIErrorCode {
  if (status >= 300 && status < 400) return 'provider';
  if (status === 401) return 'authentication';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) {
    return bodyCode === 'context_length_exceeded' ? bodyCode : 'invalid_request';
  }
  return 'provider';
}

/** A server's message with `secrets` removed. */
export function scrub(message: string, secrets: string[]): string {
  let result = message;
  // Longest first, so that a secret holding another one is not left in pieces.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length > 3) result = result.split(secret).join('[redacted]');
  }
  return result.slice(0, 500);
}

export function httpMessage(status: number, detail: string | undefined, secrets: string[]): string {
  return `HTTP ${status}${detail ? `: ${scrub(detail, secrets)}` : ''}`;
}

/** The error for a non-2xx response. `secrets` are removed from the server's message. */
export function httpError(
  status: number,
  headers: Record<string, string>,
  body: string,
  secrets: string[],
): AIError {
  const error = errorBody(body);
  const code = codeFor(status, JSONValue.string(error?.code));
  const message = httpMessage(status, JSONValue.string(error?.message), secrets);
  return new AIError(code, message, {
    status,
    retryAfterMs: status === 429 ? retryAfterMs(headers['retry-after']) : undefined,
  });
}
