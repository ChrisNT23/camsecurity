import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface DbQueryResult<R extends QueryResultRow = QueryResultRow> {
  rows: R[];
  rowCount: number | null;
}

export interface DbClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<DbQueryResult<R>>;
  release(): void;
}

export interface DbPool {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<DbQueryResult<R>>;
  connect(): Promise<DbClient>;
  end(): Promise<void>;
}

export function createPgPool(databaseUrl: string, isProduction: boolean): DbPool {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL es obligatorio para conectar con PostgreSQL (Neon).');
  }

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL no tiene un formato de URL PostgreSQL válido.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL debe usar el protocolo postgresql:// o postgres://.');
  }

  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
  const isLocalHost =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';

  if (isProduction && (isLocalHost || sslMode === 'disable')) {
    throw new Error(
      'En producción DATABASE_URL debe conectar a Neon PostgreSQL con TLS validado.'
    );
  }

  const allowPlainLocal = !isProduction && isLocalHost && sslMode === 'disable';

  // Quitamos sslmode de la URL para que pg no sobreescriba rejectUnauthorized: true
  parsed.searchParams.delete('sslmode');

  const pool = new Pool({
    connectionString: parsed.toString(),
    ssl: allowPlainLocal ? false : { rejectUnauthorized: true },
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000
  });

  return pool as unknown as DbPool;
}

export function getMigrationsDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  return path.resolve(currentDir, '..', 'migrations');
}

export async function runMigrations(
  pool: DbPool,
  migrationsDir: string = getMigrationsDir()
): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const entries = await fs.readdir(migrationsDir);
  const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];

  for (const file of sqlFiles) {
    const existing = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [file]
    );
    if ((existing.rowCount ?? existing.rows.length) > 0) {
      continue;
    }

    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version) VALUES ($1)',
        [file]
      );
      await client.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return applied;
}
