import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig } from '../config.js';
import { createPgPool, runMigrations, type DbPool } from '../db.js';
import { logger } from '../logger.js';
import { hashPassword } from '../security.js';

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

function promptLine(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptHiddenPassword(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      // Permite canalización segura desde scripts/create-owner.ps1 (Read-Host -AsSecureString)
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false
      });
      rl.question('', (answer) => {
        rl.close();
        resolve(answer.replace(/\r?\n$/, ''));
      });
      return;
    }

    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let password = '';
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(password);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          reject(new Error('Cancelado por el usuario.'));
          return;
        }
        if (ch === '\u0008' || ch === '\u007f') {
          if (password.length > 0) {
            password = password.slice(0, -1);
          }
          continue;
        }
        password += ch;
      }
    };

    stdin.on('data', onData);
  });
}

const FORBIDDEN_WEAK = new Set([
  'admin',
  'admin12345',
  'password',
  'password123',
  '1234567890',
  'qwerty12345',
  'j5cam12345'
]);

export async function createFirstOwner(
  pool: DbPool,
  username: string,
  password: string
): Promise<{ id: string; username: string }> {
  const cleanUser = username.trim();
  if (cleanUser.length < 3 || cleanUser.length > 64 || !/^[a-zA-Z0-9_.-]+$/.test(cleanUser)) {
    throw new Error(
      'El nombre de usuario debe tener entre 3 y 64 caracteres (letras, números, punto, guion o guion bajo).'
    );
  }

  if (password.length < 10 || password.length > 256) {
    throw new Error('La contraseña debe tener al menos 10 caracteres.');
  }

  if (
    FORBIDDEN_WEAK.has(password.toLowerCase()) ||
    password.toLowerCase() === cleanUser.toLowerCase()
  ) {
    throw new Error('No se permiten contraseñas predeterminadas o triviales.');
  }

  const countRes = await pool.query<{ total: string | number }>(
    'SELECT COUNT(*) AS total FROM users'
  );
  const total = Number(countRes.rows[0]?.total ?? 0);
  if (total > 0) {
    throw new Error(
      'Ya existe una cuenta de propietario registrada. J5Cam admite únicamente un propietario.'
    );
  }

  const passwordHash = await hashPassword(password);
  const id = crypto.randomUUID();

  await pool.query(
    `INSERT INTO users (id, username, password_hash)
     VALUES ($1, $2, $3)`,
    [id, cleanUser, passwordHash]
  );

  return { id, username: cleanUser };
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const config = loadConfig();
  const pool = createPgPool(config.databaseUrl, config.isProduction);

  try {
    await runMigrations(pool);

    const existing = await pool.query<{ total: string | number }>(
      'SELECT COUNT(*) AS total FROM users'
    );
    if (Number(existing.rows[0]?.total ?? 0) > 0) {
      throw new Error(
        'Ya existe una cuenta de propietario en la base de datos. Usa la opción "Cambiar contraseña" en la web si deseas actualizarla.'
      );
    }

    let username = process.env.J5CAM_INIT_USERNAME?.trim() ?? '';
    let password = '';

    // Si es invocado desde scripts/create-owner.ps1 mediante stdin seguro en dos líneas
    if (!process.stdin.isTTY) {
      const input = fs.readFileSync(0, 'utf8').split(/\r?\n/);
      username = (input[0] ?? '').trim();
      password = input[1] ?? '';
    } else {
      console.log('=== J5Cam: Creación interactiva del propietario ===');
      username = await promptLine('Nombre de usuario del propietario: ');
      password = await promptHiddenPassword('Contraseña (mínimo 10 caracteres, oculta): ');
      const confirm = await promptHiddenPassword('Confirmar contraseña (oculta): ');
      if (password !== confirm) {
        throw new Error('Las contraseñas no coinciden.');
      }
    }

    const created = await createFirstOwner(pool, username, password);
    logger.info(`Propietario "${created.username}" creado correctamente.`);
  } finally {
    await pool.end();
  }
}

// Ejecutar solo si se invoca directamente como script CLI
const invokedDirectly =
  process.argv[1] &&
  (process.argv[1].endsWith('create-owner.ts') ||
    process.argv[1].endsWith('create-owner.js'));

if (invokedDirectly) {
  main().catch((err) => {
    logger.error('No se pudo crear el propietario', err);
    process.exit(1);
  });
}
