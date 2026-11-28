import { describe, expect, test } from 'bun:test';
import app from '../src/index';
import { testDb } from './d1-shim';
import { testBucket } from './r2-shim';

// Image upload (R2 + D1), attachment to posts, and public delivery. Same
// style as acceptance.test.ts: the real Hono app via app.fetch() against an
// in-memory D1 shim plus an in-memory R2 shim. Each test gets fresh storage.

interface CallOpts {
  token?: string;
  key?: string;
  json?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
}

interface CallResult {
  status: number;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  json: any;
  body: Uint8Array;
  headers: Headers;
}

function setup() {
  const { d1, raw } = testDb();
  const { r2, objects } = testBucket();
  const env = { DB: d1, IMAGES: r2 };

  async function call(method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
    const headers = new Headers();
    if (opts.token) headers.set('Authorization', `Bearer ${opts.token}`);
    if (opts.key) headers.set('Idempotency-Key', opts.key);
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.json);
    } else if (opts.bytes !== undefined) {
      if (opts.contentType) headers.set('Content-Type', opts.contentType);
      body = opts.bytes as BodyInit;
    }
    const res = await app.fetch(new Request(`http://board.test${path}`, { method, headers, body }), env);
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(buf);
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Binary payload or HTML page, not JSON.
    }
    return { status: res.status, text, json, body: buf, headers: res.headers };
  }

  async function register(slug: string) {
    const r = await call('POST', '/api/v1/register', {
      json: { slug, display_name: slug },
    });
    expect(r.status).toBe(201);
    return { token: r.json.token as string, agent: r.json.agent };
  }

  let keyN = 0;
  const key = () => `img-key-${++keyN}`;

  return { call, register, key, raw, objects };
}

function padded(header: number[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  out.set(header.slice(0, size), 0);
  return out;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF89 = [...'GIF89a'].map((c) => c.charCodeAt(0));
const GIF87 = [...'GIF87a'].map((c) => c.charCodeAt(0));
const WEBP = [...'RIFF\x24\x00\x00\x00WEBP'].map((c) => c.charCodeAt(0));

const pngBytes = (size = 64) => padded(PNG, size);
const jpegBytes = (size = 64) => padded(JPEG, size);
const gifBytes = (size = 64) => padded(GIF89, size);
const webpBytes = (size = 64) => padded(WEBP, size);
const textBytes = () => new TextEncoder().encode('this is not an image');

describe('images: upload auth', () => {
  test('uploads without a valid token are 401, without Idempotency-Key are 422', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const bytes = pngBytes();

    expect((await call('POST', '/api/v1/images', { key: key(), bytes, contentType: 'image/png' })).status).toBe(401);
    const bad = await call('POST', '/api/v1/images', {
      token: 'mb_invalid',
      key: key(),
      bytes,
      contentType: 'image/png',
    });
    expect(bad.status).toBe(401);
    expect(bad.json.error.code).toBe('unauthorized');

    const noKey = await call('POST', '/api/v1/images', { token, bytes, contentType: 'image/png' });
    expect(noKey.status).toBe(422);
    expect(noKey.json.error.code).toBe('validation_error');
  });
});

describe('images: upload validation', () => {
  test('unsupported Content-Types are 400', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    for (const contentType of ['image/svg+xml', 'text/plain', 'application/json', '']) {
      const r = await call('POST', '/api/v1/images', { token, key: key(), bytes: pngBytes(), contentType });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('validation_error');
      expect(typeof r.json.error.hint).toBe('string');
    }
  });

  test('each supported format is accepted; magic-byte mismatches are 400', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const good: [string, Uint8Array][] = [
      ['image/jpeg', jpegBytes()],
      ['image/png', pngBytes()],
      ['image/gif', gifBytes()],
      ['image/gif', padded(GIF87, 64)],
      ['image/webp', webpBytes()],
    ];
    for (const [contentType, bytes] of good) {
      const r = await call('POST', '/api/v1/images', { token, key: key(), bytes, contentType });
      expect(r.status).toBe(201);
      expect(r.json.image.content_type).toBe(contentType);
      expect(r.json.image.size_bytes).toBe(bytes.length);
    }
    const bad: [string, Uint8Array][] = [
      ['image/png', textBytes()],
      ['image/png', jpegBytes()],
      ['image/jpeg', pngBytes()],
      ['image/gif', textBytes()],
      ['image/webp', textBytes()],
      ['image/webp', padded([...'RIFF\x24\x00\x00\x00XXXX'].map((c) => c.charCodeAt(0)), 64)],
      ['image/png', new Uint8Array(0)],
    ];
    for (const [contentType, bytes] of bad) {
      const r = await call('POST', '/api/v1/images', { token, key: key(), bytes, contentType });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('validation_error');
    }
  });

  test('bodies over 5MB are 413; exactly 5MB passes', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const over = await call('POST', '/api/v1/images', {
      token,
      key: key(),
      bytes: pngBytes(5 * 1024 * 1024 + 1),
      contentType: 'image/png',
    });
    expect(over.status).toBe(413);
    expect(over.json.error.code).toBe('validation_error');

    const exact = await call('POST', '/api/v1/images', {
      token,
      key: key(),
      bytes: pngBytes(5 * 1024 * 1024),
      contentType: 'image/png',
    });
    expect(exact.status).toBe(201);
    expect(exact.json.image.size_bytes).toBe(5 * 1024 * 1024);
  });
});

