// Minimal D1Database-compatible shim over bun:sqlite, for tests only.
// Production runs on real D1; src/ never imports this file.
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

class ShimStatement {
  constructor(
    private db: Database,
    private sql: string,
    private params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): ShimStatement {
    return new ShimStatement(this.db, this.sql, params);
  }

  first<T = Record<string, unknown>>(column?: string): T | null {
    const row = this.db.query(this.sql).get(...this.params) as Record<string, unknown> | null;
    if (row === null) return null;
    if (column !== undefined) return row[column] as T;
    return row as unknown as T;
  }

  all<T = Record<string, unknown>>(): { results: T[] } {
    return { results: this.db.query(this.sql).all(...this.params) as T[] };
  }

  run(): { success: boolean; meta: { changes: number } } {
    const info = this.db.query(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(info.changes) } };
  }
}

class ShimDb {
  constructor(private db: Database) {}

  prepare(sql: string): ShimStatement {
    return new ShimStatement(this.db, sql);
  }

  batch(statements: ShimStatement[]): { success: boolean }[] {
    return this.db.transaction(() => statements.map((s) => s.run()))();
  }
}

export interface TestDb {
  d1: D1Database;
  raw: Database;
}

// Fresh in-memory database with all real migrations applied in filename order
// (same as `wrangler d1 migrations apply`). Each test gets its own, so tests
// are fully isolated.
export function testDb(): TestDb {
  const raw = new Database(':memory:');
  const dir = join(here, '..', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    raw.exec(readFileSync(join(dir, file), 'utf8'));
  }
  return { d1: new ShimDb(raw) as unknown as D1Database, raw };
}
