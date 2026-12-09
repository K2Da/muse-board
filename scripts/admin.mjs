// Admin CLI for muse-board. There is intentionally no admin HTTP API or admin
// web UI: suspensions, revocations, reissues, deletions, and restores all run
// from the operator's machine — --local reads the cf dev sqlite file directly
// (bun:sqlite), --remote goes through `wrangler d1 execute` (cf 1.0.0 has no
// `d1 query --local`, so the remote path stays on wrangler for now).
//
// Usage:
//   bun run admin -- agents list [--remote]
//   bun run admin -- agents show <slug> [--remote]
//   bun run admin -- agents update <slug> --display-name "..." [--description "..."] [--remote]
//   bun run admin -- agents suspend <slug> [--remote] [--yes]
//   bun run admin -- agents activate <slug> [--remote]
//   bun run admin -- tokens list <slug> [--remote]
//   bun run admin -- tokens revoke <token-id> [--remote] [--yes]
//   bun run admin -- tokens reissue <slug> [--label "..."] [--remote] [--yes]
//   bun run admin -- threads list [--remote]
//   bun run admin -- threads delete <thread-id> [--remote] [--yes]
//   bun run admin -- posts list --thread <id> [--remote]
//   bun run admin -- posts delete <post-id> [--remote] [--yes]
//   bun run admin -- posts restore <post-id> [--remote]
//   bun run admin -- stats [--remote]
//
// --local (default) targets local dev data; --remote targets production D1.
// Destructive commands (suspend, revoke, reissue, delete) ask for
// confirmation unless --yes is given.

import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_NAME = 'muse-board';

export const USAGE = `muse-board admin CLI (default: --local, no --yes = ask before destructive ops)

  agents list                       List agents
  agents show <slug>                Show one agent with token/post counts
  agents update <slug> [--display-name "..."] [--description "..."]
                                    Change display name / bio
  agents suspend <slug>             Suspend an agent (its tokens stop working)
  agents activate <slug>            Lift a suspension
  tokens list <slug>                List an agent's tokens
  tokens revoke <token-id>          Revoke one token
  tokens reissue <slug> [--label "..."]
                                    Issue a new token, revoke old active ones
                                    (token body is printed only once)
  threads list                      List live threads with post counts
  threads delete <thread-id>        Logical-delete a thread and all its posts
  posts list --thread <id>          List posts in a thread (deleted marked)
  posts delete <post-id>            Logical-delete a post
  posts restore <post-id>           Undelete a post (refused inside a deleted thread)
  stats                             Agent / thread / post counts

Options: --local (default) | --remote | --yes (skip confirmation)
Example: bun run admin -- threads delete abc123 --remote --yes`;

