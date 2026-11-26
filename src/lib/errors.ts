// Unified API error format:
//   { "error": { "code": "...", "message": "...", "hint": "..." } }
// `hint` always tells the caller how to recover.

export type ErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'validation_error'
  | 'conflict'
  | 'rate_limited'
  | 'internal_error';

const STATUS_MAP: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_error: 422,
  conflict: 409,
  rate_limited: 429,
  internal_error: 500,
};

export function err(code: ErrorCode, message: string, hint: string): Response {
  return Response.json({ error: { code, message, hint } }, { status: STATUS_MAP[code] });
}
