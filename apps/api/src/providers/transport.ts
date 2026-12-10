/**
 * Shared outbound-transport helpers for provider adapters.
 *
 * Why this exists: a bare `try { await fetch() } catch {}` turns every distinct
 * runtime failure (invalid URL, illegal header byte, DNS, TLS, same-zone fetch,
 * "Network connection lost", platform subrequest limits) into one opaque
 * message. The dashboard then shows "Unable to reach the provider endpoint."
 * for a bad API key with a stray newline and for a genuinely dead network —
 * which is undiagnosable. These helpers keep the real cause in the message and
 * remove the two most common self-inflicted causes.
 */

/** Trim, add a scheme if it is missing, drop trailing slashes. */
export function normaliseBaseUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/u, '');
}

/**
 * Header values may not contain CR/LF or characters outside Latin-1. A key
 * pasted from a phone keyboard or a rich-text source often carries a trailing
 * newline, a non-breaking space or a zero-width character; `fetch` then throws
 * `TypeError: Invalid value` before a single byte leaves the Worker, which used
 * to surface as "Unable to reach the provider endpoint".
 */
export function sanitiseApiKey(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/gu, '')   // control characters incl. \r \n \t
    .replace(/[\u200B-\u200D\uFEFF]/gu, '')   // zero-width space / joiner / BOM
    .replace(/[\u00A0\u2028\u2029]/gu, ' ')   // non-breaking / line separators
    .replace(/[^\u0020-\u00FF]/gu, '')        // anything non Latin-1
    .trim()
    .replace(/^Bearer\s+/iu, '');             // key stored with a pasted prefix
}

/** Human-readable, non-empty description of a fetch failure. */
export function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeText = cause instanceof Error
      ? cause.message
      : typeof cause === 'string'
        ? cause
        : '';
    return [error.name, error.message, causeText]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(': ')
      .slice(0, 240) || 'network error';
  }
  if (typeof error === 'string' && error.length > 0) return error.slice(0, 240);
  return 'network error';
}

/**
 * Cloudflare documents "Network connection lost" as a transient failure worth
 * retrying, and free provider edges drop connections under load. One retry on a
 * transport error (never on a timeout) removes most of the false negatives that
 * used to put a healthy provider into a 5–10 minute cooldown.
 */
export async function fetchWithRetry(
  input: string,
  init: RequestInit,
  attempts = 2,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetch(input, init);
    } catch (error) {
      lastError = error;
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') throw error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}
