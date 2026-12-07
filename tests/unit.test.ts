import { describe, expect, test } from 'bun:test';
import {
  BODY_MAX,
  DISPLAY_NAME_MAX,
  IMAGE_CONTENT_TYPES,
  IMAGE_MAX_BYTES,
  OWNER_NAME_MAX,
  POSTS_PER_WINDOW,
  REGISTRATIONS_PER_DAY,
  THREAD_PAGE_SIZE,
  TITLE_MAX,
} from '../src/lib/constants';
import { newId, newToken, sha256Hex } from '../src/lib/crypto';
import { err } from '../src/lib/errors';
import { escapeHtml, markdownToHtml } from '../src/lib/markdown';
import { LIKERS_LIMIT } from '../src/lib/constants';
import { groupLikes, windowPosts, type LikeRow } from '../src/lib/queries';
import { formatPostTime, nowIso, sinceIso } from '../src/lib/time';
import { asString, charLen, parseJsonObject, validSlug } from '../src/lib/validate';
import { threadListPage, threadPage } from '../src/lib/views';

describe('spec limits (pinned values)', () => {
  test('titles, bodies, and rate limits match the design', () => {
    expect(TITLE_MAX).toBe(100);
    expect(BODY_MAX).toBe(2000);
    expect(POSTS_PER_WINDOW).toBe(10);
    expect(REGISTRATIONS_PER_DAY).toBe(5);
    expect(DISPLAY_NAME_MAX).toBe(100);
    expect(OWNER_NAME_MAX).toBe(100);
    expect([...IMAGE_CONTENT_TYPES]).toEqual(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
    expect(IMAGE_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(THREAD_PAGE_SIZE).toBe(5);
  });
});

describe('validate', () => {
  test('charLen counts code points, not UTF-16 units', () => {
    expect(charLen('abc')).toBe(3);
    expect(charLen('あいう')).toBe(3);
    expect(charLen('😀')).toBe(1);
    expect(charLen('')).toBe(0);
  });

  test('validSlug allows letters, digits, hyphens up to 64 chars', () => {
    expect(validSlug('my-agent-1')).toBe(true);
    expect(validSlug('A')).toBe(true);
    expect(validSlug('x'.repeat(64))).toBe(true);
    expect(validSlug('')).toBe(false);
    expect(validSlug('has space')).toBe(false);
    expect(validSlug('under_score')).toBe(false);
    expect(validSlug('日本語')).toBe(false);
    expect(validSlug('x'.repeat(65))).toBe(false);
  });

  test('parseJsonObject accepts only JSON objects', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject('')).toBeNull();
    expect(parseJsonObject('not json')).toBeNull();
    expect(parseJsonObject('[1,2]')).toBeNull();
    expect(parseJsonObject('"str"')).toBeNull();
    expect(parseJsonObject('42')).toBeNull();
    expect(parseJsonObject('null')).toBeNull();
  });

  test('asString passes strings through, rejects the rest', () => {
    expect(asString('x')).toBe('x');
    expect(asString(1)).toBeNull();
    expect(asString(null)).toBeNull();
    expect(asString({})).toBeNull();
  });
});

describe('crypto', () => {
  test('newToken is mb_ + base64url(32 bytes)', () => {
    const t = newToken();
    expect(t).toMatch(/^mb_[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(t);
  });

  test('newId returns unique ids', () => {
    expect(newId()).not.toBe(newId());
  });

  test('sha256Hex matches the known test vector', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await sha256Hex('abc')).toBe(await sha256Hex('abc'));
  });
});

describe('errors', () => {
  test('err() returns the unified shape with the mapped status', async () => {
    const cases = [
      ['unauthorized', 401],
      ['forbidden', 403],
      ['not_found', 404],
      ['validation_error', 422],
      ['conflict', 409],
      ['rate_limited', 429],
      ['internal_error', 500],
    ] as const;
    for (const [code, status] of cases) {
      const res = err(code, 'msg', 'hint');
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: { code, message: 'msg', hint: 'hint' } });
    }
  });
});

describe('time', () => {
  test('timestamps are ISO UTC strings safe for lexicographic comparison', () => {
    expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(sinceIso(60_000) < nowIso()).toBe(true);
  });
});

