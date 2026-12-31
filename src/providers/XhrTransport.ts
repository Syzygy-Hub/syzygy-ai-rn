import { AIError } from '../contracts/AIError';
import type { HttpTransport, TransportHandlers, TransportRequest } from './HttpTransport';
import { sameUrl } from './url';

/** The part of `XMLHttpRequest` this transport uses. */
export interface XhrLike {
  readyState: number;
  status: number;
  responseText: string;
  responseURL?: string;
  onreadystatechange: (() => void) | null;
  onprogress: (() => void) | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  ontimeout: (() => void) | null;
  open(method: string, url: string, async: boolean): void;
  setRequestHeader(name: string, value: string): void;
  getAllResponseHeaders(): string | null;
  send(body: string): void;
  abort(): void;
}

const HEADERS_RECEIVED = 2;

function platformXhr(): XhrLike {
  const Xhr = (globalThis as unknown as { XMLHttpRequest?: new () => XhrLike }).XMLHttpRequest;
  if (!Xhr) throw new AIError('network', 'XMLHttpRequest is not available on this platform');
  return new Xhr();
}

function parseHeaders(raw: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of (raw ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return headers;
}

/**
 * The default transport. React Native's `fetch` cannot stream, so this uses `XMLHttpRequest`
 * with `onprogress`.
 *
 * `XMLHttpRequest` follows redirects and cannot be told not to. A redirected response is
 * rejected with a `provider` error, but the redirected request has already been made.
 * On iOS React Native drops all headers from it; on Android custom headers such as
 * `x-api-key` are kept, so this package ships an Android guard that removes them for another server (see the README).
 */
export class XhrTransport implements HttpTransport {
  constructor(private readonly createXhr: () => XhrLike = platformXhr) {}

  send(request: TransportRequest, handlers: TransportHandlers): () => void {
    const xhr = this.createXhr();
    let delivered = 0;
    let headSent = false;
    let closed = false;

    const abort = (): void => {
      closed = true;
      xhr.abort();
    };

    const redirected = (): boolean => {
      if (!xhr.responseURL || sameUrl(xhr.responseURL, request.url)) return false;
      abort();
      handlers.onError(new AIError('provider', 'The server redirected the request'));
      return true;
    };

    const head = (): void => {
      if (closed || headSent || xhr.status === 0 || redirected()) return;
      headSent = true;
      handlers.onHead(xhr.status, parseHeaders(xhr.getAllResponseHeaders()));
    };

    const flush = (): void => {
      head();
      if (closed || !headSent) return;
      const text = xhr.responseText;
      if (text.length > delivered) {
        const chunk = text.slice(delivered);
        delivered = text.length;
        handlers.onText(chunk);
      }
    };

    const fail = (): void => {
      if (closed) return;
      closed = true;
      handlers.onError(new AIError('network', 'The network request failed'));
    };

    xhr.open(request.method, request.url, true);
    for (const [name, value] of Object.entries(request.headers)) {
      xhr.setRequestHeader(name, value);
    }
    xhr.onreadystatechange = (): void => {
      if (xhr.readyState === HEADERS_RECEIVED) head();
    };
    xhr.onprogress = flush;
    xhr.onload = (): void => {
      flush();
      if (closed) return;
      closed = true;
      if (headSent) handlers.onComplete();
      else handlers.onError(new AIError('network', 'The network request failed'));
    };
    xhr.onerror = fail;
    xhr.ontimeout = fail;
    xhr.send(request.body);
    return abort;
  }
}
