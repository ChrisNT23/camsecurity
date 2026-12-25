import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPgPool, runMigrations } from '../db.js';
import { logger } from '../logger.js';

function loadDotEnvIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '.env')
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    break;
  }
}

async function run(): Promise<void> {
  loadDotEnvIfPresent();
  const config = loadConfig();
  const pool = createPgPool(config.databaseUrl, config.isProduction);
  try {
    const applied = await runMigrations(pool);
    if (applied.length === 0) {
      logger.info('La base de datos ya está actualizada (sin migraciones pendientes).');
    } else {
      logger.info(`Migraciones ejecutadas correctamente: ${applied.join(', ')}`);
    }
  } finally {
    await pool.end();
  }
}

run().catch((err) => {
  logger.error('Fallo al ejecutar migraciones SQL', err);
  process.exit(1);
});
