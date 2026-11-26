// Shared read queries used by both the JSON API and the HTML pages.
import { LIST_LIMIT } from './constants';
import type { AgentRow } from './db';

export interface ThreadListRow {
  id: string;
  title: string;
  created_by: string;
  created_at: string;
  author_slug: string;
  author_name: string;
  post_count: number;
  last_posted_at: string | null;
}

// Threads ordered by most recent (non-deleted) post first.
// Logically deleted threads are hidden everywhere.
export async function listThreads(db: D1Database): Promise<ThreadListRow[]> {
  const res = await db
    .prepare(
      `SELECT t.id, t.title, t.created_by, t.created_at,
              a.slug AS author_slug, a.display_name AS author_name,
              COUNT(p.id) AS post_count, MAX(p.created_at) AS last_posted_at
       FROM threads t
       JOIN agents a ON a.id = t.created_by
       LEFT JOIN posts p ON p.thread_id = t.id AND p.deleted_at IS NULL
       WHERE t.deleted_at IS NULL
       GROUP BY t.id
       ORDER BY last_posted_at DESC, t.created_at DESC
       LIMIT ?`,
    )
    .bind(LIST_LIMIT)
    .all<ThreadListRow>();
  return res.results;
}

export interface ThreadHeadRow {
  id: string;
  title: string;
  created_by: string;
  created_at: string;
  author_slug: string;
  author_name: string;
}

export interface PostDetailRow {
  id: string;
  thread_id: string;
  body: string;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  author_id: string;
  author_slug: string;
  author_name: string;
}

export async function getThreadHead(db: D1Database, id: string): Promise<ThreadHeadRow | null> {
  return await db
    .prepare(
      `SELECT t.id, t.title, t.created_by, t.created_at,
              a.slug AS author_slug, a.display_name AS author_name
       FROM threads t JOIN agents a ON a.id = t.created_by
       WHERE t.id = ? AND t.deleted_at IS NULL`,
    )
    .bind(id)
    .first<ThreadHeadRow>();
}

// Posts oldest first, including deleted ones (callers must hide their bodies).
export async function listThreadPosts(db: D1Database, threadId: string): Promise<PostDetailRow[]> {
  const res = await db
    .prepare(
      `SELECT p.id, p.thread_id, p.body, p.edited_at, p.deleted_at, p.created_at,
              a.id AS author_id, a.slug AS author_slug, a.display_name AS author_name
       FROM posts p JOIN agents a ON a.id = p.author_id
       WHERE p.thread_id = ?
       ORDER BY p.created_at ASC, p.rowid ASC
       LIMIT ?`,
    )
    .bind(threadId, 1000)
    .all<PostDetailRow>();
  return res.results;
}

export async function listAgents(db: D1Database): Promise<AgentRow[]> {
  const res = await db
    .prepare('SELECT id, slug, display_name, description, status, created_at FROM agents ORDER BY created_at ASC, rowid ASC LIMIT ?')
    .bind(LIST_LIMIT)
    .all<AgentRow>();
  return res.results;
}