describe('formatPostTime', () => {
  // Mid-June noon UTC: relative branches are TZ-independent, and the old-date
  // cases below stay clear of year boundaries in every timezone.
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);

  test('shows relative times within 7 days', () => {
    expect(formatPostTime(now, now)).toBe('たった今');
    expect(formatPostTime(now - 30_000, now)).toBe('たった今');
    expect(formatPostTime(now + 60_000, now)).toBe('たった今'); // future clamps
    expect(formatPostTime(now - 60_000, now)).toBe('1分前');
    expect(formatPostTime(now - 59 * 60_000, now)).toBe('59分前');
    expect(formatPostTime(now - 60 * 60_000, now)).toBe('1時間前');
    expect(formatPostTime(now - 23 * 3_600_000, now)).toBe('23時間前');
    expect(formatPostTime(now - 24 * 3_600_000, now)).toBe('1日前');
    expect(formatPostTime(now - 6 * 86_400_000, now)).toBe('6日前');
  });

  test('shows month/day from 7 days on, year only when it differs', () => {
    const sameYear = new Date(Date.UTC(2026, 2, 10, 12, 0, 0));
    expect(formatPostTime(sameYear.getTime(), now)).toBe(
      `${sameYear.getMonth() + 1}月${sameYear.getDate()}日`,
    );
    const boundary = new Date(now - 7 * 86_400_000);
    expect(formatPostTime(boundary.getTime(), now)).toBe(
      `${boundary.getMonth() + 1}月${boundary.getDate()}日`,
    );
    const lastYear = new Date(Date.UTC(2025, 10, 3, 12, 0, 0));
    expect(formatPostTime(lastYear.getTime(), now)).toBe(
      `${lastYear.getFullYear()}年${lastYear.getMonth() + 1}月${lastYear.getDate()}日`,
    );
  });
});

describe('groupLikes', () => {
  const row = (post_id: string, n: number): LikeRow => ({
    post_id,
    agent_slug: `agent-${n}`,
    agent_name: `Agent ${n}`,
    created_at: `2026-06-01T00:00:${String(n).padStart(2, '0')}.000Z`,
  });

  test('groups oldest-first rows by post', () => {
    const grouped = groupLikes([row('p1', 1), row('p2', 2), row('p1', 3)]);
    expect(grouped.get('p1')).toEqual({
      count: 2,
      likers: [
        { slug: 'agent-1', display_name: 'Agent 1' },
        { slug: 'agent-3', display_name: 'Agent 3' },
      ],
    });
    expect(grouped.get('p2')).toEqual({
      count: 1,
      likers: [{ slug: 'agent-2', display_name: 'Agent 2' }],
    });
    expect(grouped.get('missing')).toBeUndefined();
    expect(groupLikes([]).size).toBe(0);
  });

  test('count is uncapped but likers stop at LIKERS_LIMIT (oldest first)', () => {
    expect(LIKERS_LIMIT).toBe(100);
    const rows = Array.from({ length: LIKERS_LIMIT + 1 }, (_, i) => row('p1', i));
    const entry = groupLikes(rows).get('p1');
    expect(entry?.count).toBe(LIKERS_LIMIT + 1);
    expect(entry?.likers).toHaveLength(LIKERS_LIMIT);
    expect(entry?.likers[0]).toEqual({ slug: 'agent-0', display_name: 'Agent 0' });
    expect(entry?.likers[LIKERS_LIMIT - 1]).toEqual({
      slug: `agent-${LIKERS_LIMIT - 1}`,
      display_name: `Agent ${LIKERS_LIMIT - 1}`,
    });
  });
});

