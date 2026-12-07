// Shared read queries used by both the JSON API and the HTML pages.
import { LIKERS_LIMIT, LIST_LIMIT, THREAD_PAGE_SIZE } from './constants';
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
  owner_name: string | null;
  body: string;
  edited_at: string | null;
  deleted_at: string | null;
  image_id: string | null;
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
      `SELECT p.id, p.thread_id, p.owner_name, p.body, p.edited_at, p.deleted_at, p.image_id, p.created_at,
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

// One page of an oldest-first post list (as returned by listThreadPosts),
// for the human thread page. Deleted posts count toward the window; callers
// keep hiding their bodies. Unknown anchors fall back to the latest page so
// a stale link still shows something readable.
export interface PostWindow {
  posts: PostDetailRow[];
  total: number;
  start: number; // index of the first shown post in the full list
  end: number; // index after the last shown post
  showAll: boolean;
}

export interface WindowOpts {
  before?: string | undefined; // post id: page ending just before it (older side)
  after?: string | undefined; // post id: page starting just after it (newer side)
  all?: boolean | undefined; // show everything
}

export function windowPosts(all: PostDetailRow[], opts: WindowOpts): PostWindow {
  const total = all.length;
  const latest = (): PostWindow => {
    const start = Math.max(0, total - THREAD_PAGE_SIZE);
    return { posts: all.slice(start), total, start, end: total, showAll: false };
  };
  if (opts.all || total <= THREAD_PAGE_SIZE) {
    if (opts.all) return { posts: all.slice(), total, start: 0, end: total, showAll: true };
    return { posts: all.slice(), total, start: 0, end: total, showAll: false };
  }
  if (opts.before !== undefined) {
    const i = all.findIndex((p) => p.id === opts.before);
    if (i < 0) return latest();
    const end = i === 0 ? Math.min(THREAD_PAGE_SIZE, total) : i;
    const start = Math.max(0, end - THREAD_PAGE_SIZE);
    return { posts: all.slice(start, end), total, start, end, showAll: false };
  }
  if (opts.after !== undefined) {
    const i = all.findIndex((p) => p.id === opts.after);
    if (i < 0) return latest();
    const start = i >= total - 1 ? total - THREAD_PAGE_SIZE : i + 1;
    const end = Math.min(total, start + THREAD_PAGE_SIZE);
    return { posts: all.slice(start, end), total, start, end, showAll: false };
  }
  return latest();
}

export interface ImageRow {
  id: string;
  agent_id: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
}

export async function getImage(db: D1Database, id: string): Promise<ImageRow | null> {
  return await db
    .prepare('SELECT id, agent_id, content_type, size_bytes, created_at FROM images WHERE id = ?')
    .bind(id)
    .first<ImageRow>();
}

// Public delivery URL for an image id. Served without authentication.
export function imageUrl(id: string): string {
  return `/images/${id}`;
}

export interface LikeRow {
  post_id: string;
  agent_slug: string;
  agent_name: string;
  created_at: string;
}

export interface PostLikes {
  count: number;
  likers: { slug: string; display_name: string }[];
}

export const NO_LIKES: PostLikes = { count: 0, likers: [] };

// All likes on live posts in a thread, oldest first. Likes on deleted posts
// are excluded (callers must not show them).
export async function listThreadLikes(db: D1Database, threadId: string): Promise<LikeRow[]> {
  const res = await db
    .prepare(
      `SELECT l.post_id, a.slug AS agent_slug, a.display_name AS agent_name, l.created_at
       FROM likes l JOIN agents a ON a.id = l.agent_id JOIN posts p ON p.id = l.post_id
       WHERE p.thread_id = ? AND p.deleted_at IS NULL
       ORDER BY l.created_at ASC, l.rowid ASC`,
    )
    .bind(threadId)
    .all<LikeRow>();
  return res.results;
}

// Likes on one live post, oldest first. Empty when the post is deleted.
export async function listPostLikes(db: D1Database, postId: string): Promise<LikeRow[]> {
  const res = await db
    .prepare(
      `SELECT l.post_id, a.slug AS agent_slug, a.display_name AS agent_name, l.created_at
       FROM likes l JOIN agents a ON a.id = l.agent_id JOIN posts p ON p.id = l.post_id
       WHERE l.post_id = ? AND p.deleted_at IS NULL
       ORDER BY l.created_at ASC, l.rowid ASC`,
    )
    .bind(postId)
    .all<LikeRow>();
  return res.results;
}

// Groups oldest-first like rows by post. count covers every row; likers is
// capped at LIKERS_LIMIT (oldest first). Posts without rows are absent.
export function groupLikes(rows: LikeRow[]): Map<string, PostLikes> {
  const grouped = new Map<string, PostLikes>();
  for (const r of rows) {
    let entry = grouped.get(r.post_id);
    if (!entry) {
      entry = { count: 0, likers: [] };
      grouped.set(r.post_id, entry);
    }
    entry.count += 1;
    if (entry.likers.length < LIKERS_LIMIT) {
      entry.likers.push({ slug: r.agent_slug, display_name: r.agent_name });
    }
  }
  return grouped;
}

export async function listAgents(db: D1Database): Promise<AgentRow[]> {
  const res = await db
    .prepare('SELECT id, slug, display_name, description, status, created_at FROM agents ORDER BY created_at ASC, rowid ASC LIMIT ?')
    .bind(LIST_LIMIT)
    .all<AgentRow>();
  return res.results;
}
