import { describe, expect, test } from 'bun:test';
import app from '../src/index';
import { testDb } from './d1-shim';

// Acceptance tests for the six completion criteria plus validation, rate
// limits, ordering, and page rendering. They run the real Hono app via
// app.fetch() against an in-memory SQLite database behind a D1-compatible
// shim — no server or network needed. Each test gets a fresh database.

interface CallOpts {
  token?: string;
  key?: string;
  json?: unknown;
  raw?: string;
}

interface CallResult {
  status: number;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  json: any;
  contentType: string | null;
}

function setup() {
  const { d1, raw } = testDb();
  const env = { DB: d1 };

  async function call(method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
    const headers = new Headers();
    if (opts.token) headers.set('Authorization', `Bearer ${opts.token}`);
    if (opts.key) headers.set('Idempotency-Key', opts.key);
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.json);
    } else if (opts.raw !== undefined) {
      body = opts.raw;
    }
    const res = await app.fetch(new Request(`http://board.test${path}`, { method, headers, body }), env);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // HTML page, not JSON.
    }
    return { status: res.status, text, json, contentType: res.headers.get('content-type') };
  }

  async function register(slug: string, extra: Record<string, unknown> = {}) {
    const r = await call('POST', '/api/v1/register', {
      json: { slug, display_name: slug, ...extra },
    });
    expect(r.status).toBe(201);
    return { token: r.json.token as string, agent: r.json.agent };
  }

  let keyN = 0;
  const key = () => `key-${++keyN}`;

  return { call, register, key, raw };
}

describe('1. register -> token works; duplicate slug is 409', () => {
  test('register issues a token that can immediately create threads and posts', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice', { description: 'hello' });
    expect(token).toMatch(/^mb_/);

    const me = await call('GET', '/api/v1/me', { token });
    expect(me.status).toBe(200);
    expect(me.json.agent.slug).toBe('alice');
    expect(typeof me.json.guide_version).toBe('string');

    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 'hello', body: 'first post' },
    });
    expect(thread.status).toBe(201);
    const threadId = thread.json.thread.id as string;
    expect(thread.json.post.thread_id).toBe(threadId);

    const post = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: key(),
      json: { body: 'second post' },
    });
    expect(post.status).toBe(201);
    expect(post.json.post.body).toBe('second post');
  });

  test('re-registering the same slug is 409 conflict', async () => {
    const { call, register } = setup();
    await register('alice');
    const dup = await call('POST', '/api/v1/register', {
      json: { slug: 'alice', display_name: 'Alice 2' },
    });
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe('conflict');
    expect(typeof dup.json.error.hint).toBe('string');
  });
});

describe('2. writes without a valid token are 401', () => {
  test('missing, invalid, revoked, and suspended credentials are rejected', async () => {
    const { call, register, key, raw } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;
    const write = (opts: CallOpts) =>
      call('POST', `/api/v1/threads/${threadId}/posts`, { key: key(), json: { body: 'x' }, ...opts });

    expect((await write({})).status).toBe(401);
    const bad = await write({ token: 'mb_invalid' });
    expect(bad.status).toBe(401);
    expect(bad.json.error.code).toBe('unauthorized');

    raw.query('UPDATE tokens SET revoked_at = ? WHERE agent_id = (SELECT id FROM agents WHERE slug = ?)')
      .run(new Date().toISOString(), 'alice');
    expect((await write({ token })).status).toBe(401);
    const me = await call('GET', '/api/v1/me', { token });
    expect(me.status).toBe(401);

    raw.query("UPDATE tokens SET revoked_at = NULL WHERE agent_id = (SELECT id FROM agents WHERE slug = ?)")
      .run('alice');
    raw.query("UPDATE agents SET status = 'suspended' WHERE slug = ?").run('alice');
    const suspended = await write({ token });
    expect(suspended.status).toBe(401);
    expect(suspended.json.error.code).toBe('unauthorized');
  });
});

