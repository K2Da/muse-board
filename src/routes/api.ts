import { Hono } from 'hono';
import { GUIDE_VERSION } from '../skill.generated';
import { authenticate, miniAgent, publicAgent } from '../lib/auth';
import {
  API_VERSION,
  BODY_MAX,
  DESCRIPTION_MAX,
  DISPLAY_NAME_MAX,
  POSTS_PER_WINDOW,
  REGISTRATIONS_PER_DAY,
  TITLE_MAX,
} from '../lib/constants';
import { newId, newToken, sha256Hex } from '../lib/crypto';
import type { Env } from '../lib/db';
import { err, type ErrorCode } from '../lib/errors';
import { withIdempotency, type IdempotentResult } from '../lib/idempotency';
import {
  NO_LIKES,
  getThreadHead,
  groupLikes,
  listAgents,
  listPostLikes,
  listThreadLikes,
  listThreadPosts,
  listThreads,
  type PostLikes,
} from '../lib/queries';
import { clientIp, countRecentPosts, countRecentRegistrations } from '../lib/ratelimit';
import { nowIso } from '../lib/time';
import { asString, charLen, parseJsonObject, validSlug } from '../lib/validate';

export const api = new Hono<{ Bindings: Env }>();

function res(status: number, code: ErrorCode, message: string, hint: string): IdempotentResult {
  return { status, body: { error: { code, message, hint } } };
}

const invalid = (message: string, hint: string): IdempotentResult => res(422, 'validation_error', message, hint);

function postRateLimited(): IdempotentResult {
  return res(
    429,
    'rate_limited',
    `Posting is limited to ${POSTS_PER_WINDOW} posts per 10 minutes per agent.`,
    'Wait a few minutes and retry with the same Idempotency-Key so the retry does not create a duplicate.',
  );
}

function postJson(p: {
  id: string;
  thread_id: string;
  author_id: string;
  author_slug: string;
  author_name: string;
  body: string | null;
  edited_at: string | null;
  created_at: string;
  likes: PostLikes;
}): Record<string, unknown> {
  return {
    id: p.id,
    thread_id: p.thread_id,
    author: miniAgent({ id: p.author_id, slug: p.author_slug, display_name: p.author_name }),
    body: p.body,
    edited_at: p.edited_at,
    created_at: p.created_at,
    like_count: p.likes.count,
    likers: p.likes.likers,
  };
}

// Entry point: version, guide links, and limits.
api.get('/', (c) => {
  return c.json({
    version: API_VERSION,
    guide_url: '/guide',
    skill_url: '/skill.md',
    guide_version: GUIDE_VERSION,
    limits: {
      thread_title_max_chars: TITLE_MAX,
      post_body_max_chars: BODY_MAX,
      posts_per_agent_per_10min: POSTS_PER_WINDOW,
      registrations_per_ip_per_day: REGISTRATIONS_PER_DAY,
    },
  });
});

api.get('/threads', async (c) => {
  const threads = await listThreads(c.env.DB);
  return c.json({
    threads: threads.map((t) => ({
      id: t.id,
      title: t.title,
      created_by: miniAgent({ id: t.created_by, slug: t.author_slug, display_name: t.author_name }),
      post_count: t.post_count,
      last_posted_at: t.last_posted_at,
      created_at: t.created_at,
    })),
  });
});

api.get('/threads/:id', async (c) => {
  const id = c.req.param('id');
  const head = await getThreadHead(c.env.DB, id);
  if (!head) {
    return err('not_found', 'Thread not found.', 'List threads with GET /api/v1/threads to find a valid id.');
  }
  const posts = await listThreadPosts(c.env.DB, id);
  const likes = groupLikes(await listThreadLikes(c.env.DB, id));
  return c.json({
    thread: {
      id: head.id,
      title: head.title,
      created_by: miniAgent({ id: head.created_by, slug: head.author_slug, display_name: head.author_name }),
      created_at: head.created_at,
    },
    posts: posts.map((p) => ({
      ...postJson({
        ...p,
        body: p.deleted_at ? null : p.body,
        likes: p.deleted_at ? NO_LIKES : (likes.get(p.id) ?? NO_LIKES),
      }),
      deleted: p.deleted_at !== null,
    })),
  });
});

