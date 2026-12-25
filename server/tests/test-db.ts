import { PGlite } from '@electric-sql/pglite';
import { runMigrations, type DbClient, type DbPool, type DbQueryResult, type QueryResultRow } from '../src/db.js';

/**
 * Adaptador de PostgreSQL real en memoria (PGlite = motor Postgres compilado a WASM)
 * exclusivo para pruebas automatizadas sin requerir Docker, SQLite ni servicios externos.
 */
export async function createInMemoryPostgresPool(): Promise<DbPool> {
  const pg = new PGlite();
  await pg.waitReady;

  // Cola simple para serializar transacciones concurrentes (emulando bloqueo de fila entre clientes de un pool)
  let txChain: Promise<void> = Promise.resolve();

  const executeQuery = async <R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<DbQueryResult<R>> => {
    const trimmed = text.trim();
    if (!values || values.length === 0) {
      // exec soporta sentencias múltiples en archivos de migración .sql
      if (trimmed.includes(';') && trimmed.indexOf(';') < trimmed.length - 1) {
        const multi = await pg.exec(text);
        const last = multi[multi.length - 1];
        return {
          rows: (last?.rows ?? []) as R[],
          rowCount: last?.affectedRows ?? last?.rows?.length ?? 0
        };
      }
    }
    const res = await pg.query<R>(text, values);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length
    };
  };

  const pool: DbPool = {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: unknown[]
    ): Promise<DbQueryResult<R>> {
      await txChain;
      return executeQuery<R>(text, values);
    },

    async connect(): Promise<DbClient> {
      let releaseLock!: () => void;
      const prevLock = txChain;
      txChain = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevLock;

      let released = false;
      return {
        async query<R extends QueryResultRow = QueryResultRow>(
          text: string,
          values?: unknown[]
        ): Promise<DbQueryResult<R>> {
          return executeQuery<R>(text, values);
        },
        release(): void {
          if (!released) {
            released = true;
            releaseLock();
          }
        }
      };
    },

    async end(): Promise<void> {
      await pg.close();
    }
  };

  await runMigrations(pool);
  return pool;
}
