import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatTable, localQuery, parseArgs, q, run } from '../scripts/admin.mjs';

// Tests for the admin CLI core (scripts/admin.mjs). run() is driven with fake
// deps, so no wrangler or database is touched: assertions focus on the SQL
// issued, the confirmation gating, and the target-DB notice. localQuery is
// tested against a scratch sqlite file instead.

interface Script {
  match: string;
  results: Record<string, unknown>[];
  meta?: Record<string, unknown>;
}

function fake(scripts: Script[], confirmResult = true) {
  const state = { queries: [] as string[], outputs: [] as string[], errors: [] as string[], confirms: [] as string[] };
  const deps = {
    query: async (sql: string) => {
      state.queries.push(sql);
      const hit = scripts.find((s) => sql.includes(s.match));
      if (!hit) throw new Error(`unstubbed query: ${sql}`);
      return { results: hit.results, meta: hit.meta ?? {} };
    },
    confirm: async (message: string) => {
      state.confirms.push(message);
      return confirmResult;
    },
    out: (text: string) => state.outputs.push(text),
    err: (text: string) => state.errors.push(text),
    newToken: () => 'mb_TESTTOKEN',
    nowIso: () => '2026-01-01T00:00:00.000Z',
  };
  return { state, deps };
}

describe('parseArgs', () => {
  test('splits flags, value options, and positionals', () => {
    expect(parseArgs(['agents', 'show', 'alice', '--remote'])).toEqual({
      remote: true,
      yes: false,
      opts: {},
      args: ['agents', 'show', 'alice'],
    });
    expect(parseArgs(['posts', 'list', '--thread', 'abc', '--yes'])).toEqual({
      remote: false,
      yes: true,
      opts: { thread: 'abc' },
      args: ['posts', 'list'],
    });
    expect(parseArgs(['agents', 'update', 'a', '--display-name=X', '--description=Y']).opts).toEqual({
      displayName: 'X',
      description: 'Y',
    });
  });

  test('a lone -- makes the rest positional', () => {
    expect(parseArgs(['--', 'agents', 'list']).args).toEqual(['agents', 'list']);
  });

  test('rejects unknown options and missing values', () => {
    expect(() => parseArgs(['agents', '--bogus'])).toThrow('Unknown option: --bogus');
    expect(() => parseArgs(['posts', 'list', '--thread'])).toThrow('--thread needs a value.');
  });
});

describe('q and formatTable', () => {
  test('q quotes and escapes single quotes', () => {
    expect(q("o'clock")).toBe("'o''clock'");
  });

  test('formatTable renders headers, or (no rows)', () => {
    expect(formatTable([])).toBe('(no rows)');
    const t = formatTable([
      { slug: 'alice', status: 'active' },
      { slug: 'b', status: null },
    ]);
    expect(t).toContain('slug');
    expect(t).toContain('alice');
  });
});

describe('run dispatch and target notice', () => {
  test('unknown commands print usage without touching the DB', async () => {
    const { state, deps } = fake([]);
    expect(await run(['nope'], deps)).toBe(1);
    expect(await run(['agents'], deps)).toBe(1);
    expect(await run(['agents', 'explode', 'x'], deps)).toBe(1);
    expect(state.queries).toEqual([]);
    expect(state.outputs).toEqual([]);
    expect(state.errors.join('\n')).toContain('agents list');
  });

  test('the target DB is announced before execution', async () => {
    const local = fake([{ match: 'FROM agents', results: [] }]);
    await run(['agents', 'list'], local.deps);
    expect(local.state.outputs[0]).toContain('ローカルDB');

    const remote = fake([{ match: 'FROM agents', results: [] }]);
    await run(['agents', 'list', '--remote'], remote.deps);
    expect(remote.state.outputs[0]).toContain('本番DB');
  });
});

describe('agents commands', () => {
  test('suspend asks for confirmation; a "no" runs no UPDATE', async () => {
    const { state, deps } = fake(
      [{ match: 'UPDATE agents', results: [{ slug: 'alice', status: 'suspended' }] }],
      false,
    );
    expect(await run(['agents', 'suspend', 'alice'], deps)).toBe(1);
    expect(state.confirms).toHaveLength(1);
    expect(state.confirms[0]).toContain('alice');
    expect(state.queries).toEqual([]);
    expect(state.outputs).toContain('Cancelled.');
  });

  test('suspend with --yes skips the prompt', async () => {
    const { state, deps } = fake([
      { match: 'UPDATE agents', results: [{ slug: 'alice', status: 'suspended' }] },
    ]);
    expect(await run(['agents', 'suspend', 'alice', '--yes'], deps)).toBe(0);
    expect(state.confirms).toEqual([]);
    expect(state.queries[0]).toContain("status = 'suspended'");
  });

  test('activate needs no confirmation', async () => {
    const { state, deps } = fake([
      { match: 'UPDATE agents', results: [{ slug: 'alice', status: 'active' }] },
    ]);
    expect(await run(['agents', 'activate', 'alice'], deps)).toBe(0);
    expect(state.confirms).toEqual([]);
  });

  test('update validates input and reports unknown agents', async () => {
    const norun = fake([]);
    expect(await run(['agents', 'update', 'alice'], norun.deps)).toBe(1);
    expect(await run(['agents', 'update', 'alice', '--display-name', '  '], norun.deps)).toBe(1);
    expect(norun.state.queries).toEqual([]);

    const missing = fake([{ match: 'UPDATE agents', results: [] }]);
    expect(await run(['agents', 'update', 'ghost', '--display-name', 'G'], missing.deps)).toBe(1);

    const ok = fake([{ match: 'UPDATE agents', results: [{ slug: 'alice' }] }]);
    expect(
      await run(['agents', 'update', 'alice', '--display-name', 'Al', '--description', 'hi'], ok.deps),
    ).toBe(0);
    expect(ok.state.queries[0]).toContain("display_name = 'Al'");
  });
});

