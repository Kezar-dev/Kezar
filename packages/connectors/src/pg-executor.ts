import { Pool, type PoolClient } from 'pg';
import { PGlite } from '@electric-sql/pglite';

export interface PgQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
}

export interface PgClient {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
}

export interface PgExecutor {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  exec(sql: string): Promise<void>;
  withEphemeralTransaction<T>(fn: (client: PgClient) => Promise<T>): Promise<T>;
  withTransaction<T>(
    mode: 'read_only' | 'read_write',
    fn: (client: PgClient) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}

export class NodePgExecutor implements PgExecutor {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async query(sql: string, params?: unknown[]): Promise<PgQueryResult> {
    const res = await this.pool.query(sql, params);
    return { rows: res.rows as Record<string, unknown>[], rowCount: res.rowCount ?? res.rows.length };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async withEphemeralTransaction<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      return await fn({
        query: async (sql, params) => {
          const r = await client.query(sql, params);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? r.rows.length };
        },
      });
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
  }

  async withTransaction<T>(
    mode: 'read_only' | 'read_write',
    fn: (client: PgClient) => Promise<T>,
  ): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query(mode === 'read_only' ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
      await client.query("SET LOCAL statement_timeout = '10000ms'");
      const result = await fn({
        query: async (sql, params) => {
          const r = await client.query(sql, params);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? r.rows.length };
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error after primary failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class PgliteExecutor implements PgExecutor {
  private readonly db: PGlite;
  private mutex: Promise<void> = Promise.resolve();

  constructor(dataDir?: string) {
    this.db = dataDir ? new PGlite(dataDir) : new PGlite();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev
      .then(() => fn())
      .finally(() => {
        release();
      });
  }

  async query(sql: string, params?: unknown[]): Promise<PgQueryResult> {
    return this.runSerialized(async () => {
      const res = await this.db.query<Record<string, unknown>>(sql, params);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    });
  }

  async exec(sql: string): Promise<void> {
    return this.runSerialized(async () => {
      await this.db.exec(sql);
    });
  }

  async withEphemeralTransaction<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
    return this.runSerialized(async () => {
      await this.db.exec('BEGIN');
      try {
        return await fn({
          query: async (sql, params) => {
            const res = await this.db.query<Record<string, unknown>>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        });
      } finally {
        try {
          await this.db.exec('ROLLBACK');
        } catch {
          // ignore if tx already aborted
        }
      }
    });
  }

  async withTransaction<T>(
    mode: 'read_only' | 'read_write',
    fn: (client: PgClient) => Promise<T>,
  ): Promise<T> {
    return this.runSerialized(async () => {
      await this.db.exec(mode === 'read_only' ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
      try {
        const out = await fn({
          query: async (sql, params) => {
            const res = await this.db.query<Record<string, unknown>>(sql, params);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        });
        await this.db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          await this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    await this.runSerialized(async () => {
      await this.db.close();
    });
  }
}
