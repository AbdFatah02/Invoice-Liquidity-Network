export class TimeoutError extends Error {
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(`${operation} timed out after ${timeoutMs}ms.`);
    this.name = 'TimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export class HorizonHttpError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    endpoint: string,
    options?: { retryAfterSeconds?: number; cause?: unknown }
  ) {
    super(`Horizon responded with HTTP ${status} for ${endpoint}`);
    this.name = 'HorizonHttpError';
    this.status = status;
    this.endpoint = endpoint;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export class HorizonPageValidationError extends Error {
  readonly field: string;

  constructor(field: string, reason: string) {
    super(`Invalid Horizon response envelope (${field}): ${reason}`);
    this.name = 'HorizonPageValidationError';
    this.field = field;
  }
}
