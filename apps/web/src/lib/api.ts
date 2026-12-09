export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

type ApiErrorBody = {
  error?: { message?: string; code?: string };
  message?: string;
};

/**
 * Small fetch wrapper for the admin console.
 *
 * - Sends and accepts JSON only, so provider payloads are never interpreted as HTML.
 * - Normalises every failure into an ApiError with a readable message so the UI can always
 *   show something useful (network failures included, not just HTTP errors).
 */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError('The server could not be reached. Check your connection and try again.', 0, 'network_error');
  }

  const text = await response.text();
  let body: (ApiErrorBody & T) | null = null;
  if (text) {
    try {
      body = JSON.parse(text) as ApiErrorBody & T;
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const message = body?.error?.message
      ?? body?.message
      ?? (response.status === 0 ? 'The server could not be reached.' : `Request failed (${response.status}).`);
    throw new ApiError(message, response.status, body?.error?.code);
  }

  if (body === null) throw new ApiError('The server returned an unreadable response.', response.status, 'invalid_response');
  return body;
}