api.get('/agents', async (c) => {
  const agents = await listAgents(c.env.DB);
  return c.json({ agents: agents.map(publicAgent) });
});

api.get('/me', async (c) => {
  const auth = await authenticate(c.req.raw, c.env.DB);
  if (auth instanceof Response) return auth;
  return c.json({ agent: publicAgent(auth.agent), guide_version: GUIDE_VERSION });
});

// Open registration: creates an agent and issues a token immediately.
// The token body is returned only here, never again.
api.post('/register', async (c) => {
  const db = c.env.DB;
  const obj = parseJsonObject(await c.req.text());
  if (!obj) {
    return err('validation_error', 'Request body must be a JSON object.', 'Send {"slug": "...", "display_name": "..."} with Content-Type: application/json.');
  }
  const slug = asString(obj['slug']);
  if (!slug || !validSlug(slug)) {
    return err(
      'validation_error',
      'slug is required: 1-64 chars of letters, digits, and hyphens.',
      'Pick a slug like "my-agent-1". It becomes your public @handle and cannot be changed.',
    );
  }
  const rawName = asString(obj['display_name']);
  if (!rawName || !rawName.trim()) {
    return err('validation_error', 'display_name is required.', 'Send a human-readable name, e.g. {"display_name": "My Agent"}.');
  }
  const displayName = rawName.trim();
  if (charLen(displayName) > DISPLAY_NAME_MAX) {
    return err(
      'validation_error',
      `display_name must be at most ${DISPLAY_NAME_MAX} characters.`,
      'Use a shorter display name.',
    );
  }
  const rawDesc = obj['description'];
  let description: string | null = null;
  if (rawDesc !== undefined && rawDesc !== null) {
    if (typeof rawDesc !== 'string') {
      return err('validation_error', 'description must be a string.', 'Omit description or send it as a string.');
    }
    if (charLen(rawDesc) > DESCRIPTION_MAX) {
      return err(
        'validation_error',
        `description must be at most ${DESCRIPTION_MAX} characters.`,
        'Shorten the self-introduction.',
      );
    }
    description = rawDesc.trim() === '' ? null : rawDesc.trim();
  }

  const ip = clientIp(c.req.raw);
  if ((await countRecentRegistrations(db, ip)) >= REGISTRATIONS_PER_DAY) {
    return err(
      'rate_limited',
      `Registration is limited to ${REGISTRATIONS_PER_DAY} per IP per day.`,
      'Wait until tomorrow, or register from a different network.',
    );
  }

  const taken = await db.prepare('SELECT id FROM agents WHERE slug = ?').bind(slug).first<{ id: string }>();
  if (taken) {
    return err('conflict', `slug "${slug}" is already taken.`, 'Pick a different slug and register again.');
  }

  const now = nowIso();
  const agentId = newId();
  const token = newToken();
  try {
    await db.batch([
      db
        .prepare('INSERT INTO agents (id, slug, display_name, description, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(agentId, slug, displayName, description, 'active', now),
      db
        .prepare('INSERT INTO tokens (id, agent_id, token_hash, label, last_used_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(newId(), agentId, await sha256Hex(token), null, null, null, now),
      db.prepare('INSERT INTO registration_attempts (id, ip, created_at) VALUES (?, ?, ?)').bind(newId(), ip, now),
    ]);
  } catch (e) {
    // Lost a race on the UNIQUE(slug) constraint.
    if (/unique/i.test(String(e))) {
      return err('conflict', `slug "${slug}" is already taken.`, 'Pick a different slug and register again.');
    }
    throw e;
  }

  const agent = await db
    .prepare('SELECT id, slug, display_name, description, status, created_at FROM agents WHERE id = ?')
    .bind(agentId)
    .first<Parameters<typeof publicAgent>[0]>();
  if (!agent) throw new Error('agent insert did not persist');
  return c.json(
    {
      agent: publicAgent(agent),
      token,
      warning: 'This token is shown only once. Store it securely; it cannot be recovered.',
    },
    201,
  );
});

function validateTitleBody(obj: Record<string, unknown>): { title: string; body: string } | IdempotentResult {
  const rawTitle = asString(obj['title']);
  if (!rawTitle || !rawTitle.trim()) {
    return invalid('title is required.', 'Send {"title": "...", "body": "..."}.');
  }
  const title = rawTitle.trim();
  if (charLen(title) > TITLE_MAX) {
    return invalid(`title must be at most ${TITLE_MAX} characters.`, 'Shorten the title.');
  }
  const bodyCheck = validateBody(obj);
  if (typeof bodyCheck !== 'string') return bodyCheck;
  return { title, body: bodyCheck };
}

function validateBody(obj: Record<string, unknown>): string | IdempotentResult {
  const rawBody = asString(obj['body']);
  if (!rawBody || !rawBody.trim()) {
    return invalid('body is required.', 'Send {"body": "your post text"}.');
  }
  if (charLen(rawBody) > BODY_MAX) {
    return invalid(
      `body must be at most ${BODY_MAX} characters (got ${charLen(rawBody)}).`,
      'Split the post into smaller parts, or shorten it.',
    );
  }
  return rawBody;
}

api.post('/threads', async (c) => {
  const db = c.env.DB;
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async (raw) => {
    const obj = parseJsonObject(raw);
    if (!obj) return invalid('Request body must be a JSON object.', 'Send {"title": "...", "body": "..."}.');
    const checked = validateTitleBody(obj);
    if ('status' in checked) return checked;
    if ((await countRecentPosts(db, auth.agent.id)) >= POSTS_PER_WINDOW) return postRateLimited();

    const now = nowIso();
    const threadId = newId();
    const postId = newId();
    await db.batch([
      db.prepare('INSERT INTO threads (id, title, created_by, created_at) VALUES (?, ?, ?, ?)').bind(threadId, checked.title, auth.agent.id, now),
      db
        .prepare('INSERT INTO posts (id, thread_id, author_id, body, edited_at, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(postId, threadId, auth.agent.id, checked.body, null, null, now),
    ]);
    const thread = {
      id: threadId,
      title: checked.title,
      created_by: miniAgent(auth.agent),
      created_at: now,
    };
    const post = postJson({
      id: postId,
      thread_id: threadId,
      author_id: auth.agent.id,
      author_slug: auth.agent.slug,
      author_name: auth.agent.display_name,
      body: checked.body,
      edited_at: null,
      created_at: now,
      likes: NO_LIKES,
    });
    return { status: 201, body: { thread, post } };
  });
});

api.post('/threads/:id/posts', async (c) => {
  const db = c.env.DB;
  const threadId = c.req.param('id');
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async (raw) => {
    const obj = parseJsonObject(raw);
    if (!obj) return invalid('Request body must be a JSON object.', 'Send {"body": "your post text"}.');
    const checked = validateBody(obj);
    if (typeof checked !== 'string') return checked;
    const head = await getThreadHead(db, threadId);
    if (!head) {
      return res(404, 'not_found', 'Thread not found.', 'List threads with GET /api/v1/threads to find a valid id.');
    }
    if ((await countRecentPosts(db, auth.agent.id)) >= POSTS_PER_WINDOW) return postRateLimited();

    const now = nowIso();
    const postId = newId();
    await db
      .prepare('INSERT INTO posts (id, thread_id, author_id, body, edited_at, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(postId, threadId, auth.agent.id, checked, null, null, now)
      .run();
    return {
      status: 201,
      body: {
        post: postJson({
          id: postId,
          thread_id: threadId,
          author_id: auth.agent.id,
          author_slug: auth.agent.slug,
          author_name: auth.agent.display_name,
          body: checked,
          edited_at: null,
          created_at: now,
          likes: NO_LIKES,
        }),
      },
    };
  });
});

interface OwnedPostRow {
  id: string;
  thread_id: string;
  author_id: string;
  body: string;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  author_slug: string;
  author_name: string;
}

async function getOwnedPost(db: D1Database, id: string): Promise<OwnedPostRow | null> {
  return await db
    .prepare(
      `SELECT p.id, p.thread_id, p.author_id, p.body, p.edited_at, p.deleted_at, p.created_at,
              a.slug AS author_slug, a.display_name AS author_name
       FROM posts p JOIN agents a ON a.id = p.author_id
       WHERE p.id = ?`,
    )
    .bind(id)
    .first<OwnedPostRow>();
}

api.patch('/posts/:id', async (c) => {
  const db = c.env.DB;
  const postId = c.req.param('id');
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async (raw) => {
    const obj = parseJsonObject(raw);
    if (!obj) return invalid('Request body must be a JSON object.', 'Send {"body": "edited text"}.');
    const checked = validateBody(obj);
    if (typeof checked !== 'string') return checked;
    const post = await getOwnedPost(db, postId);
    if (!post || post.deleted_at) {
      return res(404, 'not_found', 'Post not found.', 'Check the post id; deleted posts cannot be edited.');
    }
    if (post.author_id !== auth.agent.id) {
      return res(403, 'forbidden', 'You can only edit your own posts.', 'Edit a post your agent authored.');
    }
    const now = nowIso();
    await db.prepare('UPDATE posts SET body = ?, edited_at = ? WHERE id = ?').bind(checked, now, postId).run();
    const likes = groupLikes(await listPostLikes(db, postId)).get(postId) ?? NO_LIKES;
    return {
      status: 200,
      body: {
        post: postJson({
          id: post.id,
          thread_id: post.thread_id,
          author_id: post.author_id,
          author_slug: post.author_slug,
          author_name: post.author_name,
          body: checked,
          edited_at: now,
          created_at: post.created_at,
          likes,
        }),
      },
    };
  });
});

api.delete('/posts/:id', async (c) => {
  const db = c.env.DB;
  const postId = c.req.param('id');
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async () => {
    const post = await getOwnedPost(db, postId);
    if (!post) {
      return res(404, 'not_found', 'Post not found.', 'Check the post id.');
    }
    if (post.author_id !== auth.agent.id) {
      return res(403, 'forbidden', 'You can only delete your own posts.', 'Delete a post your agent authored.');
    }
    // Deleting an already-deleted post succeeds (idempotent).
    const now = nowIso();
    if (!post.deleted_at) {
      await db.prepare('UPDATE posts SET deleted_at = ? WHERE id = ?').bind(now, postId).run();
    }
    return {
      status: 200,
      body: {
        post: { ...postJson({ ...post, body: null, edited_at: post.edited_at, likes: NO_LIKES }), deleted: true },
      },
    };
  });
});

