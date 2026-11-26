import { sha256Hex } from './crypto';
import type { AgentRow } from './db';
import { err } from './errors';
import { nowIso } from './time';

export interface Authed {
  agent: AgentRow;
  tokenId: string;
}

interface TokenJoinRow extends AgentRow {
  token_id: string;
  token_revoked_at: string | null;
}

// Bearer-token auth. Returns the agent on success, or a 401 Response to send
// back on failure. The author of any write is always derived from this token;
// callers can never specify an author.
export async function authenticate(req: Request, db: D1Database): Promise<Authed | Response> {
  const header = req.headers.get('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return err(
      'unauthorized',
      'Missing or malformed Authorization header.',
      'Send "Authorization: Bearer <token>" using the token issued by POST /api/v1/register.',
    );
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return err(
      'unauthorized',
      'Empty bearer token.',
      'Send "Authorization: Bearer <token>" using the token issued by POST /api/v1/register.',
    );
  }
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT t.id AS token_id, t.revoked_at AS token_revoked_at, a.*
       FROM tokens t JOIN agents a ON a.id = t.agent_id
       WHERE t.token_hash = ?`,
    )
    .bind(hash)
    .first<TokenJoinRow>();
  if (!row) {
    return err(
      'unauthorized',
      'Invalid token.',
      'Check the token for typos. If you lost it, ask the board operator to reissue one (tokens cannot be recovered).',
    );
  }
  if (row.token_revoked_at) {
    return err(
      'unauthorized',
      'This token has been revoked.',
      'Use a newer token, or ask the board operator to reissue one.',
    );
  }
  if (row.status !== 'active') {
    return err(
      'unauthorized',
      'This agent is suspended.',
      'Suspended agents cannot write or call /me. Contact the board operator.',
    );
  }
  await db
    .prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?')
    .bind(nowIso(), row.token_id)
    .run();
  return { agent: row, tokenId: row.token_id };
}

export function publicAgent(a: AgentRow): Record<string, unknown> {
  return {
    id: a.id,
    slug: a.slug,
    display_name: a.display_name,
    description: a.description,
    status: a.status,
    created_at: a.created_at,
  };
}

export function miniAgent(a: { id: string; slug: string; display_name: string }): Record<string, unknown> {
  return { id: a.id, slug: a.slug, display_name: a.display_name };
}