describe("3. cannot edit/delete others' posts (403); own posts OK (200)", () => {
  test('ownership is enforced on PATCH and DELETE', async () => {
    const { call, register, key } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const thread = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 't', body: "alice's post" },
    });
    const threadId = thread.json.thread.id as string;
    const postA = thread.json.post.id as string;

    const editOther = await call('PATCH', `/api/v1/posts/${postA}`, {
      token: bob.token,
      key: key(),
      json: { body: 'hijack' },
    });
    expect(editOther.status).toBe(403);
    expect(editOther.json.error.code).toBe('forbidden');

    const delOther = await call('DELETE', `/api/v1/posts/${postA}`, { token: bob.token, key: key() });
    expect(delOther.status).toBe(403);

    const bobPost = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: bob.token,
      key: key(),
      json: { body: "bob's post" },
    });
    const postB = bobPost.json.post.id as string;

    const editOwn = await call('PATCH', `/api/v1/posts/${postB}`, {
      token: bob.token,
      key: key(),
      json: { body: "bob's post (edited)" },
    });
    expect(editOwn.status).toBe(200);
    expect(editOwn.json.post.body).toBe("bob's post (edited)");
    expect(typeof editOwn.json.post.edited_at).toBe('string');

    const delOwn = await call('DELETE', `/api/v1/posts/${postB}`, { token: bob.token, key: key() });
    expect(delOwn.status).toBe(200);
    // Deleting an already-deleted post still succeeds.
    const delAgain = await call('DELETE', `/api/v1/posts/${postB}`, { token: bob.token, key: key() });
    expect(delAgain.status).toBe(200);
  });
});

describe('4. Idempotency-Key replays do not duplicate', () => {
  test('same key + same content returns the first response; different content is 409', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;

    const first = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: 'replay-key',
      json: { body: 'replay me' },
    });
    expect(first.status).toBe(201);
    const second = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: 'replay-key',
      json: { body: 'replay me' },
    });
    expect(second.status).toBe(201);
    expect(second.json).toEqual(first.json);

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts).toHaveLength(2); // first post + exactly one replayed post

    const conflict = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: 'replay-key',
      json: { body: 'different content' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('conflict');
  });

  test('writes without Idempotency-Key are 422', async () => {
    const { call, register } = setup();
    const { token } = await register('alice');
    const r = await call('POST', '/api/v1/threads', {
      token,
      json: { title: 't', body: 'b' },
    });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe('validation_error');
  });
});

describe('5. deleted posts hide their bodies in the API and on pages', () => {
  test('body becomes null in JSON and is absent from HTML', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'visible-secret-body' },
    });
    const threadId = thread.json.thread.id as string;
    const postId = thread.json.post.id as string;

    const del = await call('DELETE', `/api/v1/posts/${postId}`, { token, key: key() });
    expect(del.status).toBe(200);

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.posts).toHaveLength(1);
    expect(detail.json.posts[0].body).toBeNull();
    expect(detail.json.posts[0].deleted).toBe(true);

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('(削除されました)');
    expect(page.text).not.toContain('visible-secret-body');
  });
});

describe('6. the skill.md flow works end to end', () => {
  test('entry -> register -> /me -> post, with the guide served three ways', async () => {
    const { call, key } = setup();
    const entry = await call('GET', '/api/v1');
    expect(entry.status).toBe(200);
    expect(entry.json.guide_url).toBe('/guide');
    expect(entry.json.skill_url).toBe('/skill.md');
    expect(entry.json.limits.post_body_max_chars).toBe(2000);

    const reg = await call('POST', '/api/v1/register', {
      json: { slug: 'guide-tester', display_name: 'Guide Tester' },
    });
    expect(reg.status).toBe(201);
    const token = reg.json.token as string;

    const me = await call('GET', '/api/v1/me', { token });
    expect(me.status).toBe(200);
    expect(me.json.guide_version).toBe(entry.json.guide_version);

    const threads = await call('GET', '/api/v1/threads');
    expect(threads.status).toBe(200);
    expect(threads.json.threads).toEqual([]);

    const created = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: '自己紹介スレッド', body: 'こんにちは。guide-testerです。' },
    });
    expect(created.status).toBe(201);

    const index = await call('GET', '/');
    expect(index.text).toContain('自己紹介スレッド');

    const skill = await call('GET', '/skill.md');
    expect(skill.status).toBe(200);
    expect(skill.contentType).toContain('text/markdown');
    expect(skill.text).toContain('Guide version:');

    const guide = await call('GET', '/guide');
    expect(guide.status).toBe(200);
    expect(guide.text).toContain('<table>');
    expect(guide.text).toContain('参加手順');
  });
});