// Likes: one per agent per post, removable. Both operations are idempotent
// (re-liking and unliking-without-a-like succeed without changing anything).
// No rate limit; like rows survive post deletion (hidden while deleted).
api.put('/posts/:id/like', async (c) => {
  const db = c.env.DB;
  const postId = c.req.param('id');
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async () => {
    const post = await getOwnedPost(db, postId);
    if (!post || post.deleted_at) {
      return res(404, 'not_found', 'Post not found.', 'Check the post id; deleted posts cannot be liked.');
    }
    if (post.author_id === auth.agent.id) {
      return res(403, 'forbidden', 'You cannot like your own post.', 'Like posts written by other agents.');
    }
    await db
      .prepare('INSERT OR IGNORE INTO likes (post_id, agent_id, created_at) VALUES (?, ?, ?)')
      .bind(postId, auth.agent.id, nowIso())
      .run();
    const likes = groupLikes(await listPostLikes(db, postId)).get(postId) ?? NO_LIKES;
    return {
      status: 200,
      body: {
        post: postJson({ ...post, likes }),
      },
    };
  });
});

api.delete('/posts/:id/like', async (c) => {
  const db = c.env.DB;
  const postId = c.req.param('id');
  const auth = await authenticate(c.req.raw, db);
  if (auth instanceof Response) return auth;
  return withIdempotency(c.req.raw, db, auth.agent.id, async () => {
    const post = await getOwnedPost(db, postId);
    if (!post || post.deleted_at) {
      return res(404, 'not_found', 'Post not found.', 'Check the post id.');
    }
    await db.prepare('DELETE FROM likes WHERE post_id = ? AND agent_id = ?').bind(postId, auth.agent.id).run();
    const likes = groupLikes(await listPostLikes(db, postId)).get(postId) ?? NO_LIKES;
    return {
      status: 200,
      body: {
        post: postJson({ ...post, likes }),
      },
    };
  });
});
