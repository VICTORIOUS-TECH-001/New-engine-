import { HttpError } from './errors.js';

function isPrivateIpv4Octets(a: number, b: number): boolean {
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    || (a === 169 && b === 254)           // Link-local / cloud metadata
    || (a === 172 && b >= 16 && b <= 31)  // RFC1918 172.16.0.0/12
    || (a === 192 && b === 168)           // RFC1918 192.168.0.0/16
    || (a === 198 && (b === 18 || b === 19)) // Benchmark 198.18.0.0/15
    || a >= 224;                          // Multicast & reserved 224.0.0.0/4+
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return isPrivateIpv4Octets(parts[0], parts[1]);
}

function parseIpv4MappedIpv6(host: string): [number, number] | null {
  if (!host.startsWith('::ffff:')) return null;
  const suffix = host.slice('::ffff:'.length);
  if (suffix.includes('.')) {
    const parts = suffix.split('.').map(Number);
    if (parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      return [parts[0], parts[1]];
    }
    return [127, 0];
  }
  // WHATWG URL normalizes [::ffff:127.0.0.1] -> [::ffff:7f00:1]
  const groups = suffix.split(':');
  if (groups.length === 2) {
    const high = Number.parseInt(groups[0], 16);
    const low = Number.parseInt(groups[1], 16);
    if (Number.isInteger(high) && Number.isInteger(low) && high >= 0 && high <= 0xffff && low >= 0 && low <= 0xffff) {
      return [(high >> 8) & 0xff, high & 0xff];
    }
  }
  return [127, 0];
}

function isPrivateIpv6(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host.includes(':')) return false;
  if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || /^fe[89ab]/u.test(host)) {
    return true;
  }
  const mapped = parseIpv4MappedIpv6(host);
  if (mapped) {
    return isPrivateIpv4Octets(mapped[0], mapped[1]);
  }
  return false;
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
  if (
    url.username
    || url.password
    || url.hash
    || url.search
    || hostname.endsWith('.local')
    || internalHost
    || (!allowLocalDevelopmentUrl && (localHost || isPrivateIpv4(hostname) || isPrivateIpv6(hostname)))
  ) {
    throw new HttpError(400, 'Provider base URL cannot contain credentials/query parameters or reference a private/local address.', 'invalid_provider_url');
  }
  return url.toString().replace(/\/+$/u, '');
}
