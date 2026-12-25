/** A small XMLHttpRequest over Node's http, enough for the default transport. */
import * as http from 'http';
import type { XhrLike } from '../../providers/XhrTransport';

export class XhrShim implements XhrLike {
  /** React Native follows redirects; set this to behave the same way. */
  static followRedirects = false;
  static aborted = 0;

  readyState = 0;
  status = 0;
  responseText = '';
  responseURL = '';
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;

  private url = '';
  private method = 'GET';
  private readonly headers: Record<string, string> = {};
  private responseHeaders: http.IncomingHttpHeaders = {};
  private request?: http.ClientRequest;
  private done = false;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  getAllResponseHeaders(): string {
    return Object.entries(this.responseHeaders)
      .map(([name, value]) => `${name}: ${String(value)}`)
      .join('\r\n');
  }

  send(body: string): void {
    this.perform(this.url, body);
  }

  abort(): void {
    if (!this.done) XhrShim.aborted += 1;
    this.done = true;
    this.request?.destroy();
  }

  private perform(url: string, body: string): void {
    this.request = http.request(url, { method: this.method, headers: this.headers }, (res) => {
      const location = res.headers.location;
      if (XhrShim.followRedirects && location) {
        res.resume();
        this.perform(new URL(location, url).toString(), body);
        return;
      }
      this.status = res.statusCode ?? 0;
      this.responseURL = url;
      this.responseHeaders = res.headers;
      this.readyState = 2;
      this.onreadystatechange?.();
      // Decodes characters that are split across network chunks.
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (this.done) return;
        this.responseText += chunk;
        this.readyState = 3;
        this.onprogress?.();
      });
      res.on('end', () => {
        if (this.done) return;
        this.done = true;
        this.readyState = 4;
        this.onload?.();
      });
      res.on('error', () => this.failed());
      res.on('aborted', () => this.failed());
    });
    this.request.on('error', () => this.failed());
    this.request.end(body);
  }

  private failed(): void {
    if (this.done) return;
    this.done = true;
    this.readyState = 4;
    this.onerror?.();
  }
}