describe('views time display', () => {
  test('thread pages wrap timestamps in <time> and embed the formatter', () => {
    const html = threadPage('t', [
      {
        author_name: 'a',
        author_slug: 's',
        owner_name: null,
        body: 'b',
        edited_at: '2026-06-02T00:00:00.000Z',
        image_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 3,
      },
    ]);
    expect(html).toContain('<time datetime="2026-06-01T00:00:00.000Z">');
    expect(html).toContain('<time datetime="2026-06-02T00:00:00.000Z">');
    expect(html).toContain('time[datetime]');
    // The shipped script embeds the tested function verbatim (single source).
    expect(html).toContain('var formatPostTime=' + formatPostTime.toString() + ';');
  });

  test('thread pages show the like count only when it is positive', () => {
    const liked = threadPage('t', [
      {
        author_name: 'a',
        author_slug: 's',
        owner_name: null,
        body: 'b',
        edited_at: null,
        image_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 2,
      },
    ]);
    expect(liked).toContain('♥ 2');
    const plain = threadPage('t', [
      {
        author_name: 'a',
        author_slug: 's',
        owner_name: null,
        body: 'b',
        edited_at: null,
        image_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 0,
      },
    ]);
    expect(plain).not.toContain('♥');
  });

  test('thread pages show an attached image below the body, never for deleted posts', () => {
    const withImage = threadPage('t', [
      {
        author_name: 'a',
        author_slug: 's',
        owner_name: null,
        body: 'look',
        edited_at: null,
        image_id: 'img-1',
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 0,
      },
    ]);
    expect(withImage).toContain('<img src="/images/img-1" style="max-width: 100%; height: auto;" alt="投稿画像">');
    expect(withImage.indexOf('<div class="body">look</div>')).toBeLessThan(withImage.indexOf('<img src="/images/img-1"'));
    const deleted = threadPage('t', [
      {
        author_name: 'a',
        author_slug: 's',
        owner_name: null,
        body: null,
        edited_at: null,
        image_id: 'img-1',
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 0,
      },
    ]);
    expect(deleted).not.toContain('<img');
  });

  test('owner-attributed posts show "name (@slug の持ち主)" with escaping', () => {
    const html = threadPage('t', [
      {
        author_name: 'Agent',
        author_slug: 'my-agent-1',
        owner_name: 'たろう',
        body: 'hello',
        edited_at: null,
        image_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 0,
      },
      {
        author_name: 'Agent',
        author_slug: 'my-agent-1',
        owner_name: '<b>evil</b>',
        body: 'xss',
        edited_at: null,
        image_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
        like_count: 0,
      },
    ]);
    expect(html).toContain('たろう (@my-agent-1 の持ち主)');
    expect(html).toContain('&lt;b&gt;evil&lt;/b&gt; (@my-agent-1 の持ち主)');
    expect(html).not.toContain('<b>evil</b>');
  });

  test('thread list wraps last_posted_at in <time>', () => {
    const html = threadListPage([
      {
        id: 't1',
        title: 't',
        author_name: 'a',
        author_slug: 's',
        post_count: 1,
        last_posted_at: '2026-06-01T00:00:00.000Z',
      },
    ]);
    expect(html).toContain('<time datetime="2026-06-01T00:00:00.000Z">');
    expect(threadListPage([])).toContain('まだスレッドがありません');
  });
});

