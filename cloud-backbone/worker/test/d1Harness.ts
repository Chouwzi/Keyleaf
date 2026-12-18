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
    const schema0001Url = new URL('../../d1/migrations/0001_keyleaf_d1_schema.sql', import.meta.url);
    const schema0002Url = new URL('../../d1/migrations/0002_provider_key_pool.sql', import.meta.url);
    const schema0003Url = new URL('../../d1/migrations/0003_oauth_identities.sql', import.meta.url);
    const schema0004Url = new URL('../../d1/migrations/0004_usage_tokens_and_cache.sql', import.meta.url);
    const schema0005Url = new URL('../../d1/migrations/0005_single_gemini_3_1_flash_lite.sql', import.meta.url);
    instance.sqlite.exec(await Bun.file(schema0001Url).text());
    instance.sqlite.exec(await Bun.file(schema0002Url).text());
    instance.sqlite.exec(await Bun.file(schema0003Url).text());
    instance.sqlite.exec(await Bun.file(schema0004Url).text());
    instance.sqlite.exec(await Bun.file(schema0005Url).text());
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
        if (
          trimmed.startsWith('SELECT') ||
          trimmed.startsWith('WITH') ||
          /\bRETURNING\b/.test(trimmed)
        ) {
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

export async function generateTestEs256PrivateJwkJson(kid: string = 'test-es256-kid'): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey & { kid?: string };
  return JSON.stringify({ ...jwk, kid });
}

export function buildValidOggOpus(payloadBytes: number = 64): Uint8Array {
  const bytes = new Uint8Array(28 + 8 + payloadBytes);
  bytes.set([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02], 0);
  bytes[26] = 1;
  bytes[27] = 8 + payloadBytes;
  bytes.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 28);
  return bytes;
}

export function buildValidWavFixture(payloadBytes: number = 64): Uint8Array {
  const wav = new Uint8Array(44 + payloadBytes);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  wav.set([0x66, 0x6d, 0x74, 0x20], 12);
  wav.set([0x64, 0x61, 0x74, 0x61], 36);
  return wav;
}
