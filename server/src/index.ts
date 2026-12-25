import fs from 'node:fs';
import path from 'node:path';
import { createJ5CamServer } from './app.js';
import { loadConfig } from './config.js';
import { createPgPool, runMigrations } from './db.js';
import { logger } from './logger.js';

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
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    break;
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const config = loadConfig();
  const pool = createPgPool(config.databaseUrl, config.isProduction);

  // Asegurar que las migraciones versionadas estén aplicadas al iniciar
  const applied = await runMigrations(pool);
  if (applied.length > 0) {
    logger.info(`Migraciones aplicadas: ${applied.join(', ')}`);
  }

  const server = createJ5CamServer(pool, config);

  server.httpServer.listen(config.port, config.host, () => {
    logger.info(
      `Servidor J5Cam escuchando en http://${config.host}:${config.port} (${config.nodeEnv})`
    );
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Recibida señal ${signal}, cerrando J5Cam ordenadamente...`);
    try {
      await server.close();
      await pool.end();
      process.exit(0);
    } catch (err) {
      logger.error('Error durante apagado del servidor', err);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error('Error fatal al iniciar J5Cam', err);
  process.exit(1);
});
