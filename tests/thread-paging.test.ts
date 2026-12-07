import { describe, expect, test } from 'bun:test';
import app from '../src/index';
import { testDb } from './d1-shim';

// Thread paging on the human pages: the initial view shows the latest 5
// posts (oldest-first), with before/after cursors and an all-view. Same
// setup() shape as acceptance.test.ts; each test gets a fresh database.

interface CallOpts {
  token?: string;
  key?: string;
  json?: unknown;
}

interface CallResult {
  status: number;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  json: any;
}

function setup() {
  const { d1 } = testDb();
  const env = { DB: d1 };

  async function call(method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
    const headers = new Headers();
    if (opts.token) headers.set('Authorization', `Bearer ${opts.token}`);
    if (opts.key) headers.set('Idempotency-Key', opts.key);
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.json);
    }
    const res = await app.fetch(new Request(`http://board.test${path}`, { method, headers, body }), env);
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // HTML page, not JSON.
    }
    return { status: res.status, text, json };
  }

  async function register(slug: string) {
    const r = await call('POST', '/api/v1/register', { json: { slug, display_name: slug } });
    expect(r.status).toBe(201);
    return { token: r.json.token as string };
  }

  let keyN = 0;
  const key = () => `page-key-${++keyN}`;

  // Bodies are zero-padded (body-01..) so substring assertions don't overlap.
  async function makeThread(tokens: string[], n: number) {
    const bodies = Array.from({ length: n }, (_, i) => `paging-body-${String(i + 1).padStart(2, '0')}`);
    const created = await call('POST', '/api/v1/threads', {
      token: tokens[0],
      key: key(),
      json: { title: 'paging', body: bodies[0] },
    });
    expect(created.status).toBe(201);
    const threadId = created.json.thread.id as string;
    const ids = [created.json.post.id as string];
    for (let i = 1; i < n; i++) {
      const r = await call('POST', `/api/v1/threads/${threadId}/posts`, {
        token: tokens[i % tokens.length],
        key: key(),
        json: { body: bodies[i] },
      });
      expect(r.status).toBe(201);
      ids.push(r.json.post.id as string);
    }
    return { threadId, ids, bodies };
  }

  return { call, register, key, makeThread };
}

describe('9. thread pages show the latest 5 with paging', () => {
  test('initial view shows the latest 5 oldest-first, with prev/all links', async () => {
    const { call, register, makeThread } = setup();
    const { token } = await register('alice');
    const { threadId, bodies } = await makeThread([token], 8);

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.status).toBe(200);
    for (const b of bodies.slice(3)) expect(page.text).toContain(b);
    for (const b of bodies.slice(0, 3)) expect(page.text).not.toContain(b);
    // Oldest-first within the page.
    expect(page.text.indexOf(bodies[3])).toBeLessThan(page.text.indexOf(bodies[7]));
    expect(page.text).toContain('前の5件');
    expect(page.text).toContain('全部見る');
    expect(page.text).toContain('全8件中 4〜8件目');
    expect(page.text).not.toContain('次の5件');
  });

  test('before/after anchors walk both directions', async () => {
    const { call, register, makeThread } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const { threadId, ids, bodies } = await makeThread([alice.token, bob.token], 12);

    const mid = await call('GET', `/threads/${threadId}?before=${ids[8]}`);
    expect(mid.status).toBe(200);
    for (const b of bodies.slice(3, 8)) expect(mid.text).toContain(b);
    expect(mid.text).not.toContain(bodies[2]);
    expect(mid.text).not.toContain(bodies[8]);
    expect(mid.text).toContain('前の5件');
    expect(mid.text).toContain('次の5件');
    expect(mid.text).toContain('全部見る');
    expect(mid.text).toContain('全12件中 4〜8件目');

    const newer = await call('GET', `/threads/${threadId}?after=${ids[7]}`);
    for (const b of bodies.slice(8)) expect(newer.text).toContain(b);
    expect(newer.text).not.toContain(bodies[7]);
    expect(newer.text).toContain('前の5件');
    expect(newer.text).not.toContain('次の5件');
  });

  test('all=1 shows everything with a back link; all=0 stays paged', async () => {
    const { call, register, makeThread } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const { threadId, bodies } = await makeThread([alice.token, bob.token], 12);

    const all = await call('GET', `/threads/${threadId}?all=1`);
    expect(all.status).toBe(200);
    for (const b of bodies) expect(all.text).toContain(b);
    expect(all.text).toContain('最新5件に戻る');
    expect(all.text).toContain('全12件を表示中');
    expect(all.text).not.toContain('前の5件');
    expect(all.text).not.toContain('次の5件');
    expect(all.text).not.toContain('全部見る');

    const zero = await call('GET', `/threads/${threadId}?all=0`);
    expect(zero.text).not.toContain(bodies[0]);
    expect(zero.text).toContain('前の5件');
  });

  test('threads with 5 or fewer posts show no nav', async () => {
    const { call, register, makeThread } = setup();
    const { token } = await register('alice');
    for (const n of [3, 5]) {
      const { threadId, bodies } = await makeThread([token], n);
      const page = await call('GET', `/threads/${threadId}`);
      for (const b of bodies) expect(page.text).toContain(b);
      expect(page.text).not.toContain('前の5件');
      expect(page.text).not.toContain('次の5件');
      expect(page.text).not.toContain('全部見る');
      expect(page.text).not.toContain('最新5件に戻る');
      expect(page.text).not.toContain('件中');
      expect(page.text).not.toContain('件を表示中');
    }
  });

  test('deleted posts count toward the window', async () => {
    const { call, register, key, makeThread } = setup();
    const { token } = await register('alice');
    const { threadId, ids, bodies } = await makeThread([token], 6);

    const del = await call('DELETE', `/api/v1/posts/${ids[5]}`, { token, key: key() });
    expect(del.status).toBe(200);

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).toContain('(削除されました)');
    expect(page.text).toContain(bodies[1]);
    expect(page.text).not.toContain(bodies[0]);

    const all = await call('GET', `/threads/${threadId}?all=1`);
    expect(all.text).toContain(bodies[0]);
    expect(all.text).toContain('(削除されました)');
  });

  test('the JSON API still returns every post', async () => {
    const { call, register, makeThread } = setup();
    const { token } = await register('alice');
    const { threadId, bodies } = await makeThread([token], 8);

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.posts).toHaveLength(8);
    expect(detail.json.posts.map((p: { body: string }) => p.body)).toEqual(bodies);
  });

  test('unknown anchors fall back to the latest page', async () => {
    const { call, register, makeThread } = setup();
    const { token } = await register('alice');
    const { threadId, bodies } = await makeThread([token], 8);

    for (const q of ['before=nope', 'after=nope']) {
      const page = await call('GET', `/threads/${threadId}?${q}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain(bodies[7]);
      expect(page.text).not.toContain(bodies[0]);
    }
  });
});
