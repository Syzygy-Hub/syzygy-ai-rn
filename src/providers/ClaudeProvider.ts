import { AIError } from '../contracts/AIError';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMRequest } from '../contracts/llm/LLMRequest';
import type { LLMResponse } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import { ClaudeStreamReader } from './ClaudeStreamReader';
import { buildClaudeBody, claudeHttpError, parseClaudeResponse } from './claudeMapping';
import { completeExchange, headerSecrets, lowerCaseHeaders, streamExchange } from './exchange';
import type { Exchange } from './exchange';
import type { HttpTransport, TransportRequest } from './HttpTransport';
import { checkUrl } from './url';
import { XhrTransport } from './XhrTransport';

export interface ClaudeConfig {
  /**
   * Read again on every request. Return nothing to send no `x-api-key` header, for a server
   * of your own that adds it.
   */
  apiKey: () => Promise<string | null | undefined>;
  /** Without `/v1`. Default `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Extra headers sent with every request. An `x-api-key` here is ignored. */
  headers?: Record<string, string>;
  /** Default `claude`. */
  providerName?: string;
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

/**
 * An `LLMProvider` for the Claude Messages API, version 2026-10-21.
 *
 * `LLMRequest.temperature` and `topP` are never sent, because this API version rejects them.
 * The plain JSON-object response format and file parts fail with `invalid_request`.
 */
export class ClaudeProvider implements LLMProvider {
  private readonly transport: HttpTransport;
  private readonly providerName: string;

  constructor(private readonly config: ClaudeConfig) {
    this.transport = config.transport ?? new XhrTransport();
    this.providerName = config.providerName ?? 'claude';
  }

  complete(request: LLMRequest): Promise<LLMResponse> {
    const secrets = headerSecrets(this.config.headers);
    return completeExchange(this.exchange(request, false, secrets), (body) =>
      parseClaudeResponse(body, this.providerName, request.model, secrets),
    );
  }

  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const secrets = headerSecrets(this.config.headers);
    return streamExchange(
      () => this.exchange(request, true, secrets),
      (emit) => new ClaudeStreamReader(emit, this.providerName, request.model, secrets),
    );
  }

  /** The key is added to `secrets` once it has been read. */
  private exchange(request: LLMRequest, stream: boolean, secrets: string[]): Exchange {
    return {
      transport: this.transport,
      stream,
      timeoutMs: request.timeoutMs ?? this.config.timeoutMs,
      signal: request.signal,
      errorFor: (status, headers, body) => claudeHttpError(status, headers, body, secrets),
      prepare: async (isOver): Promise<TransportRequest | undefined> => {
        const base = (this.config.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
        const url = `${base}/v1/messages`;
        checkUrl(url, this.config.allowInsecureHttp ?? false);

        let key: string | null | undefined;
        try {
          key = await this.config.apiKey();
        } catch (cause) {
          if (cause instanceof AIError) throw cause;
          throw new AIError('authentication', 'The API key could not be read', { cause });
        }
        if (isOver()) return undefined;

        const headers: Record<string, string> = {
          accept: stream ? 'text/event-stream' : 'application/json',
          ...lowerCaseHeaders(this.config.headers),
          'content-type': 'application/json',
          'anthropic-version': '2026-10-21',
        };
        // Only `apiKey` sets the key; one among the app's headers is ignored.
        delete headers['x-api-key'];
        if (key) {
          headers['x-api-key'] = key;
          secrets.push(key);
        }
        const body = JSON.stringify(buildClaudeBody(request, stream));
        return { url, method: 'POST', headers, body };
      },
    };
  }
}
