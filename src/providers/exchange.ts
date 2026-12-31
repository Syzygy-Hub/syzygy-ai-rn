/**
 * The part every HTTP provider shares: one exchange with cancellation, timeouts, HTTP error
 * mapping and clean-up. Internal.
 */
import { AIError } from '../contracts/AIError';
import type { CancellationSignal } from '../contracts/CancellationSignal';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import { EventQueue } from './EventQueue';
import type { HttpTransport, TransportRequest } from './HttpTransport';

export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const MAX_ERROR_BODY = 65536;

export interface Listener {
  /** A piece of a 2xx body. Return true when nothing more is needed. */
  data(text: string): boolean;
  /** A 2xx response ended; `failure` is set if it was cut off or went quiet. */
  close(failure?: AIError): void;
  /** Anything else that stops the request. */
  fail(error: AIError): void;
}

export interface Exchange {
  transport: HttpTransport;
  stream: boolean;
  /** Default {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number;
  signal?: CancellationSignal;
  /** Builds the request. Return nothing if `isOver` says the exchange already ended. */
  prepare(isOver: () => boolean): Promise<TransportRequest | undefined>;
  /** The error for a non-2xx response. */
  errorFor(status: number, headers: Record<string, string>, body: string): AIError;
}

export function toAIError(error: unknown, message: string): AIError {
  return error instanceof AIError ? error : new AIError('network', message, { cause: error });
}

/** Header values, with and without a leading scheme, to hide from server messages. */
export function headerSecrets(headers: Record<string, string> = {}): string[] {
  return Object.values(headers).flatMap((value) => [value, value.replace(/^\w+\s+/, '')]);
}

/** Lower-case names so that a header is never sent twice. */
export function lowerCaseHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
}

/** Runs one exchange and returns a function that cancels it silently. */
export function runExchange(exchange: Exchange, listener: Listener): () => void {
  const { signal, stream } = exchange;
  const timeoutMs = exchange.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let over = false;
  let abort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status = 0;
  let responseHeaders: Record<string, string> = {};
  let errorText = '';

  const stop = (): void => {
    if (over) return;
    over = true;
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    abort?.();
  };
  const fail = (error: AIError): void => {
    if (over) return;
    stop();
    listener.fail(error);
  };
  const httpFailure = (): AIError => exchange.errorFor(status, responseHeaders, errorText);
  const succeeded = (): boolean => status >= 200 && status < 300;
  const close = (failure?: AIError): void => {
    if (over) return;
    stop();
    try {
      listener.close(failure);
    } catch (error) {
      listener.fail(
        error instanceof AIError
          ? error
          : new AIError('invalid_response', 'The response could not be read', { cause: error }),
      );
    }
  };
  const interrupt = (error: AIError): void => {
    if (succeeded()) close(error);
    else if (status !== 0) fail(httpFailure());
    else fail(error);
  };
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (over || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    timer = setTimeout(
      () => interrupt(new AIError('timeout', `No response within ${timeoutMs} ms`)),
      timeoutMs,
    );
  };
  // Stream: the wait restarts with each piece. Complete: one limit for the whole call.
  const touch = (): void => {
    if (stream) arm();
  };
  function onAbort(): void {
    fail(new AIError('cancelled', 'The request was cancelled'));
  }

  const send = async (): Promise<void> => {
    arm();
    const request = await exchange.prepare(() => over);
    if (over || !request) return;

    touch();
    const started = exchange.transport.send(request, {
      onHead: (code, received) => {
        if (over) return;
        status = code;
        responseHeaders = received;
        touch();
      },
      onText: (text) => {
        if (over) return;
        touch();
        if (!succeeded()) {
          if (errorText.length < MAX_ERROR_BODY) errorText += text;
          return;
        }
        try {
          if (listener.data(text)) stop();
        } catch (error) {
          fail(toAIError(error, 'The response could not be read'));
        }
      },
      onComplete: () => {
        if (over) return;
        if (succeeded()) close();
        else if (status !== 0) fail(httpFailure());
        else fail(new AIError('network', 'The server sent no response'));
      },
      onError: (error) => {
        if (over) return;
        const failure = toAIError(error, 'The network request failed');
        if (failure.code === 'provider') fail(failure);
        else interrupt(failure);
      },
    });
    // The exchange may already have ended inside send().
    if (over) started();
    else abort = started;
  };

  if (signal?.aborted) {
    // Deferred so that callers have the cancel function before the failure arrives.
    void Promise.resolve().then(onAbort);
  } else {
    signal?.addEventListener('abort', onAbort);
    send().catch((error: unknown) => fail(toAIError(error, 'The request could not be sent')));
  }
  return stop;
}

/** Reads the whole body of one exchange and hands it to `read`. */
export function completeExchange<T>(exchange: Exchange, read: (body: string) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    let body = '';
    runExchange(exchange, {
      data: (text) => {
        body += text;
        return false;
      },
      close: (failure) => {
        if (failure) return reject(failure);
        resolve(read(body));
      },
      fail: reject,
    });
  });
}

/** Turns a streamed body into events. */
export interface StreamReader {
  push(chunk: string): void;
  /** True once the response is whole and nothing more is needed. */
  readonly done: boolean;
  /** The connection ended before `done`. Finish the response or throw. */
  close(failure?: AIError): void;
}

/** The events of one streamed exchange. Nothing is sent until iteration starts. */
export function streamExchange(
  makeExchange: () => Exchange,
  makeReader: (emit: (event: LLMStreamEvent) => void) => StreamReader,
): AsyncIterable<LLMStreamEvent> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<LLMStreamEvent> =>
      new EventQueue<LLMStreamEvent>((queue) => {
        const reader = makeReader((event) => queue.push(event));
        return runExchange(makeExchange(), {
          data: (text) => {
            reader.push(text);
            if (!reader.done) return false;
            queue.end();
            return true;
          },
          close: (failure) => {
            reader.close(failure);
            queue.end();
          },
          fail: (error) => queue.fail(error, error.code === 'cancelled'),
        });
      }),
  };
}

/** Splits streamed text into lines. */
export class LineBuffer {
  private buffer = '';

  constructor(private readonly line: (line: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let start = 0;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      this.emit(this.buffer.slice(start, newline));
      start = newline + 1;
      newline = this.buffer.indexOf('\n', start);
    }
    this.buffer = this.buffer.slice(start);
  }

  /** Reads a last line that has no line break. */
  flush(): void {
    const rest = this.buffer;
    this.buffer = '';
    if (rest !== '') this.emit(rest);
  }

  private emit(line: string): void {
    this.line(line.endsWith('\r') ? line.slice(0, -1) : line);
  }
}