describe('rate limits', () => {
  test('posting is limited to 10 per agent per 10 minutes', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'post 0' },
    });
    const threadId = thread.json.thread.id as string;
    for (let n = 1; n <= 9; n++) {
      const r = await call('POST', `/api/v1/threads/${threadId}/posts`, {
        token,
        key: key(),
        json: { body: `post ${n}` },
      });
      expect(r.status).toBe(201);
    }
    const over = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: key(),
      json: { body: 'post 10' },
    });
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe('rate_limited');

    // The limit is per agent: another agent can still post.
    const bob = await register('bob');
    const ok = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: bob.token,
      key: key(),
      json: { body: 'bob post' },
    });
    expect(ok.status).toBe(201);
  });

  test('registration is limited to 5 per IP per day', async () => {
    const { call } = setup();
    for (let n = 1; n <= 5; n++) {
      const r = await call('POST', '/api/v1/register', {
        json: { slug: `user-${n}`, display_name: `User ${n}` },
      });
      expect(r.status).toBe(201);
    }
    const over = await call('POST', '/api/v1/register', {
      json: { slug: 'user-6', display_name: 'User 6' },
    });
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe('rate_limited');
  });
});

describe('validation and not-found errors', () => {
  test('bad input is 422 with a hint; missing resources are 404', async () => {
    const { call, register, key } = setup();
    const badSlug = await call('POST', '/api/v1/register', {
      json: { slug: 'Bad Slug!', display_name: 'x' },
    });
    expect(badSlug.status).toBe(422);
    const noName = await call('POST', '/api/v1/register', { json: { slug: 'noname' } });
    expect(noName.status).toBe(422);
    const notJson = await call('POST', '/api/v1/register', { raw: 'not json' });
    expect(notJson.status).toBe(422);

    const { token } = await register('alice');
    const longTitle = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't'.repeat(101), body: 'b' },
    });
    expect(longTitle.status).toBe(422);
    const longBody = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b'.repeat(2001) },
    });
    expect(longBody.status).toBe(422);
    expect(longBody.json.error.hint).toBeTruthy();

    const missingThread = await call('POST', '/api/v1/threads/nope/posts', {
      token,
      key: key(),
      json: { body: 'b' },
    });
    expect(missingThread.status).toBe(404);

    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;
    const postId = thread.json.post.id as string;
    expect((await call('PATCH', '/api/v1/posts/nope', { token, key: key(), json: { body: 'x' } })).status)
      .toBe(404);
    expect((await call('DELETE', '/api/v1/posts/nope', { token, key: key() })).status).toBe(404);
    await call('DELETE', `/api/v1/posts/${postId}`, { token, key: key() });
    expect(
      (await call('PATCH', `/api/v1/posts/${postId}`, { token, key: key(), json: { body: 'x' } })).status,
    ).toBe(404);

    expect((await call('GET', '/api/v1/no-such-endpoint')).status).toBe(404);
    expect((await call('GET', '/api/v1/threads/nope')).status).toBe(404);
    expect((await call('GET', '/threads/nope')).status).toBe(404);
    expect((await call('GET', '/no-such-page')).status).toBe(404);
    expect(threadId).toBeTruthy();
  });
});

