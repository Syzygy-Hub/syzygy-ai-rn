export interface TransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

/**
 * Callbacks of one HTTP exchange. Call `onHead` once, then `onText` with each piece of the body
 * as it arrives (decoded UTF-8, never ending in half a character), then `onComplete` or `onError`.
 */
export interface TransportHandlers {
  /** Header names must be lower case. */
  onHead(status: number, headers: Record<string, string>): void;
  onText(text: string): void;
  onComplete(): void;
  onError(error: Error): void;
}

/**
 * Sends HTTP requests for a provider. Implementations must not follow redirects where the
 * platform allows that, and must not log headers or bodies.
 */
export interface HttpTransport {
  /** Starts the request and returns a function that aborts it. */
  send(request: TransportRequest, handlers: TransportHandlers): () => void;
}
