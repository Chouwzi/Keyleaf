import { Database } from 'bun:sqlite';
import type {
  D1DatabaseLike,
  D1ExecResultLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from '../src/types';

class SqlitePreparedStatement implements D1PreparedStatementLike {
  readonly query: string;
  readonly bindings: unknown[];
  private readonly db: Database;

  constructor(db: Database, query: string, bindings: unknown[] = []) {
    this.db = db;
    this.query = query;
    this.bindings = bindings;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.db, this.query, values);
  }

  private normalizeParams(): unknown[] {
    return this.bindings.map((v) => (v === undefined ? null : v));
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const row = this.db.query(this.query).get(...this.normalizeParams());
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const res = this.db.query(this.query).run(...this.normalizeParams());
    return {
      results: [],
      success: true,
      meta: {
        changes: res.changes,
        last_row_id: Number(res.lastInsertRowid),
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const rows = this.db.query(this.query).all(...this.normalizeParams());
    return {
      results: rows as T[],
      success: true,
    };
  }
}

/**
 * Real SQLite-backed D1DatabaseLike test harness executing actual SQL DDL & queries via `bun:sqlite`.
 */
export class SqliteD1TestDatabase implements D1DatabaseLike {
  readonly sqlite: Database;

  constructor() {
    this.sqlite = new Database(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  static async createMigrated(): Promise<SqliteD1TestDatabase> {
    const instance = new SqliteD1TestDatabase();
    const schemaUrl = new URL('../../d1/migrations/0001_keyleaf_d1_schema.sql', import.meta.url);
    const sql = await Bun.file(schemaUrl).text();
    instance.sqlite.exec(sql);
    return instance;
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.sqlite, query);
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]> {
    const results: D1ResultLike<T>[] = [];
    const tx = this.sqlite.transaction(() => {
      for (const stmt of statements) {
        const concrete = stmt as SqlitePreparedStatement;
        const params = concrete.bindings.map((v) => (v === undefined ? null : v));
        const trimmed = concrete.query.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH')) {
          const rows = this.sqlite.query(concrete.query).all(...params);
          results.push({ results: rows as T[], success: true });
        } else {
          const info = this.sqlite.query(concrete.query).run(...params);
          results.push({
            results: [],
            success: true,
            meta: {
              changes: info.changes,
              last_row_id: Number(info.lastInsertRowid),
            },
          });
        }
      }
    });
    tx();
    return results;
  }

  async exec(query: string): Promise<D1ExecResultLike> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this.sqlite.close();
  }
}
