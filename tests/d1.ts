// A stand-in for Cloudflare D1 on Node's own SQLite, enough for the tests.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

class Statement {
  db: DatabaseSync; sql: string; args: unknown[];
  constructor(db: DatabaseSync, sql: string, args: unknown[] = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args: unknown[]) {
    if (args.some((a) => a === undefined)) throw new Error(`undefined bound: ${this.sql}`);
    return new Statement(this.db, this.sql, args);
  }
  rows() { return this.db.prepare(this.sql).all(...(this.args as [])).map((r) => ({ ...(r as object) })); }
  async all() { return { results: this.rows() }; }
  async first() { return this.rows()[0] ?? null; }
  async run() { return this.all(); }
}

export function testDb(): D1Database {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  return {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(list: Statement[]) {
      db.exec('BEGIN');
      try { const out = list.map((s) => ({ results: s.rows() })); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  } as unknown as D1Database;
}
