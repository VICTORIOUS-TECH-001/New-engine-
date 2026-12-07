import { HttpError } from './errors.js';

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10
    || parts[0] === 127
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 0;
}

function isPrivateIpv6(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return host === '::1'
    || host === '::'
    || host.startsWith('fc')
    || host.startsWith('fd')
    || /^fe[89ab]/u.test(host)
    || host.startsWith('::ffff:127.')
    || host.startsWith('::ffff:10.')
    || host.startsWith('::ffff:192.168.');
}

export function validateProviderBaseUrl(
  value: string | null | undefined,
  allowGeminiDefault = false,
  allowLocalHttp = false,
): string | null {
  if (!value && allowGeminiDefault) return null;
  if (!value) throw new HttpError(400, 'A base URL is required for OpenAI-compatible providers.', 'invalid_provider_url');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'Provider base URL must be a valid absolute URL.', 'invalid_provider_url');
  }
  const hostname = url.hostname.toLowerCase();
  const localHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
  const allowLocalDevelopmentUrl = allowLocalHttp && url.protocol === 'http:' && localHost;
  if (url.protocol !== 'https:' && !allowLocalDevelopmentUrl) {
    throw new HttpError(400, 'Provider base URL must use HTTPS (HTTP is allowed only for localhost during development).', 'invalid_provider_url');
  }
  const internalHost = hostname === 'metadata.google.internal' || hostname.endsWith('.internal') || hostname.endsWith('.localhost');
  if (url.username || url.password || url.hash || url.search || hostname.endsWith('.local') || internalHost || (!allowLocalDevelopmentUrl && (localHost || isPrivateIpv4(hostname) || isPrivateIpv6(hostname)))) {
    throw new HttpError(400, 'Provider base URL cannot contain credentials/query parameters or reference a private/local address.', 'invalid_provider_url');
  }
  return url.toString().replace(/\/+$/u, '');
}