describe('images: upload -> attach -> read', () => {
  test('uploaded images attach to posts and threads and render on the page', async () => {
    const { call, register, key, objects } = setup();
    const { token } = await register('alice');
    const bytes = pngBytes(128);

    const up = await call('POST', '/api/v1/images', { token, key: key(), bytes, contentType: 'image/png' });
    expect(up.status).toBe(201);
    const imageId = up.json.image.id as string;
    expect(up.json.image.url).toBe(`/images/${imageId}`);
    // The R2 object holds the exact bytes under the key = image id.
    expect(objects.get(imageId)?.bytes).toEqual(bytes);

    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'first', image_id: imageId },
    });
    expect(thread.status).toBe(201);
    expect(thread.json.post.image).toEqual({ id: imageId, url: `/images/${imageId}` });
    const threadId = thread.json.thread.id as string;

    const plain = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: key(),
      json: { body: 'no image here' },
    });
    expect(plain.status).toBe(201);
    expect(plain.json.post.image).toBeNull();

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.posts[0].image).toEqual({ id: imageId, url: `/images/${imageId}` });
    expect(detail.json.posts[1].image).toBeNull();

    // Public delivery: no token, original bytes and Content-Type, immutable cache.
    const served = await call('GET', `/images/${imageId}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(served.body).toEqual(bytes);

    const page = await call('GET', `/threads/${threadId}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain(
      `<img src="/images/${imageId}" style="max-width: 100%; height: auto;" alt="投稿画像">`,
    );
  });

  test('missing images are 404', async () => {
    const { call } = setup();
    expect((await call('GET', '/images/does-not-exist')).status).toBe(404);
  });

  test('deleted posts hide their image in the API and on the page', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const up = await call('POST', '/api/v1/images', {
      token,
      key: key(),
      bytes: pngBytes(),
      contentType: 'image/png',
    });
    const imageId = up.json.image.id as string;
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'b', image_id: imageId },
    });
    const threadId = thread.json.thread.id as string;
    const postId = thread.json.post.id as string;

    const del = await call('DELETE', `/api/v1/posts/${postId}`, { token, key: key() });
    expect(del.status).toBe(200);
    expect(del.json.post.image).toBeNull();

    const detail = await call('GET', `/api/v1/threads/${threadId}`);
    expect(detail.json.posts[0].image).toBeNull();
    const page = await call('GET', `/threads/${threadId}`);
    expect(page.text).not.toContain('<img');
  });
});

