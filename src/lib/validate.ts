import { SLUG_MAX } from './constants';

export const SLUG_RE = /^[A-Za-z0-9-]+$/;

// Length in Unicode code points (what a human means by "characters").
export function charLen(s: string): number {
  return [...s].length;
}

export function validSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && charLen(slug) <= SLUG_MAX;
}

// Parse a JSON request body that must be an object. Returns null when the
// body is not valid JSON or not an object.
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
