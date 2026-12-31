import { AIError } from '../contracts/AIError';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMRequest } from '../contracts/llm/LLMRequest';
import type { LLMResponse } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import { JSONValue } from '../types/JSONValue';
import { EventQueue } from './EventQueue';
import { httpError, scrub } from './httpErrors';
import type { HttpTransport, TransportRequest } from './HttpTransport';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  headerSecrets,
  lowerCaseHeaders,
  runExchange,
} from './exchange';
import type { Listener } from './exchange';
import { buildBody, parseResponse } from './openAIMapping';
import { StreamAssembler } from './StreamAssembler';
import { checkUrl } from './url';
import { XhrTransport } from './XhrTransport';

export { DEFAULT_REQUEST_TIMEOUT_MS };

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
      const secrets = headerSecrets(this.config.headers);
      this.start(request, false, secrets, {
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
            const text = message ?? 'The provider reported an error';
            throw new AIError('provider', scrub(text, secrets));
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
          const secrets = headerSecrets(this.config.headers);
          const assembler = new StreamAssembler(
            (event) => queue.push(event),
            this.providerName,
            request.model,
            secrets,
          );
          return this.start(request, true, secrets, {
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

  /**
   * Runs one exchange and returns a function that cancels it silently. `secrets` are removed
   * from server messages in case the server echoes them; the key is added once it is read.
   */
  private start(
    request: LLMRequest,
    stream: boolean,
    secrets: string[],
    listener: Listener,
  ): () => void {
    const prepare = async (isOver: () => boolean): Promise<TransportRequest | undefined> => {
      const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      checkUrl(url, this.config.allowInsecureHttp ?? false);

      let key: string | null | undefined;
      try {
        key = await this.config.apiKey?.();
      } catch (cause) {
        if (cause instanceof AIError) throw cause;
        throw new AIError('authentication', 'The API key could not be read', { cause });
      }
      if (isOver()) return undefined;

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
        ...lowerCaseHeaders(this.config.headers),
      };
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
      return { url, method: 'POST', headers, body };
    };

    return runExchange(
      {
        transport: this.transport,
        stream,
        timeoutMs: request.timeoutMs ?? this.config.timeoutMs,
        signal: request.signal,
        prepare,
        errorFor: (status, headers, body) => httpError(status, headers, body, secrets),
      },
      listener,
    );
  }
}
