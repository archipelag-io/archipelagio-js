/**
 * Archipelag.io SDK Errors
 */

/**
 * Base error class for all Archipelag.io SDK errors.
 *
 * For an API error: `statusCode` (also `status`) is the HTTP status, `code`
 * the API's short error code (such as `not_found`) when it sent one,
 * `message` its text, `details` any further fields (such as the fields that
 * failed validation) and `responseBody` the parsed body.
 */
export class ArchipelagError extends Error {
  statusCode?: number;
  responseBody?: unknown;
  /** The API's error code, such as `invalid_request` or `not_found` */
  code?: string;
  /** Further fields of the error; `{}` when there are none */
  details: Record<string, unknown>;

  constructor(
    message: string,
    statusCode?: number,
    responseBody?: unknown,
    options: { code?: string; details?: Record<string, unknown> } = {}
  ) {
    super(message);
    this.name = 'ArchipelagError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;
    this.code = options.code;
    this.details = options.details ?? {};
  }

  /** The HTTP status (same as `statusCode`) */
  get status(): number | undefined {
    return this.statusCode;
  }
}

/** An API error body, read by `parseErrorBody` */
export interface ParsedError {
  message: string;
  code?: string;
  details: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Read an API error body. Understands:
 *
 * - `{ error: "<code>", message: "<text>", details: {...} }`
 * - `{ error: "<text>" }` (older endpoints)
 * - `{ error: { message, type, code } }` (OpenAI-compatible endpoints)
 *
 * `fallback` (such as the status text) is the message for any other body.
 */
export function parseErrorBody(body: unknown, fallback: string): ParsedError {
  if (!isRecord(body)) return { message: fallback, details: {} };

  const error = body.error;
  const rawDetails = body.details ?? body.errors;
  let details: Record<string, unknown> = isRecord(rawDetails) ? { ...rawDetails } : {};
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

  if (isRecord(error)) {
    const { message, code, ...rest } = error;
    const extra = Object.fromEntries(
      Object.entries(rest).filter(([, value]) => value !== null && value !== undefined)
    );
    details = { ...extra, ...details };
    const errorCode = code ?? error.type;
    return {
      message: text(message) ?? fallback,
      code: errorCode === null || errorCode === undefined || errorCode === '' ? undefined : String(errorCode),
      details,
    };
  }

  const message = text(body.message);
  const errorText = text(error);
  if (errorText) {
    if (message) return { message, code: errorText, details };
    if (/^[a-z][a-z0-9_]*$/.test(errorText)) {
      // A bare code: make it readable
      const readable = errorText.replace(/_/g, ' ');
      return { message: readable[0].toUpperCase() + readable.slice(1), code: errorText, details };
    }
    return { message: errorText, details };
  }
  return { message: message ?? fallback, details };
}

/**
 * Authentication failed (invalid or missing API key)
 */
export class AuthenticationError extends ArchipelagError {
  constructor(message = 'Authentication failed', statusCode = 401) {
    super(message, statusCode);
    this.name = 'AuthenticationError';
  }
}

/**
 * Rate limit exceeded
 */
export class RateLimitError extends ArchipelagError {
  retryAfter?: number;

  constructor(
    message = 'Rate limit exceeded',
    retryAfter?: number,
    statusCode = 429
  ) {
    super(message, statusCode);
    this.name = 'RateLimitError';
    this.retryAfter = retryAfter;
  }
}

/**
 * Insufficient credits
 */
export class InsufficientCreditsError extends ArchipelagError {
  required?: number;
  available?: number;

  constructor(
    message = 'Insufficient credits',
    required?: number,
    available?: number,
    statusCode = 402
  ) {
    super(message, statusCode);
    this.name = 'InsufficientCreditsError';
    this.required = required;
    this.available = available;
  }
}

/**
 * Job execution failed
 */
export class JobFailedError extends ArchipelagError {
  jobId?: string;
  errorCode?: string;

  constructor(message: string, jobId?: string, errorCode?: string) {
    super(message);
    this.name = 'JobFailedError';
    this.jobId = jobId;
    this.errorCode = errorCode;
  }
}

/**
 * Resource not found
 */
export class NotFoundError extends ArchipelagError {
  constructor(message = 'Resource not found', statusCode = 404) {
    super(message, statusCode);
    this.name = 'NotFoundError';
  }
}

/**
 * Validation error
 */
export class ValidationError extends ArchipelagError {
  errors?: Record<string, string[]>;

  constructor(
    message = 'Validation failed',
    errors?: Record<string, string[]>,
    statusCode = 422
  ) {
    super(message, statusCode, undefined, { details: errors });
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

/** The input limit of tool (container) Cargos, in bytes of JSON */
export const TOOL_INPUT_LIMIT = 6 * 1024 * 1024;

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
}

/**
 * A tool Job's input is over the limit (`TOOL_INPUT_LIMIT`, 6 MB of JSON).
 * Thrown before the Job is sent. `size` and `limit` are in bytes.
 */
export class InputTooLargeError extends ValidationError {
  size: number;
  limit: number;

  constructor(size: number, limit = TOOL_INPUT_LIMIT) {
    super(
      `Input is ${formatBytes(size)} as JSON, over the ${formatBytes(limit)} limit for tool ` +
        `Cargos. Base64 makes files a third larger, so the files of one Job can be about ` +
        `${formatBytes(Math.floor((limit * 3) / 4))} together.`,
      undefined
    );
    this.name = 'InputTooLargeError';
    // Raised before sending: no HTTP status
    this.statusCode = undefined;
    this.code = 'input_too_large';
    this.details = { size, limit };
    this.size = size;
    this.limit = limit;
  }
}

/**
 * Request timeout
 */
export class TimeoutError extends ArchipelagError {
  constructor(message = 'Request timed out') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * Connection error
 */
export class ConnectionError extends ArchipelagError {
  constructor(message = 'Connection failed') {
    super(message);
    this.name = 'ConnectionError';
  }
}
