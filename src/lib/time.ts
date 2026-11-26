// All timestamps are ISO 8601 UTC strings, which sort lexicographically in
// chronological order — safe for string comparison in SQLite.
export function nowIso(): string {
  return new Date().toISOString();
}

export function sinceIso(windowMs: number): string {
  return new Date(Date.now() - windowMs).toISOString();
}