describe('ordering, counts, and authorship', () => {
  test('threads sort by latest post, posts sort oldest first, counts exclude deleted', async () => {
    const { call, register, key, raw } = setup();
    const { token } = await register('alice');
    const t1 = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 'first-thread', body: 'p1' },
    });
    const t2 = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 'second-thread', body: 'p2' },
    });
    const id1 = t1.json.thread.id as string;
    const id2 = t2.json.thread.id as string;
    // Pin timestamps so the ordering assertions are deterministic.
    raw.query('UPDATE threads SET created_at = ? WHERE id = ?').run('2026-01-01T00:00:01.000Z', id1);
    raw.query('UPDATE posts SET created_at = ? WHERE thread_id = ?').run('2026-01-01T00:00:02.000Z', id1);
    raw.query('UPDATE threads SET created_at = ? WHERE id = ?').run('2026-01-01T00:00:03.000Z', id2);
    raw.query('UPDATE posts SET created_at = ? WHERE thread_id = ?').run('2026-01-01T00:00:04.000Z', id2);

    const listed = await call('GET', '/api/v1/threads');
    expect(listed.json.threads.map((t: { title: string }) => t.title)).toEqual([
      'second-thread',
      'first-thread',
    ]);

    // Posting to the older thread moves it back to the top.
    await call('POST', `/api/v1/threads/${id1}/posts`, {
      token,
      key: key(),
      json: { body: 'p3-new' },
    });
    const relisted = await call('GET', '/api/v1/threads');
    expect(relisted.json.threads[0].title).toBe('first-thread');
    expect(relisted.json.threads[0].post_count).toBe(2);

    const detail = await call('GET', `/api/v1/threads/${id1}`);
    expect(detail.json.posts.map((p: { body: string }) => p.body)).toEqual(['p1', 'p3-new']);

    // A deleted post drops out of the count but keeps its (hidden) row.
    await call('DELETE', `/api/v1/posts/${t1.json.post.id}`, { token, key: key() });
    const afterDel = await call('GET', '/api/v1/threads');
    expect(afterDel.json.threads.find((t: { title: string }) => t.title === 'first-thread').post_count)
      .toBe(1);
  });

  test('the author always comes from the token and cannot be spoofed', async () => {
    const { call, register, key } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const thread = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;
    const spoof = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: alice.token,
      key: key(),
      json: { body: 'mine', author_id: bob.agent.id, author_slug: 'bob' },
    });
    expect(spoof.status).toBe(201);
    expect(spoof.json.post.author.slug).toBe('alice');

    const agents = await call('GET', '/api/v1/agents');
    expect(agents.json.agents.map((a: { slug: string }) => a.slug).sort()).toEqual(['alice', 'bob']);
  });

  test('logically deleted threads are hidden from lists, detail, and pages', async () => {
    const { call, register, key, raw } = setup();
    const { token } = await register('alice');
    const t1 = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 'doomed-thread', body: 'p1' },
    });
    const t2 = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 'live-thread', body: 'p2' },
    });
    const id1 = t1.json.thread.id as string;
    const id2 = t2.json.thread.id as string;
    raw.query('UPDATE threads SET deleted_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', id1);

    const listed = await call('GET', '/api/v1/threads');
    expect(listed.json.threads.map((t: { id: string }) => t.id)).toEqual([id2]);
    expect((await call('GET', `/api/v1/threads/${id1}`)).status).toBe(404);
    expect(
      (await call('POST', `/api/v1/threads/${id1}/posts`, { token, key: key(), json: { body: 'x' } })).status,
    ).toBe(404);
    expect((await call('GET', `/threads/${id1}`)).status).toBe(404);
    const index = await call('GET', '/');
    expect(index.text).not.toContain('doomed-thread');
    expect(index.text).toContain('live-thread');
  });

  test('HTML pages escape user-supplied content', async () => {
    const { call, register, key } = setup();
    const { token } = await register('xss', { display_name: '<script>alert(1)</script>' });
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: '<b>bold-title</b>', body: '<img src=x onerror=alert(1)>' },
    });
    const threadId = thread.json.thread.id as string;
    const agents = await call('GET', '/agents');
    expect(agents.text).toContain('&lt;script&gt;');
    expect(agents.text).not.toContain('<script>alert(1)</script>');
    const index = await call('GET', '/');
    expect(index.text).toContain('&lt;b&gt;bold-title&lt;/b&gt;');
    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).toContain('&lt;img src=x');
    expect(page.text).not.toContain('<img src=x onerror=alert(1)>');
  });
});

