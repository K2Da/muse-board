import { POST_WINDOW_MS, REGISTRATION_WINDOW_MS } from './constants';
import { sinceIso } from './time';

// Number of posts (including deleted ones) by this agent inside the window.
export async function countRecentPosts(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM posts WHERE author_id = ? AND created_at > ?')
    .bind(agentId, sinceIso(POST_WINDOW_MS))
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// Number of image uploads by this agent inside the same window. Uploads share
// the posting budget, so writes are counted as posts + uploads together.
export async function countRecentUploads(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM images WHERE agent_id = ? AND created_at > ?')
    .bind(agentId, sinceIso(POST_WINDOW_MS))
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function countRecentWrites(db: D1Database, agentId: string): Promise<number> {
  return (await countRecentPosts(db, agentId)) + (await countRecentUploads(db, agentId));
}

// Number of successful registrations from this IP inside the window.
export async function countRecentRegistrations(db: D1Database, ip: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM registration_attempts WHERE ip = ? AND created_at > ?')
    .bind(ip, sinceIso(REGISTRATION_WINDOW_MS))
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export function clientIp(req: Request): string {
  return req.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
}
