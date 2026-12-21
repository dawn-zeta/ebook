export type SourceErrorCode =
  | 'LOGIN_REQUIRED'
  | 'VERIFY_REQUIRED'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP'
  | 'PARSE'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'UNSUPPORTED'
  | 'URL_BLOCKED'
  | 'PLUGIN_ERROR'
  | 'NOT_CONFIGURED';

export interface SourceErrorExtra {
  status?: number;
  retryAfterMs?: number;
}

export class SourceError extends Error {
  code: SourceErrorCode;
  status?: number;
  retryAfterMs?: number;

  constructor(code: SourceErrorCode, message: string, extra: SourceErrorExtra = {}) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
  }
}

export function toSourceError(err: unknown): SourceError {
  if (err instanceof SourceError) return err;
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return new SourceError('TIMEOUT', '请求超时');
    }
    return new SourceError('NETWORK', err.message || '网络错误');
  }
  return new SourceError('NETWORK', String(err));
}

export function serializeError(err: unknown): { code: string; message: string; status?: number } {
  const se = toSourceError(err);
  return { code: se.code, message: se.message, status: se.status };
}
