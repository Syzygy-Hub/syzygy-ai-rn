import { AIError } from '../contracts/AIError';

const URL_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^#]*)/i;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Throws `invalid_request` unless the key can safely be sent to this URL. */
export function checkUrl(url: string, allowInsecureHttp: boolean): void {
  const match = URL_PATTERN.exec(url);
  if (match?.[2].includes('@')) {
    throw new AIError('invalid_request', 'The URL must not contain a user name or password');
  }
  // Backslashes and spaces are read differently by different URL parsers.
  if (!match || /[\s\\]/.test(url) || match[2] === '') {
    throw new AIError('invalid_request', 'The base URL is not a valid http or https URL');
  }
  const scheme = match[1].toLowerCase();
  if (scheme === 'https') return;
  if (scheme !== 'http') {
    throw new AIError('invalid_request', 'The base URL is not a valid http or https URL');
  }
  const authority = match[2].toLowerCase();
  const host = authority.replace(/:\d*$/, '');
  if (!allowInsecureHttp && !LOOPBACK_HOSTS.includes(host)) {
    throw new AIError('invalid_request', 'Plain http is only allowed for localhost');
  }
}

function normalise(url: string): string {
  const match = URL_PATTERN.exec(url);
  if (!match) return url;
  const scheme = match[1].toLowerCase();
  const defaultPort = scheme === 'https' ? /:443$/ : /:80$/;
  const authority = match[2].toLowerCase().replace(defaultPort, '');
  const path = match[3] === '' ? '/' : match[3];
  let decoded = path;
  try {
    decoded = decodeURI(path);
  } catch {
    // Keep the path as it is.
  }
  return `${scheme}://${authority}${decoded}`;
}

export function sameUrl(first: string, second: string): boolean {
  return normalise(first) === normalise(second);
}
