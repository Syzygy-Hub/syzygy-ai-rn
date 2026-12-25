import { AIError } from '../contracts/AIError';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMRequest } from '../contracts/llm/LLMRequest';
import type { LLMResponse } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import { JSONValue } from '../types/JSONValue';
import { EventQueue } from './EventQueue';
import { httpError } from './httpErrors';
import type { HttpTransport } from './HttpTransport';
import { buildBody, parseResponse } from './openAIMapping';
import { StreamAssembler } from './StreamAssembler';
import { checkUrl } from './url';
import { XhrTransport } from './XhrTransport';

export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const MAX_ERROR_BODY = 65536;

export interface OpenAICompatibleConfig {
  /** Including `/v1`, for example `https://api.example.com/v1`. */
  baseUrl: string;
  /** Read again on every request. Return nothing to send no `Authorization` header. */
  apiKey?: () => Promise<string | null | undefined>;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Default `openai-compatible`. */
  providerName?: string;
  /**
   * For `complete`, the limit for the whole call. For `stream`, the longest wait without
   * receiving anything. Default 60000.
   */
  timeoutMs?: number;
  /** Body field that carries `LLMRequest.maxTokens`. Default `max_tokens`. */
  maxTokensField?: string;
  /** Ask for token usage in streams. Default true. */
  includeUsageInStream?: boolean;
  /** Allow plain http to hosts other than localhost. Default false. */
  allowInsecureHttp?: boolean;
  /** Default {@link XhrTransport}. */
  transport?: HttpTransport;
}

interface Listener {
  /** A piece of a 2xx body. Return true when nothing more is needed. */
  data(text: string): boolean;
  /** A 2xx response ended; `failure` is set if it was cut off or went quiet. */
  close(failure?: AIError): void;
  /** Anything else that stops the request. */
  fail(error: AIError): void;
}

function toAIError(error: unknown, message: string): AIError {
  return error instanceof AIError ? error : new AIError('network', message, { cause: error });
}

/** An `LLMProvider` for any server that speaks the OpenAI Chat Completions API. */
export class OpenAICompatibleProvider implements LLMProvider {
  private readonly transport: HttpTransport;
  private readonly providerName: string;

  constructor(private readonly config: OpenAICompatibleConfig) {
    this.transport = config.transport ?? new XhrTransport();
    this.providerName = config.providerName ?? 'openai-compatible';
  }

  complete(request: LLMRequest): Promise<LLMResponse> {
    return new Promise((resolve, reject) => {
      let body = '';
      this.start(request, false, {
        data: (text) => {
          body += text;
          return false;
        },
        close: (failure) => {
          if (failure) return reject(failure);
          const json = JSONValue.parse(body);
          const error = JSONValue.object(JSONValue.object(json)?.error);
          if (error) {
            const message = JSONValue.string(error.message);
            throw new AIError('provider', message ?? 'The provider reported an error');
          }
          resolve(parseResponse(json, this.providerName, request.model));
        },
        fail: reject,
      });
    });
  }

  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<LLMStreamEvent> =>
        new EventQueue<LLMStreamEvent>((queue) => {
          const assembler = new StreamAssembler(
            (event) => queue.push(event),
            this.providerName,
            request.model,
          );
          return this.start(request, true, {
            data: (text) => {
              assembler.push(text);
              if (!assembler.sawDone) return false;
              assembler.close();
              queue.end();
              return true;
            },
            close: (failure) => {
              // After a finish_reason the response is whole, however the connection ends.
              if (failure?.code === 'timeout' && !assembler.finished) throw failure;
              assembler.close(failure);
              queue.end();
            },
            fail: (error) => queue.fail(error, error.code === 'cancelled'),
          });
        }),
    };
  }

  /** Runs one exchange and returns a function that cancels it silently. */
  private start(request: LLMRequest, stream: boolean, listener: Listener): () => void {
    const { signal } = request;
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    let over = false;
    let abort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let status = 0;
    let responseHeaders: Record<string, string> = {};
    let errorText = '';
    // Removed from server messages in case the server echoes them.
    const secrets = Object.values(this.config.headers ?? {}).flatMap((value) => [
      value,
      value.replace(/^\w+\s+/, ''),
    ]);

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
      else if (status !== 0) fail(httpError(status, responseHeaders, errorText, secrets));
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
      const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      checkUrl(url, this.config.allowInsecureHttp ?? false);

      let key: string | null | undefined;
      try {
        key = await this.config.apiKey?.();
      } catch (cause) {
        throw new AIError('authentication', 'The API key could not be read', { cause });
      }
      if (over) return;

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
      };
      // Lower-case names so that a header is never sent twice.
      for (const [name, value] of Object.entries(this.config.headers ?? {})) {
        headers[name.toLowerCase()] = value;
      }
      if (key) {
        headers.authorization = `Bearer ${key}`;
        secrets.push(key);
      }

      let body: string;
      try {
        body = JSON.stringify(
          buildBody(request, {
            stream,
            maxTokensField: this.config.maxTokensField ?? 'max_tokens',
            includeUsageInStream: this.config.includeUsageInStream ?? true,
          }),
        );
      } catch (error) {
        if (error instanceof AIError) throw error;
        throw new AIError('invalid_request', 'The request could not be encoded', { cause: error });
      }

      touch();
      const started = this.transport.send(
        { url, method: 'POST', headers, body },
        {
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
            else if (status !== 0) {
              fail(httpError(status, responseHeaders, errorText, secrets));
            } else fail(new AIError('network', 'The server sent no response'));
          },
          onError: (error) => {
            if (over) return;
            const failure = toAIError(error, 'The network request failed');
            if (failure.code === 'provider') fail(failure);
            else interrupt(failure);
          },
        },
      );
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
}