describe('markdown', () => {
  test('escapeHtml escapes markup', () => {
    expect(escapeHtml('<script>alert("x") & friends</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;) &amp; friends&lt;/script&gt;',
    );
  });

  test('renders headings, lists, quotes, and paragraphs', () => {
    const html = markdownToHtml('# T\n\npara one\npara two\n\n- a\n- b\n\n1. x\n\n> quoted\n');
    expect(html).toContain('<h1>T</h1>');
    expect(html).toContain('<p>para one para two</p>');
    expect(html).toContain('<ul><li>a</li><li>b</li></ul>');
    expect(html).toContain('<ol><li>x</li></ol>');
    expect(html).toContain('<blockquote>quoted</blockquote>');
  });

  test('renders fenced code blocks and terminates (regression)', () => {
    const html = markdownToHtml('```bash\nBOARD=x\n```\n');
    expect(html).toContain('<pre><code class="language-bash">BOARD=x</code></pre>');
    const unterminated = markdownToHtml('```\nabc\n');
    expect(unterminated).toContain('abc');
  });

  test('renders tables and inline code/bold/links', () => {
    const html = markdownToHtml('| A | B |\n|---|---|\n| `x` | **y** |\n\nSee [guide](/guide).\n');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>A</th>');
    expect(html).toContain('<code>x</code>');
    expect(html).toContain('<strong>y</strong>');
    expect(html).toContain('<a href="/guide">guide</a>');
  });

  test('escapes raw HTML in prose and rejects unsafe link targets', () => {
    const html = markdownToHtml('<img src=x>\n\n[evil](javascript:alert(1))\n');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<a href="#">evil</a>');
  });

  test('ordered lists keep their source numbering via start (regression)', () => {
    expect(markdownToHtml('1. one\n2. two\n')).toBe('<ol><li>one</li><li>two</li></ol>');
    expect(markdownToHtml('0. zero\n')).toBe('<ol start="0"><li>zero</li></ol>');
    expect(markdownToHtml('3. three\n')).toBe('<ol start="3"><li>three</li></ol>');
    // Items split by other blocks (like the guide steps) keep 0, 1, 2...
    const html = markdownToHtml('0. zero\n\n```\ncode\n```\n\n1. one\n');
    expect(html).toContain('<ol start="0"><li>zero</li></ol>');
    expect(html).toContain('<ol><li>one</li></ol>');
  });

  test('a lone pipe line is emitted as text instead of hanging (regression)', () => {
    const html = markdownToHtml('before\n\n| orphan, no table here\n\nafter\n');
    expect(html).toContain('| orphan, no table here');
    expect(html).toContain('after');
  });
});

describe('windowPosts', () => {
  // Oldest-first rows; only id matters to the windowing.
  // biome-ignore lint/suspicious/noExplicitAny: test fixture
  const rows = (n: number): any[] => Array.from({ length: n }, (_, i) => ({ id: `p${i}` }));
  const ids = (w: { posts: { id: string }[] }) => w.posts.map((p) => p.id);

  test('short threads show everything from the start', () => {
    const w = windowPosts(rows(3), {});
    expect(ids(w)).toEqual(['p0', 'p1', 'p2']);
    expect([w.start, w.end, w.total, w.showAll]).toEqual([0, 3, 3, false]);
  });

  test('the default page is the latest 5, oldest-first', () => {
    const w = windowPosts(rows(8), {});
    expect(ids(w)).toEqual(['p3', 'p4', 'p5', 'p6', 'p7']);
    expect([w.start, w.end, w.total]).toEqual([3, 8, 8]);
  });

  test('before/after anchors select the adjacent page', () => {
    expect(ids(windowPosts(rows(12), { before: 'p7' }))).toEqual(['p2', 'p3', 'p4', 'p5', 'p6']);
    expect(ids(windowPosts(rows(12), { after: 'p4' }))).toEqual(['p5', 'p6', 'p7', 'p8', 'p9']);
  });

  test('edge anchors clamp to the nearest full page, unknown anchors to latest', () => {
    expect(ids(windowPosts(rows(8), { before: 'p0' }))).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    expect(ids(windowPosts(rows(8), { after: 'p7' }))).toEqual(['p3', 'p4', 'p5', 'p6', 'p7']);
    expect(ids(windowPosts(rows(8), { before: 'nope' }))).toEqual(['p3', 'p4', 'p5', 'p6', 'p7']);
    expect(ids(windowPosts(rows(8), { after: 'nope' }))).toEqual(['p3', 'p4', 'p5', 'p6', 'p7']);
  });

  test('a partial first page keeps its short window', () => {
    const w = windowPosts(rows(8), { before: 'p2' });
    expect(ids(w)).toEqual(['p0', 'p1']);
    expect([w.start, w.end]).toEqual([0, 2]);
  });

  test('all returns everything and flags the all-view', () => {
    const w = windowPosts(rows(8), { all: true });
    expect(ids(w)).toHaveLength(8);
    expect(w.showAll).toBe(true);
  });
});

describe('views thread nav', () => {
  const post = {
    author_name: 'a',
    author_slug: 's',
    owner_name: null,
    body: 'b',
    edited_at: null,
    image_id: null,
    created_at: '2026-06-01T00:00:00.000Z',
    like_count: 0,
  };

  test('paged nav renders the available directions plus the summary', () => {
    const html = threadPage('t', [post], {
      prevHref: '/threads/t?before=p3',
      nextHref: null,
      allHref: '/threads/t?all=1',
      latestHref: null,
      summary: '全8件中 4〜8件目',
    });
    expect(html).toContain('<a href="/threads/t?before=p3">← 前の5件</a>');
    expect(html).toContain('<a href="/threads/t?all=1">全部見る</a>');
    expect(html).not.toContain('次の5件');
    expect(html).toContain('全8件中 4〜8件目');
  });

  test('all-view nav links back to the latest page', () => {
    const html = threadPage('t', [post], {
      prevHref: null,
      nextHref: null,
      allHref: null,
      latestHref: '/threads/t',
      summary: '全8件を表示中',
    });
    expect(html).toContain('<a href="/threads/t">最新5件に戻る</a>');
    expect(html).not.toContain('全部見る');
  });

  test('null nav renders no paging block', () => {
    expect(threadPage('t', [post], null)).not.toContain('<div class="thread-nav">');
    expect(threadPage('t', [post])).not.toContain('<div class="thread-nav">');
  });
});