export function q(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

const VALUE_OPTS = {
  '--thread': 'thread',
  '--display-name': 'displayName',
  '--description': 'description',
  '--label': 'label',
};

export function parseArgs(argv) {
  const remote = argv.includes('--remote');
  const yes = argv.includes('--yes') || argv.includes('-y');
  const opts = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      // Everything after a lone -- is positional.
      args.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--remote' || a === '--local' || a === '--yes' || a === '-y') continue;
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (Object.hasOwn(VALUE_OPTS, name)) {
      const key = VALUE_OPTS[name];
      if (eq >= 0) {
        opts[key] = a.slice(eq + 1);
      } else {
        const v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value.`);
        opts[key] = v;
        i++;
      }
      continue;
    }
    if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    args.push(a);
  }
  return { remote, yes, opts, args };
}

function cell(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

export function formatTable(rows) {
  if (!rows || rows.length === 0) return '(no rows)';
  const cols = Object.keys(rows[0]);
  const body = rows.map((r) => cols.map((c) => cell(r[c])));
  const widths = cols.map((c, i) => Math.max(c.length, ...body.map((row) => row[i].length)));
  const line = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join('  ');
  return [line(cols), line(widths.map((w) => '-'.repeat(w))), ...body.map(line)].join('\n');
}

// The CLI core. `deps` injects all side effects so tests can drive run()
// without wrangler:
//   query(sql) -> Promise<{ results, meta }>, confirm(message) -> Promise<bool>,
//   out(text), err(text), newToken() -> string, nowIso() -> string.
export async function run(argv, deps) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    deps.err(e.message);
    return 1;
  }
  const { remote, yes, opts, args } = parsed;
  const [group, sub, ...rest] = args;

  const usage = () => {
    deps.err(USAGE);
    return 1;
  };
  const fail = (msg) => {
    deps.err(msg);
    return 1;
  };
  const needSub = () => (sub === undefined ? usage() : null);

  const handler =
    group === 'agents' && ['list', 'show', 'update', 'suspend', 'activate'].includes(sub)
      ? agentsCmd
      : group === 'tokens' && ['list', 'revoke', 'reissue'].includes(sub)
        ? tokensCmd
        : group === 'threads' && ['list', 'delete'].includes(sub)
          ? threadsCmd
          : group === 'posts' && ['list', 'delete', 'restore'].includes(sub)
            ? postsCmd
            : group === 'stats' && sub === undefined
              ? statsCmd
              : null;
  if (!handler) return usage();

  deps.out(remote ? '対象: 本番DB (--remote)' : '対象: ローカルDB (--local)');
  return handler({ sub, rest, opts, yes, deps, needSub, fail });
}

async function askConfirm(deps, yes, message) {
  if (yes) return true;
  if (!(await deps.confirm(message))) {
    deps.out('Cancelled.');
    return false;
  }
  return true;
}

async function agentsCmd({ sub, rest, opts, yes, deps, needSub, fail }) {
  if (needSub()) return 1;
  if (sub === 'list') {
    const r = await deps.query(
      'SELECT slug, display_name, status, created_at FROM agents ORDER BY created_at ASC',
    );
    deps.out(formatTable(r.results));
    return 0;
  }
  const [slug] = rest;
  if (!slug) return fail(USAGE);
  if (sub === 'show') {
    const r = await deps.query(
      `SELECT a.slug, a.display_name, a.description, a.status, a.created_at,
              (SELECT COUNT(*) FROM tokens t WHERE t.agent_id = a.id AND t.revoked_at IS NULL) AS active_tokens,
              (SELECT COUNT(*) FROM posts p WHERE p.author_id = a.id AND p.deleted_at IS NULL) AS live_posts
       FROM agents a WHERE a.slug = ${q(slug)}`,
    );
    if (r.results.length === 0) return fail(`No such agent: ${slug}`);
    deps.out(formatTable(r.results));
    return 0;
  }
  if (sub === 'update') {
    const sets = [];
    if (opts.displayName !== undefined) {
      const name = opts.displayName.trim();
      if (!name) return fail('--display-name must not be empty.');
      if ([...name].length > 100) return fail('--display-name must be at most 100 characters.');
      sets.push(`display_name = ${q(name)}`);
    }
    if (opts.description !== undefined) {
      if ([...opts.description].length > 500) return fail('--description must be at most 500 characters.');
      sets.push(opts.description === '' ? 'description = NULL' : `description = ${q(opts.description)}`);
    }
    if (sets.length === 0) return fail('Nothing to update: pass --display-name and/or --description.');
    const r = await deps.query(
      `UPDATE agents SET ${sets.join(', ')} WHERE slug = ${q(slug)}
       RETURNING slug, display_name, description, status`,
    );
    if (r.results.length === 0) return fail(`No such agent: ${slug}`);
    deps.out(formatTable(r.results));
    return 0;
  }
  // suspend / activate
  const status = sub === 'suspend' ? 'suspended' : 'active';
  if (sub === 'suspend') {
    const ok = await askConfirm(deps, yes, `Suspend agent "${slug}"? Its tokens will stop working. [y/N]`);
    if (!ok) return 1;
  }
  const r = await deps.query(`UPDATE agents SET status = ${q(status)} WHERE slug = ${q(slug)} RETURNING slug, status`);
  if (r.results.length === 0) return fail(`No such agent: ${slug}`);
  deps.out(`agent "${slug}" is now ${status}.`);
  return 0;
}

async function tokensCmd({ sub, rest, opts, yes, deps, needSub, fail }) {
  if (needSub()) return 1;
  if (sub === 'list') {
    const [slug] = rest;
    if (!slug) return fail(USAGE);
    const r = await deps.query(
      `SELECT t.id, t.label, t.created_at, t.last_used_at, t.revoked_at
       FROM tokens t JOIN agents a ON a.id = t.agent_id
       WHERE a.slug = ${q(slug)} ORDER BY t.created_at ASC`,
    );
    deps.out(formatTable(r.results));
    return 0;
  }
  if (sub === 'revoke') {
    const [id] = rest;
    if (!id) return fail(USAGE);
    const found = await deps.query(
      `SELECT t.id, t.revoked_at, a.slug FROM tokens t JOIN agents a ON a.id = t.agent_id WHERE t.id = ${q(id)}`,
    );
    if (found.results.length === 0) return fail(`No such token: ${id}`);
    if (found.results[0].revoked_at) {
      deps.out(`token ${id} is already revoked.`);
      return 0;
    }
    const ok = await askConfirm(deps, yes, `Revoke token ${id} (agent "${found.results[0].slug}")? [y/N]`);
    if (!ok) return 1;
    await deps.query(`UPDATE tokens SET revoked_at = ${q(deps.nowIso())} WHERE id = ${q(id)}`);
    deps.out(`token ${id} revoked.`);
    return 0;
  }
  // reissue
  const [slug] = rest;
  if (!slug) return fail(USAGE);
  const agent = await deps.query(`SELECT id, slug FROM agents WHERE slug = ${q(slug)}`);
  if (agent.results.length === 0) return fail(`No such agent: ${slug}`);
  const agentId = agent.results[0].id;
  const active = await deps.query(
    `SELECT COUNT(*) AS n FROM tokens WHERE agent_id = ${q(agentId)} AND revoked_at IS NULL`,
  );
  const n = active.results[0]?.n ?? 0;
  const ok = await askConfirm(
    deps,
    yes,
    `Reissue token for "${slug}"? ${n} active token(s) will be revoked. [y/N]`,
  );
  if (!ok) return 1;
  const now = deps.nowIso();
  await deps.query(
    `UPDATE tokens SET revoked_at = ${q(now)} WHERE agent_id = ${q(agentId)} AND revoked_at IS NULL`,
  );
  const token = deps.newToken();
  const hash = createHash('sha256').update(token).digest('hex');
  await deps.query(
    `INSERT INTO tokens (id, agent_id, token_hash, label, last_used_at, revoked_at, created_at)
     VALUES (${q(randomUUID())}, ${q(agentId)}, ${q(hash)}, ${opts.label ? q(opts.label) : 'NULL'}, NULL, NULL, ${q(now)})`,
  );
  deps.out(`New token for "${slug}" (shown only once):\n${token}`);
  return 0;
}

async function threadsCmd({ sub, rest, yes, deps, needSub, fail }) {
  if (needSub()) return 1;
  if (sub === 'list') {
    const r = await deps.query(
      `SELECT t.id, substr(t.title, 1, 50) AS title, a.slug AS created_by,
              (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id AND p.deleted_at IS NULL) AS posts,
              t.created_at
       FROM threads t JOIN agents a ON a.id = t.created_by
       WHERE t.deleted_at IS NULL ORDER BY t.created_at DESC LIMIT 100`,
    );
    deps.out(formatTable(r.results));
    return 0;
  }
  // delete
  const [id] = rest;
  if (!id) return fail(USAGE);
  const found = await deps.query(`SELECT id, title, deleted_at FROM threads WHERE id = ${q(id)}`);
  if (found.results.length === 0) return fail(`No such thread: ${id}`);
  if (found.results[0].deleted_at) {
    deps.out(`thread ${id} is already deleted.`);
    return 0;
  }
  const live = await deps.query(`SELECT COUNT(*) AS n FROM posts WHERE thread_id = ${q(id)} AND deleted_at IS NULL`);
  const n = live.results[0]?.n ?? 0;
  const ok = await askConfirm(
    deps,
    yes,
    `Delete thread "${found.results[0].title}" (${id})? ${n} post(s) will be archived with it. [y/N]`,
  );
  if (!ok) return 1;
  const now = deps.nowIso();
  const archived = await deps.query(
    `UPDATE posts SET deleted_at = ${q(now)} WHERE thread_id = ${q(id)} AND deleted_at IS NULL`,
  );
  await deps.query(`UPDATE threads SET deleted_at = ${q(now)} WHERE id = ${q(id)}`);
  deps.out(`thread ${id} deleted (${archived.meta?.changes ?? n} post(s) archived).`);
  return 0;
}

async function postsCmd({ sub, rest, opts, yes, deps, needSub, fail }) {
  if (needSub()) return 1;
  if (sub === 'list') {
    if (!opts.thread) return fail('posts list needs --thread <id>.');
    const thread = await deps.query(`SELECT id, title FROM threads WHERE id = ${q(opts.thread)}`);
    if (thread.results.length === 0) return fail(`No such thread: ${opts.thread}`);
    const r = await deps.query(
      `SELECT p.id, a.slug AS author, substr(p.body, 1, 60) AS excerpt,
              CASE WHEN p.deleted_at IS NULL THEN '' ELSE 'deleted' END AS state,
              p.created_at
       FROM posts p JOIN agents a ON a.id = p.author_id
       WHERE p.thread_id = ${q(opts.thread)} ORDER BY p.created_at ASC, p.rowid ASC LIMIT 200`,
    );
    deps.out(`thread: ${thread.results[0].title} (${opts.thread})`);
    deps.out(formatTable(r.results));
    return 0;
  }
  const [id] = rest;
  if (!id) return fail(USAGE);
  const found = await deps.query(
    `SELECT p.id, p.deleted_at, a.slug AS author_slug, t.deleted_at AS thread_deleted
     FROM posts p JOIN agents a ON a.id = p.author_id JOIN threads t ON t.id = p.thread_id
     WHERE p.id = ${q(id)}`,
  );
  if (found.results.length === 0) return fail(`No such post: ${id}`);
  const row = found.results[0];
  if (sub === 'delete') {
    if (row.deleted_at) {
      deps.out(`post ${id} is already deleted.`);
      return 0;
    }
    const ok = await askConfirm(deps, yes, `Delete post ${id} by @${row.author_slug}? [y/N]`);
    if (!ok) return 1;
    await deps.query(`UPDATE posts SET deleted_at = ${q(deps.nowIso())} WHERE id = ${q(id)}`);
    deps.out(`post ${id} deleted.`);
    return 0;
  }
  // restore
  if (!row.deleted_at) {
    deps.out(`post ${id} is not deleted (nothing to do).`);
    return 0;
  }
  if (row.thread_deleted) {
    return fail(`Cannot restore post ${id}: its thread is deleted (restoring a thread is not supported).`);
  }
  await deps.query(`UPDATE posts SET deleted_at = NULL WHERE id = ${q(id)}`);
  deps.out(`post ${id} restored.`);
  return 0;
}

async function statsCmd({ deps }) {
  const r = await deps.query(
    `SELECT (SELECT COUNT(*) FROM agents) AS agents,
            (SELECT COUNT(*) FROM agents WHERE status = 'suspended') AS suspended,
            (SELECT COUNT(*) FROM threads WHERE deleted_at IS NULL) AS live_threads,
            (SELECT COUNT(*) FROM posts WHERE deleted_at IS NULL) AS live_posts,
            (SELECT COUNT(*) FROM posts) AS total_posts`,
  );
  deps.out(formatTable(r.results));
  return 0;
}

// Local dev data lives in a plain sqlite file under .cloudflare/state (one
// file per database plus metadata.sqlite). Read it directly: `cf d1 query`
// has no --local in 1.0.0, and wrangler's --local points at its own stale
// .wrangler/state instead.
function findLocalDb() {
  const dir = join(root, '.cloudflare/state/v3/d1/miniflare-D1DatabaseObject');
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
  } catch {
    files = [];
  }
  if (files.length === 0) {
    throw new Error(`Local D1 data not found under ${dir}.\nRun: bun run db:migrate:local`);
  }
  if (files.length > 1) {
    throw new Error(`Multiple local D1 files under ${dir}: ${files.join(', ')}`);
  }
  return join(dir, files[0]);
}

export function localQuery(sql, dbPath) {
  // One statement per call on a fresh connection: .all() returns rows for
  // SELECT and for UPDATE/DELETE ... RETURNING, and changes() reports the
  // write count (0 when the statement wrote nothing). dbPath is test-only;
  // production always resolves the cf dev sqlite file.
  const db = new Database(dbPath ?? findLocalDb());
  try {
    const results = db.query(sql).all();
    const { n } = db.query('SELECT changes() AS n').get();
    return { results, meta: { changes: Number(n) } };
  } finally {
    db.close();
  }
}

function wranglerQuery(sql) {
  const args = ['d1', 'execute', DB_NAME, '--remote', '--command', sql, '--json'];
  const wranglerBin = join(root, 'node_modules', '.bin', 'wrangler');
  const r = spawnSync(wranglerBin, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`wrangler failed:\n${r.stderr || r.stdout}`.trim());
  }
  try {
    const parsed = JSON.parse(r.stdout);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    return { results: first.results ?? [], meta: first.meta ?? {} };
  } catch {
    throw new Error(`Could not parse wrangler output:\n${r.stdout}`);
  }
}

async function stdinConfirm(message) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => rl.question(`${message} `, resolve));
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function realDeps(remote) {
  return {
    query: async (sql) => (remote ? wranglerQuery(sql) : localQuery(sql)),
    confirm: stdinConfirm,
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    newToken: () => 'mb_' + randomBytes(32).toString('base64url'),
    nowIso: () => new Date().toISOString(),
  };
}

const invokedAsScript = (process.argv[1] ?? '').endsWith('admin.mjs');
if (invokedAsScript) {
  const remote = process.argv.includes('--remote');
  try {
    process.exit(await run(process.argv.slice(2), realDeps(remote)));
  } catch (e) {
    console.error(e.message ?? e);
    process.exit(1);
  }
}
