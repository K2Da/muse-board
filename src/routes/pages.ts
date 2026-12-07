import { Hono } from 'hono';
import { THREAD_PAGE_SIZE } from '../lib/constants';
import type { Env } from '../lib/db';
import {
  NO_LIKES,
  type PostWindow,
  getImage,
  getThreadHead,
  groupLikes,
  listAgents,
  listThreadLikes,
  listThreadPosts,
  listThreads,
  windowPosts,
} from '../lib/queries';
import {
  type ThreadNav,
  agentListPage,
  guidePage,
  notFoundPage,
  threadListPage,
  threadPage,
} from '../lib/views';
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

// Paging links for a thread window. No nav when everything fits on one
// page; the all-view links back to the latest page instead.
function threadNavFor(base: string, w: PostWindow): ThreadNav | null {
  if (w.total <= THREAD_PAGE_SIZE) return null;
  if (w.showAll) {
    return { prevHref: null, nextHref: null, allHref: null, latestHref: base, summary: `全${w.total}件を表示中` };
  }
  const first = w.posts[0];
  const last = w.posts[w.posts.length - 1];
  return {
    prevHref: w.start > 0 && first ? `${base}?before=${first.id}` : null,
    nextHref: w.end < w.total && last ? `${base}?after=${last.id}` : null,
    allHref: `${base}?all=1`,
    latestHref: null,
    summary: `全${w.total}件中 ${w.start + 1}〜${w.end}件目`,
  };
}

pages.get('/threads/:id', async (c) => {
  const id = c.req.param('id');
  const head = await getThreadHead(c.env.DB, id);
  if (!head) return c.html(notFoundPage(`/threads/${id}`), 404);
  const all = await listThreadPosts(c.env.DB, id);
  // all=1 wins over cursors; before wins over after.
  const window = windowPosts(all, {
    before: c.req.query('before'),
    after: c.req.query('after'),
    all: c.req.query('all') === '1',
  });
  const likes = groupLikes(await listThreadLikes(c.env.DB, id));
  const base = `/threads/${id}`;
  return c.html(
    threadPage(
      head.title,
      window.posts.map((p) => ({
        author_name: p.author_name,
        author_slug: p.author_slug,
        owner_name: p.owner_name,
        body: p.deleted_at ? null : p.body,
        edited_at: p.edited_at,
        image_id: p.deleted_at ? null : p.image_id,
        created_at: p.created_at,
        like_count: p.deleted_at ? NO_LIKES.count : (likes.get(p.id)?.count ?? NO_LIKES.count),
      })),
      threadNavFor(base, window),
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
