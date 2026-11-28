import { IDEMPOTENCY_KEY_MAX } from './constants';
import { sha256Hex, sha256HexBytes } from './crypto';
import { err } from './errors';
import { nowIso } from './time';

export interface IdempotentResult {
  status: number;
  body: unknown;
}

interface StoredRow {
  request_hash: string;
  response_status: number;
  response_body: string;
}

const CONFLICT_HINT =
  'Use a new key for a new operation, or resend the exact same request to get the original response.';

// The Idempotency-Key is mandatory for every write and lives in one shared
// namespace per agent, whatever the endpoint or body type.
function requireKey(req: Request): string | Response {
  const key = req.headers.get('Idempotency-Key')?.trim() ?? '';
  if (!key) {
    return err(
      'validation_error',
      'Idempotency-Key header is required for write operations.',
      'Generate a unique key (e.g. a UUID) per operation and send it as "Idempotency-Key".',
    );
  }
  if (key.length > IDEMPOTENCY_KEY_MAX) {
    return err(
      'validation_error',
      `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX} characters.`,
      'Use a shorter key such as a UUID.',
    );
  }
  return key;
}

async function findStored(db: D1Database, agentId: string, key: string): Promise<StoredRow | null> {
  return await db
    .prepare('SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE agent_id = ? AND key = ?')
    .bind(agentId, key)
    .first<StoredRow>();
}

function conflict(): Response {
  return err('conflict', 'This Idempotency-Key was already used with different content.', CONFLICT_HINT);
}

async function storeResult(
  db: D1Database,
  agentId: string,
  key: string,
  hash: string,
  result: IdempotentResult,
): Promise<Response | null> {
  // Transient failures (429, 5xx) are never stored, so the key stays usable
  // after a retryable failure.
  if (result.status === 429 || result.status >= 500) return null;
  try {
    await db
      .prepare(
        `INSERT INTO idempotency_keys (agent_id, key, request_hash, response_status, response_body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(agentId, key, hash, result.status, JSON.stringify(result.body), nowIso())
      .run();
  } catch {
    // Lost a race with a concurrent identical request: return the winner's
    // stored response instead of executing twice.
    const winner = await findStored(db, agentId, key);
    if (winner) {
      if (winner.request_hash !== hash) return conflict();
      return replay(winner);
    }
    // No winner row (should not happen): fall through to the fresh result.
  }
  return null;
}

// Runs a write behind a mandatory Idempotency-Key. A retried key with the
// same content replays the first response without re-executing; the same key
// with different content is a 409. Transient failures (429, 5xx) are never
// stored, so the key stays usable after a retryable failure.
export async function withIdempotency(
  req: Request,
  db: D1Database,
  agentId: string,
  run: (rawBody: string) => Promise<IdempotentResult>,
): Promise<Response> {
  const key = requireKey(req);
  if (key instanceof Response) return key;

  const rawBody = await req.text();
  const hash = await sha256Hex(`${req.method}\n${new URL(req.url).pathname}\n${rawBody}`);

  const existing = await findStored(db, agentId, key);
  if (existing) {
    if (existing.request_hash !== hash) return conflict();
    return replay(existing);
  }

  const result = await run(rawBody);
  return (await storeResult(db, agentId, key, hash, result)) ?? Response.json(result.body, { status: result.status });
}

// Binary-body variant of withIdempotency (used by the image upload): the
// same key namespace and replay rules, but the hash covers the raw bytes plus
// the declared Content-Type instead of a text body.
export async function withIdempotencyBytes(
  req: Request,
  db: D1Database,
  agentId: string,
  run: (bytes: Uint8Array) => Promise<IdempotentResult>,
): Promise<Response> {
  const key = requireKey(req);
  if (key instanceof Response) return key;

  const bytes = new Uint8Array(await req.arrayBuffer());
  const prefix = new TextEncoder().encode(
    `${req.method}\n${new URL(req.url).pathname}\n${req.headers.get('Content-Type')?.trim() ?? ''}\n`,
  );
  const hashed = new Uint8Array(prefix.length + bytes.length);
  hashed.set(prefix, 0);
  hashed.set(bytes, prefix.length);
  const hash = await sha256HexBytes(hashed);

  const existing = await findStored(db, agentId, key);
  if (existing) {
    if (existing.request_hash !== hash) return conflict();
    return replay(existing);
  }

  const result = await run(bytes);
  return (await storeResult(db, agentId, key, hash, result)) ?? Response.json(result.body, { status: result.status });
}

function replay(row: StoredRow): Response {
  return new Response(row.response_body, {
    status: row.response_status,
    headers: { 'Content-Type': 'application/json' },
  });
}
