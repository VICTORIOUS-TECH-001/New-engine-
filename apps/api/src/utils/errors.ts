export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code = 'request_error',
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function publicErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return 'Unexpected error.';
}
