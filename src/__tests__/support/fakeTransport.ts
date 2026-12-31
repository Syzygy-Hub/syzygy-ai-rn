import type { HttpTransport, TransportHandlers, TransportRequest } from '../..';

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  /** Pieces of the body, delivered one by one. */
  body?: string[];
  /** Ends with a connection error instead of completing. */
  drop?: boolean;
  /** Never ends. */
  hang?: boolean;
}

/** Answers every request with one made-up reply and remembers what was sent. */
export class FakeTransport implements HttpTransport {
  readonly requests: TransportRequest[] = [];
  aborted = false;

  constructor(private readonly reply: Reply = {}) {}

  send(request: TransportRequest, handlers: TransportHandlers): () => void {
    this.requests.push(request);
    void Promise.resolve().then(() => {
      const { status = 200, headers = {}, body = [], drop, hang } = this.reply;
      handlers.onHead(status, headers);
      body.forEach((piece) => handlers.onText(piece));
      if (hang) return;
      if (drop) handlers.onError(new Error('dropped'));
      else handlers.onComplete();
    });
    return () => {
      this.aborted = true;
    };
  }

  get sent(): Record<string, unknown> {
    return JSON.parse(this.requests[0].body) as Record<string, unknown>;
  }
}
