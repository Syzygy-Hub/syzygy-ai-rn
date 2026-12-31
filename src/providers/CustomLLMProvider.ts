import { AIError } from '../contracts/AIError';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMRequest } from '../contracts/llm/LLMRequest';
import type { LLMResponse } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import type { ToolCall } from '../contracts/llm/ToolCall';
import type { TokenUsage } from '../contracts/llm/LLMResponse';
import { completeExchange, headerSecrets, LineBuffer, lowerCaseHeaders } from './exchange';
import { streamExchange } from './exchange';
import type { Exchange, StreamReader } from './exchange';
import { httpError, scrub } from './httpErrors';
import type { HttpTransport, TransportRequest } from './HttpTransport';
import { buildParts } from './openAIMapping';
import { checkUrl } from './url';
import { XhrTransport } from './XhrTransport';

/** What to send. It is always a `POST`. */
export interface CustomRequest {
  url: string;
  /** `content-type: application/json` is added unless you set another. */
  headers?: Record<string, string>;
  body: string;
}

/** How to talk to one server. */
export interface CustomProviderSpec {
  buildRequest(
    request: LLMRequest,
    options: { stream: boolean },
  ): CustomRequest | Promise<CustomRequest>;
  /** Reads the whole body of a successful reply to `complete`. */
  parseResponse(body: string, request: LLMRequest): LLMResponse;
  /**
   * Called once for each stream. The function returned reads one line (without its line
   * break) into events, and may keep what it needs between lines. It must end with a `done`
   * event, or the stream fails with `stream_interrupted`.
   */
  streamReader(request: LLMRequest): (line: string) => LLMStreamEvent[];
}

export interface CustomProviderOptions {
  /**
   * For `complete`, the limit for the whole call. For `stream`, the longest wait without
   * receiving anything. Default 60000.
   */
  timeoutMs?: number;
  /** Allow plain http to hosts other than localhost. Default false. */
  allowInsecureHttp?: boolean;
  /** Default {@link XhrTransport}. */
  transport?: HttpTransport;
}

/** `error` itself, or a copy without the header values its message holds. */
function withoutSecrets(error: AIError, secrets: string[]): AIError {
  const message = scrub(error.message, secrets);
  if (message === error.message.slice(0, message.length)) return error;
  const { status, retryAfterMs, cause } = error;
  return new AIError(error.code, message, { status, retryAfterMs, cause });
}

/**
 * An `AIError` from the app's code is kept, without any header value in its message; anything
 * else it throws is wrapped.
 */
function readWith<T>(read: () => T, secrets: () => string[]): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof AIError) throw withoutSecrets(cause, secrets());
    throw new AIError('invalid_response', 'The response could not be read', { cause });
  }
}

class CustomStreamReader implements StreamReader {
  private readonly lines: LineBuffer;
  done = false;

  private text = '';
  private thinking = '';
  private readonly calls = new Map<number, ToolCall>();
  private usage?: TokenUsage;

  constructor(
    read: (line: string) => LLMStreamEvent[],
    emit: (event: LLMStreamEvent) => void,
    secrets: () => string[],
  ) {
    this.lines = new LineBuffer((line) => {
      if (this.done) return;
      for (const event of readWith(() => read(line), secrets)) {
        if (event.type === 'done') {
          this.done = true;
          emit({ type: 'done', response: this.filled(event.response) });
          return;
        }
        this.collect(event);
        emit(event);
      }
    });
  }

  private collect(event: LLMStreamEvent): void {
    if (event.type === 'textDelta') this.text += event.text;
    else if (event.type === 'thinkingDelta') this.thinking += event.text;
    else if (event.type === 'toolCallEnd') this.calls.set(event.index, event.toolCall);
    else if (event.type === 'usage') this.usage = event.tokenUsage;
  }

  /** A `done` response with no text, parts or tool calls is filled from the earlier events. */
  private filled(response: LLMResponse): LLMResponse {
    const { content, parts, toolCalls } = response;
    if (content !== '' || parts.length > 0 || toolCalls.length > 0) return response;
    return {
      ...response,
      content: this.text,
      parts: buildParts(this.thinking, this.text),
      toolCalls: [...this.calls].sort((a, b) => a[0] - b[0]).map(([, call]) => call),
      tokenUsage: response.tokenUsage ?? this.usage,
    };
  }

  push(chunk: string): void {
    this.lines.push(chunk);
  }

  close(failure?: AIError): void {
    try {
      this.lines.flush();
    } catch (error) {
      // A cut-off last line is expected when the connection drops.
      if (!failure) throw error;
    }
    if (this.done) return;
    if (failure?.code === 'timeout') throw failure;
    throw new AIError('stream_interrupted', 'The stream ended before the response was complete', {
      cause: failure,
    });
  }
}

/**
 * An `LLMProvider` for any other server. You describe the request and the reply; this class
 * does transport, the https rule, timeouts, cancellation and HTTP errors.
 */
export class CustomLLMProvider implements LLMProvider {
  private readonly transport: HttpTransport;

  constructor(
    private readonly spec: CustomProviderSpec,
    private readonly options: CustomProviderOptions = {},
  ) {
    this.transport = options.transport ?? new XhrTransport();
  }

  complete(request: LLMRequest): Promise<LLMResponse> {
    const secrets: string[] = [];
    return completeExchange(this.exchange(request, false, secrets), (body) =>
      readWith(
        () => this.spec.parseResponse(body, request),
        () => secrets,
      ),
    );
  }

  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const secrets: string[] = [];
    return streamExchange(
      () => this.exchange(request, true, secrets),
      (emit) => new CustomStreamReader(this.spec.streamReader(request), emit, () => secrets),
    );
  }

  /** `secrets`, removed from error messages, is filled once the request is built. */
  private exchange(request: LLMRequest, stream: boolean, secrets: string[]): Exchange {
    return {
      transport: this.transport,
      stream,
      timeoutMs: request.timeoutMs ?? this.options.timeoutMs,
      signal: request.signal,
      errorFor: (status, headers, body) => httpError(status, headers, body, secrets),
      prepare: async (): Promise<TransportRequest> => {
        let built;
        try {
          built = await this.spec.buildRequest(request, { stream });
        } catch (cause) {
          if (cause instanceof AIError) throw cause;
          throw new AIError('invalid_request', 'The request could not be built', { cause });
        }
        checkUrl(built.url, this.options.allowInsecureHttp ?? false);
        secrets.push(...headerSecrets(built.headers));
        return {
          url: built.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', ...lowerCaseHeaders(built.headers) },
          body: built.body,
        };
      },
    };
  }
}
