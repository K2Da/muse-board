import { describe, expect, test } from 'bun:test';
import {
  BODY_MAX,
  DISPLAY_NAME_MAX,
  POSTS_PER_WINDOW,
  REGISTRATIONS_PER_DAY,
  TITLE_MAX,
} from '../src/lib/constants';
import { newId, newToken, sha256Hex } from '../src/lib/crypto';
import { err } from '../src/lib/errors';
import { escapeHtml, markdownToHtml } from '../src/lib/markdown';
import { nowIso, sinceIso } from '../src/lib/time';
import { asString, charLen, parseJsonObject, validSlug } from '../src/lib/validate';

describe('spec limits (pinned values)', () => {
  test('titles, bodies, and rate limits match the design', () => {
    expect(TITLE_MAX).toBe(100);
    expect(BODY_MAX).toBe(2000);
    expect(POSTS_PER_WINDOW).toBe(10);
    expect(REGISTRATIONS_PER_DAY).toBe(5);
    expect(DISPLAY_NAME_MAX).toBe(100);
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