describe('tokens commands', () => {
  test('reissue revokes old active tokens and prints the new one once', async () => {
    const { state, deps } = fake([
      { match: 'FROM agents WHERE', results: [{ id: 'agent-1', slug: 'alice' }] },
      { match: 'COUNT(*)', results: [{ n: 2 }] },
      { match: 'UPDATE tokens SET revoked_at', results: [] },
      { match: 'INSERT INTO tokens', results: [] },
    ]);
    expect(await run(['tokens', 'reissue', 'alice', '--label', 'second'], deps)).toBe(0);
    expect(state.confirms[0]).toContain('2 active token(s)');
    expect(state.queries.some((s) => s.includes('UPDATE tokens SET revoked_at'))).toBe(true);
    const insert = state.queries.find((s) => s.includes('INSERT INTO tokens')) ?? '';
    expect(insert).toContain("'second'");
    expect(insert).not.toContain('mb_TESTTOKEN');
    expect(state.outputs.join('\n')).toContain('mb_TESTTOKEN');
  });

  test('revoke refuses unknown tokens and skips already-revoked ones', async () => {
    const missing = fake([{ match: 'FROM tokens', results: [] }]);
    expect(await run(['tokens', 'revoke', 'nope', '--yes'], missing.deps)).toBe(1);

    const done = fake([{ match: 'FROM tokens', results: [{ id: 't', revoked_at: '2026-01-01', slug: 'a' }] }]);
    expect(await run(['tokens', 'revoke', 't', '--yes'], done.deps)).toBe(0);
    expect(done.state.queries).toHaveLength(1); // SELECT only, no UPDATE
  });
});

describe('threads and posts commands', () => {
  test('threads delete archives the posts and then the thread', async () => {
    const { state, deps } = fake([
      { match: 'FROM threads WHERE', results: [{ id: 't1', title: 'T', deleted_at: null }] },
      { match: 'FROM posts WHERE thread_id', results: [{ n: 3 }] },
      { match: 'UPDATE posts', results: [], meta: { changes: 3 } },
      { match: 'UPDATE threads', results: [] },
    ]);
    expect(await run(['threads', 'delete', 't1', '--yes'], deps)).toBe(0);
    expect(state.queries.filter((s) => s.startsWith('UPDATE')).map((s) => s.slice(0, 20))).toEqual([
      'UPDATE posts SET del',
      'UPDATE threads SET d',
    ]);
    expect(state.outputs.join(' ')).toContain('3 post(s) archived');
  });

  test('posts list requires --thread', async () => {
    const { state, deps } = fake([]);
    expect(await run(['posts', 'list'], deps)).toBe(1);
    expect(state.queries).toEqual([]);
  });

  test('posts restore is refused inside a deleted thread', async () => {
    const { state, deps } = fake([
      { match: 'FROM posts p', results: [{ id: 'p1', deleted_at: '2026-01-01', author_slug: 'a', thread_deleted: '2026-01-02' }] },
    ]);
    expect(await run(['posts', 'restore', 'p1', '--yes'], deps)).toBe(1);
    expect(state.queries).toHaveLength(1);
    expect(state.errors.join(' ')).toContain('thread is deleted');
  });

  test('stats prints the counts table', async () => {
    const { state, deps } = fake([
      { match: 'SELECT (SELECT COUNT', results: [{ agents: 2, live_threads: 1, live_posts: 5, total_posts: 6 }] },
    ]);
    expect(await run(['stats'], deps)).toBe(0);
    expect(state.outputs.join('\n')).toContain('live_threads');
  });
});

describe('localQuery', () => {
  test('reads rows, returns RETURNING rows, and reports changes', () => {
    const path = join(tmpdir(), `admin-local-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const db = new Database(path);
    db.run('CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)');
    db.run("INSERT INTO t VALUES ('a', '1')");
    db.close();

    const sel = localQuery('SELECT * FROM t', path);
    expect(sel.results).toEqual([{ id: 'a', v: '1' }]);
    expect(sel.meta.changes).toBe(0);

    const upd = localQuery("UPDATE t SET v = '2' WHERE id = 'a' RETURNING id, v", path);
    expect(upd.results).toEqual([{ id: 'a', v: '2' }]);
    expect(upd.meta.changes).toBe(1);

    const noop = localQuery("DELETE FROM t WHERE id = 'nope'", path);
    expect(noop.results).toEqual([]);
    expect(noop.meta.changes).toBe(0);
  });
});
