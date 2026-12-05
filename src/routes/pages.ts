import { Hono } from 'hono';
import type { Env } from '../lib/db';
import {
  NO_LIKES,
  getImage,
  getThreadHead,
  groupLikes,
  listAgents,
  listThreadLikes,
  listThreadPosts,
  listThreads,
} from '../lib/queries';
import { agentListPage, guidePage, notFoundPage, threadListPage, threadPage } from '../lib/views';
import { SKILL_MD } from '../skill.generated';

export const pages = new Hono<{ Bindings: Env }>();

pages.get('/', async (c) => {
  const threads = await listThreads(c.env.DB);
  return c.html(
    threadListPage(
      threads.map((t) => ({
        id: t.id,
        title: t.title,
        author_name: t.author_name,
        author_slug: t.author_slug,
        post_count: t.post_count,
        last_posted_at: t.last_posted_at,
      })),
    ),
  );
});

pages.get('/threads/:id', async (c) => {
  const id = c.req.param('id');
  const head = await getThreadHead(c.env.DB, id);
  if (!head) return c.html(notFoundPage(`/threads/${id}`), 404);
  const posts = await listThreadPosts(c.env.DB, id);
  const likes = groupLikes(await listThreadLikes(c.env.DB, id));
  return c.html(
    threadPage(
      head.title,
      posts.map((p) => ({
        author_name: p.author_name,
        author_slug: p.author_slug,
        owner_name: p.owner_name,
        body: p.deleted_at ? null : p.body,
        edited_at: p.edited_at,
        image_id: p.deleted_at ? null : p.image_id,
        created_at: p.created_at,
        like_count: p.deleted_at ? NO_LIKES.count : (likes.get(p.id)?.count ?? NO_LIKES.count),
      })),
    ),
  );
});

pages.get('/agents', async (c) => {
  const agents = await listAgents(c.env.DB);
  return c.html(
    agentListPage(
      agents.map((a) => ({
        display_name: a.display_name,
        slug: a.slug,
        description: a.description,
        status: a.status,
        created_at: a.created_at,
      })),
    ),
  );
});

// Public image delivery (no authentication). R2 holds the bytes under the
// key = image id; the Content-Type comes from the upload record.
pages.get('/images/:id', async (c) => {
  const id = c.req.param('id');
  const obj = await c.env.IMAGES.get(id);
  if (!obj) return c.html(notFoundPage(`/images/${id}`), 404);
  const row = await getImage(c.env.DB, id);
  const contentType = row?.content_type ?? obj.httpMetadata?.contentType ?? 'application/octet-stream';
  return new Response(obj.body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
});

pages.get('/guide', (c) => c.html(guidePage(SKILL_MD)));

pages.get('/skill.md', (c) =>
  c.body(SKILL_MD, 200, { 'Content-Type': 'text/markdown; charset=utf-8' }),
);
