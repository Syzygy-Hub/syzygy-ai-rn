/** A fake Chat Completions server on 127.0.0.1. */
import * as http from 'http';
import type { AddressInfo } from 'net';

export interface Recorded {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export type Handler = (res: http.ServerResponse, request: Recorded) => void | Promise<void>;

export class FakeServer {
  readonly requests: Recorded[] = [];
  private readonly handlers: Handler[] = [];
  private readonly server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => {
      const recorded = { url: req.url ?? '', headers: req.headers, body: JSON.parse(text || '{}') };
      this.requests.push(recorded);
      const handler = this.handlers.length > 1 ? this.handlers.shift() : this.handlers[0];
      void handler?.(res, recorded);
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Handlers are used in order; the last one repeats. */
  reply(...handlers: Handler[]): void {
    this.handlers.splice(0, this.handlers.length, ...handlers);
    this.requests.length = 0;
  }
}

export const json =
  (status: number, body: unknown, headers: Record<string, string> = {}): Handler =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** Writes each piece separately so that the client receives separate chunks. */
export const raw =
  (pieces: (string | Buffer)[], ending: 'end' | 'hang' | 'drop' = 'end'): Handler =>
  async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    for (const piece of pieces) {
      res.write(piece);
      await pause();
    }
    if (ending === 'end') res.end();
    if (ending === 'drop') res.destroy();
  };

export const event = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;

export const delta = (value: Record<string, unknown>, finish: string | null = null): string =>
  event({ id: 'r1', model: 'm1', choices: [{ index: 0, delta: value, finish_reason: finish }] });

export const completion = (
  message: Record<string, unknown>,
  finish = 'stop',
  usage: Record<string, unknown> = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
): Record<string, unknown> => ({
  id: 'r1',
  model: 'm1',
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
  usage,
});

export const toolCall = (id: string, name: string, args: string): Record<string, unknown> => ({
  id,
  type: 'function',
  function: { name, arguments: args },
});