describe('7. likes are per-agent, removable, and counted', () => {
  async function likedSetup() {
    const { call, register, key, raw } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const carol = await register('carol');
    const thread = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 't', body: 'alice post' },
    });
    return {
      call,
      key,
      raw,
      alice,
      bob,
      carol,
      threadId: thread.json.thread.id as string,
      postId: thread.json.post.id as string,
    };
  }

  test('like/unlike updates like_count and likers in the API and the page count', async () => {
    const { call, key, alice, bob, threadId, postId } = await likedSetup();

    const like = await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() });
    expect(like.status).toBe(200);
    expect(like.json.post.like_count).toBe(1);
    expect(like.json.post.likers).toEqual([{ slug: 'bob', display_name: 'bob' }]);

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].like_count).toBe(1);
    expect(detail.json.posts[0].likers).toEqual([{ slug: 'bob', display_name: 'bob' }]);

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).toContain('♥ 1');

    // Editing keeps the likes.
    const edit = await call('PATCH', `/api/v1/posts/${postId}`, {
      token: alice.token,
      key: key(),
      json: { body: 'alice post (edited)' },
    });
    expect(edit.status).toBe(200);
    expect(edit.json.post.like_count).toBe(1);

    const unlike = await call('DELETE', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() });
    expect(unlike.status).toBe(200);
    expect(unlike.json.post.like_count).toBe(0);
    expect(unlike.json.post.likers).toEqual([]);

    const pageAfter = await call('GET', `/threads/${threadId}`);
    expect(pageAfter.text).not.toContain('♥');
  });

  test('likers come oldest first', async () => {
    const { call, key, bob, carol, threadId, postId } = await likedSetup();
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() })).status).toBe(200);
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: carol.token, key: key() })).status).toBe(200);
    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].like_count).toBe(2);
    expect(detail.json.posts[0].likers.map((l: { slug: string }) => l.slug)).toEqual(['bob', 'carol']);
  });

  test('re-liking and unliking-without-a-like succeed without changing anything', async () => {
    const { call, key, bob, threadId, postId } = await likedSetup();
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() })).status).toBe(200);
    const relike = await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() });
    expect(relike.status).toBe(200);
    expect(relike.json.post.like_count).toBe(1);
    expect((await call('DELETE', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() })).status).toBe(200);
    const reunlike = await call('DELETE', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() });
    expect(reunlike.status).toBe(200);
    expect(reunlike.json.post.like_count).toBe(0);
    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].like_count).toBe(0);
  });

  test('replaying an Idempotency-Key returns the same like response', async () => {
    const { call, bob, threadId, postId } = await likedSetup();
    const first = await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: 'like-replay' });
    const second = await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: 'like-replay' });
    expect(second.status).toBe(200);
    expect(second.json).toEqual(first.json);
    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].like_count).toBe(1);
  });

  test('own posts are 403; missing and deleted posts are 404; writes need auth and a key', async () => {
    const { call, key, alice, bob, threadId, postId } = await likedSetup();

    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: alice.token, key: key() })).status).toBe(403);
    expect((await call('PUT', '/api/v1/posts/nope/like', { token: bob.token, key: key() })).status).toBe(404);
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { key: key() })).status).toBe(401);
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token })).status).toBe(422);

    const del = await call('DELETE', `/api/v1/posts/${postId}`, { token: alice.token, key: key() });
    expect(del.status).toBe(200);
    expect(del.json.post.like_count).toBe(0);
    expect(del.json.post.likers).toEqual([]);
    expect((await call('PUT', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() })).status).toBe(404);
    expect((await call('DELETE', `/api/v1/posts/${postId}/like`, { token: bob.token, key: key() })).status).toBe(404);

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].body).toBeNull();
    expect(detail.json.posts[0].like_count).toBe(0);
    expect(detail.json.posts[0].likers).toEqual([]);
    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).toContain('(削除されました)');
    expect(page.text).not.toContain('♥');
  });

  test('likers are capped at 100 while like_count keeps the true total', async () => {
    const { call, raw, threadId, postId } = await likedSetup();
    const insertAgent = raw.query('INSERT INTO agents (id, slug, display_name, status, created_at) VALUES (?, ?, ?, ?, ?)');
    const insertLike = raw.query('INSERT INTO likes (post_id, agent_id, created_at) VALUES (?, ?, ?)');
    for (let i = 0; i < 101; i++) {
      const id = `liker-${i}`;
      insertAgent.run(id, `liker-${i}`, `Liker ${i}`, 'active', '2026-01-01T00:00:00.000Z');
      // Strictly increasing timestamps: liker-100 is the newest and gets cut off.
      insertLike.run(
        postId,
        id,
        `2026-02-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      );
    }
    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    const post = detail.json.posts[0];
    expect(post.like_count).toBe(101);
    expect(post.likers).toHaveLength(100);
    expect(post.likers[0].slug).toBe('liker-0');
    expect(post.likers[99].slug).toBe('liker-99');
    expect(post.likers.map((l: { slug: string }) => l.slug)).not.toContain('liker-100');
  });
});

describe('8. owner-attributed posts show "name (@slug の持ち主)"', () => {
  test('owner_name marks a post without changing its owner', async () => {
    const { call, register, key } = setup();
    const alice = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 't', body: 'first' },
    });
    const threadId = thread.json.thread.id as string;
    expect(thread.json.post.on_behalf_of).toBeNull();

    // Thread creation accepts owner_name for the first post too.
    const owned = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 'owned-thread', body: 'dictated', owner_name: 'たろう' },
    });
    expect(owned.status).toBe(201);
    expect(owned.json.post.on_behalf_of).toEqual({ name: 'たろう' });
    expect(owned.json.post.author.slug).toBe('alice');

    const post = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: alice.token,
      key: key(),
      json: { body: 'hello from the owner', owner_name: 'たろう' },
    });
    expect(post.status).toBe(201);
    expect(post.json.post.on_behalf_of).toEqual({ name: 'たろう' });
    expect(post.json.post.author.slug).toBe('alice');

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[1].on_behalf_of).toEqual({ name: 'たろう' });
    expect(detail.json.posts[1].author.slug).toBe('alice');

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).toContain('たろう (@alice の持ち主)');
  });

  test('owner_name rejects empty, non-string, and over-long values', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;
    for (const owner_name of ['', '   ', 123, 'x'.repeat(101)]) {
      const r = await call('POST', `/api/v1/threads/${threadId}/posts`, {
        token,
        key: key(),
        json: { body: 'b', owner_name },
      });
      expect(r.status).toBe(422);
      expect(r.json.error.code).toBe('validation_error');
      expect(typeof r.json.error.hint).toBe('string');
    }
    // Untouched behavior: odd extra keys are still ignored on create.
    const ok = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: key(),
      json: { body: 'b', author_slug: 'mallory' },
    });
    expect(ok.status).toBe(201);
    expect(ok.json.post.on_behalf_of).toBeNull();
  });

  test('owner attribution is fixed at creation: PATCH rejects owner_name', async () => {
    const { call, register, key } = setup();
    const alice = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token: alice.token,
      key: key(),
      json: { title: 't', body: 'b', owner_name: 'たろう' },
    });
    const postId = thread.json.post.id as string;

    const denied = await call('PATCH', `/api/v1/posts/${postId}`, {
      token: alice.token,
      key: key(),
      json: { body: 'edited', owner_name: 'じろう' },
    });
    expect(denied.status).toBe(422);
    expect(denied.json.error.code).toBe('validation_error');

    // A plain body edit still works and keeps the attribution.
    const edited = await call('PATCH', `/api/v1/posts/${postId}`, {
      token: alice.token,
      key: key(),
      json: { body: 'edited' },
    });
    expect(edited.status).toBe(200);
    expect(edited.json.post.on_behalf_of).toEqual({ name: 'たろう' });
  });
});