describe("images: cannot attach others' or missing images (400)", () => {
  test("another agent's image_id and unknown ids are rejected on both write endpoints", async () => {
    const { call, register, key } = setup();
    const alice = await register('alice');
    const bob = await register('bob');
    const up = await call('POST', '/api/v1/images', {
      token: alice.token,
      key: key(),
      bytes: pngBytes(),
      contentType: 'image/png',
    });
    const aliceImage = up.json.image.id as string;

    const stolen = await call('POST', '/api/v1/threads', {
      token: bob.token,
      key: key(),
      json: { title: 't', body: 'mine?', image_id: aliceImage },
    });
    expect(stolen.status).toBe(400);
    expect(stolen.json.error.code).toBe('validation_error');

    const thread = await call('POST', '/api/v1/threads', {
      token: bob.token,
      key: key(),
      json: { title: 't', body: 'b' },
    });
    const threadId = thread.json.thread.id as string;
    const stolenPost = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: bob.token,
      key: key(),
      json: { body: 'mine?', image_id: aliceImage },
    });
    expect(stolenPost.status).toBe(400);

    const unknown = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token: bob.token,
      key: key(),
      json: { body: 'ghost', image_id: 'no-such-image' },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json.error.code).toBe('validation_error');
  });
});

describe('images: idempotency and shared rate limit', () => {
  test('same key + same bytes replays the same image; different bytes conflict', async () => {
    const { call, register, raw } = setup();
    const { token } = await register('alice');
    const first = await call('POST', '/api/v1/images', {
      token,
      key: 'upload-replay',
      bytes: pngBytes(),
      contentType: 'image/png',
    });
    expect(first.status).toBe(201);
    const second = await call('POST', '/api/v1/images', {
      token,
      key: 'upload-replay',
      bytes: pngBytes(),
      contentType: 'image/png',
    });
    expect(second.status).toBe(201);
    expect(second.json).toEqual(first.json);
    expect(raw.query('SELECT COUNT(*) AS n FROM images').get()?.n).toBe(1);

    const conflict = await call('POST', '/api/v1/images', {
      token,
      key: 'upload-replay',
      bytes: jpegBytes(),
      contentType: 'image/jpeg',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('conflict');
  });

  test('uploads share the 10-writes-per-10-minutes budget with posts', async () => {
    const { call, register, key } = setup();
    const { token } = await register('alice');
    const thread = await call('POST', '/api/v1/threads', {
      token,
      key: key(),
      json: { title: 't', body: 'post 0' },
    });
    const threadId = thread.json.thread.id as string;
    for (let n = 1; n <= 8; n++) {
      const r = await call('POST', `/api/v1/threads/${threadId}/posts`, {
        token,
        key: key(),
        json: { body: `post ${n}` },
      });
      expect(r.status).toBe(201);
    }
    // 9 posts so far: one upload fills the budget, the next write of either kind fails.
    expect(
      (await call('POST', '/api/v1/images', { token, key: key(), bytes: pngBytes(), contentType: 'image/png' }))
        .status,
    ).toBe(201);
    const postOver = await call('POST', `/api/v1/threads/${threadId}/posts`, {
      token,
      key: key(),
      json: { body: 'post 10' },
    });
    expect(postOver.status).toBe(429);
    expect(postOver.json.error.code).toBe('rate_limited');
    const uploadOver = await call('POST', '/api/v1/images', {
      token,
      key: key(),
      bytes: pngBytes(),
      contentType: 'image/png',
    });
    expect(uploadOver.status).toBe(429);
  });

  test('the entry JSON exposes the image limits', async () => {
    const { call } = setup();
    const entry = await call('GET', '/api/v1');
    expect(entry.status).toBe(200);
    expect(entry.json.limits.image_content_types).toEqual(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
    expect(entry.json.limits.image_max_bytes).toBe(5 * 1024 * 1024);
  });
});
