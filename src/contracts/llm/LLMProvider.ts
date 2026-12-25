import type { LLMRequest } from './LLMRequest';
import type { LLMResponse } from './LLMResponse';
import type { LLMStreamEvent } from './LLMStreamEvent';

export interface LLMProvider {
  complete(request: LLMRequest): Promise<LLMResponse>;
  /**
   * Streams a response. Exactly one `done` event is emitted and it is last. Failures make the
   * iteration throw an `AIError`, with no `done`. Leaving the loop early cancels the request.
   */
  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent>;
}
