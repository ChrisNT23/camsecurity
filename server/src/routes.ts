import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { AppConfig } from './config.js';
import { clearSessionCookie, parseCookieHeader, setSessionCookie } from './cookies.js';
import type { DbPool } from './db.js';
import { logger } from './logger.js';
import {
  SlidingWindowRateLimiter,
  generatePairingCode,
  generateRandomToken,
  hashPassword,
  normalizePairingCode,
  safeEqualStrings,
  sha256Hex,
  verifyDummyPassword,
  verifyPassword
} from './security.js';
import { type SignalingHub, isOriginAllowed } from './signaling.js';

export interface AuthenticatedContext {
  userId: string;
  username: string;
  sessionHash: string;
  csrfToken: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthenticatedContext;
    }
  }
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function createApiRouter(
  pool: DbPool,
  config: AppConfig,
  signalingHub: SignalingHub
): Router {
  const router = Router();

  const loginIpLimiter = new SlidingWindowRateLimiter(10, 15 * 60 * 1000);
  const loginAccountLimiter = new SlidingWindowRateLimiter(5, 15 * 60 * 1000);
  const pairingRedeemLimiter = new SlidingWindowRateLimiter(6, 15 * 60 * 1000);
  const pairingCreateLimiter = new SlidingWindowRateLimiter(10, 15 * 60 * 1000);

  const requireAuth = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const cookies = parseCookieHeader(req.headers.cookie);
      const rawToken = cookies[config.cookieName];
      if (!rawToken) {
        res.status(401).json({ error: 'Sesión no iniciada.' });
        return;
      }

      const sessionHash = sha256Hex(rawToken);
      const result = await pool.query<{
        user_id: string;
        username: string;
        csrf_token: string;
      }>(
        `SELECT s.user_id, u.username, s.csrf_token
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.session_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > NOW()`,
        [sessionHash]
      );

      const row = result.rows[0];
      if (!row) {
        clearSessionCookie(res, config);
        res.status(401).json({ error: 'Sesión expirada o inválida.' });
        return;
      }

      req.auth = {
        userId: row.user_id,
        username: row.username,
        sessionHash,
        csrfToken: row.csrf_token
      };
      next();
    } catch (err) {
      logger.error('Error verificando sesión', err);
      res.status(500).json({ error: 'Error interno del servidor.' });
    }
  };

  const requireCsrf = (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'No autenticado.' });
      return;
    }

    if (!isOriginAllowed(req, config)) {
      res.status(403).json({ error: 'Origen de solicitud no permitido (CSRF).' });
      return;
    }

    const headerToken = req.headers['x-csrf-token'];
    if (
      typeof headerToken !== 'string' ||
      !headerToken ||
      !safeEqualStrings(headerToken, req.auth.csrfToken)
    ) {
      res.status(403).json({ error: 'Token CSRF inválido o faltante.' });
      return;
    }

    next();
  };

  // POST /api/auth/login
  router.post('/auth/login', async (req: Request, res: Response) => {
    try {
      if (req.headers.origin && !isOriginAllowed(req, config)) {
        res.status(403).json({ error: 'Origen no autorizado.' });
        return;
      }

      const ip = getClientIp(req);
      const rawUsername =
        typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const rawPassword =
        typeof req.body?.password === 'string' ? req.body.password : '';

      if (!rawUsername || !rawPassword || rawUsername.length > 64 || rawPassword.length > 256) {
        res.status(400).json({ error: 'Ingresa tu usuario y contraseña.' });
        return;
      }

      const accountKey = `${ip}:${rawUsername.toLowerCase()}`;
      const ipStatus = loginIpLimiter.isBlocked(ip);
      const acctStatus = loginAccountLimiter.isBlocked(accountKey);

      if (ipStatus.blocked || acctStatus.blocked) {
        const retryAfter = Math.max(ipStatus.retryAfterSec, acctStatus.retryAfterSec);
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          error: `Demasiados intentos de acceso. Espera ${retryAfter} segundos.`
        });
        return;
      }

      const userResult = await pool.query<{
        id: string;
        username: string;
        password_hash: string;
      }>(
        'SELECT id, username, password_hash FROM users WHERE username = $1',
        [rawUsername]
      );

      const user = userResult.rows[0];
      if (!user) {
        // Tiempo constante para no revelar si el usuario existe
        await verifyDummyPassword(rawPassword);
        loginIpLimiter.recordFailure(ip);
        loginAccountLimiter.recordFailure(accountKey);
        res.status(401).json({ error: 'Credenciales inválidas.' });
        return;
      }

      const valid = await verifyPassword(rawPassword, user.password_hash);
      if (!valid) {
        loginIpLimiter.recordFailure(ip);
        loginAccountLimiter.recordFailure(accountKey);
        res.status(401).json({ error: 'Credenciales inválidas.' });
        return;
      }

      loginAccountLimiter.reset(accountKey);

      const rawSessionToken = generateRandomToken(32);
      const sessionHash = sha256Hex(rawSessionToken);
      const csrfToken = generateRandomToken(24);
      const expiresAt = new Date(Date.now() + config.sessionTtlMs);

      await pool.query(
        `INSERT INTO sessions (session_hash, user_id, csrf_token, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [sessionHash, user.id, csrfToken, expiresAt.toISOString()]
      );

      setSessionCookie(res, config, rawSessionToken);

      res.status(200).json({
        authenticated: true,
        user: {
          id: user.id,
          username: user.username
        },
        csrfToken,
        stunUrl: config.stunUrl
      });
    } catch (err) {
      logger.error('Error en inicio de sesión', err);
      res.status(500).json({ error: 'Error interno al iniciar sesión.' });
    }
  });

  // GET /api/auth/me
  router.get('/auth/me', requireAuth, async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      const devResult = await pool.query<{
        id: string;
        name: string;
        paired_at: string;
      }>(
        `SELECT id, name, paired_at
         FROM devices
         WHERE owner_id = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [auth.userId]
      );

      const pairedDevice = devResult.rows[0] ?? null;
      const liveStatus = signalingHub.getStatusForOwner(auth.userId);

      res.status(200).json({
        authenticated: true,
        user: {
          id: auth.userId,
          username: auth.username
        },
        csrfToken: auth.csrfToken,
        stunUrl: config.stunUrl,
        device: pairedDevice
          ? {
              id: pairedDevice.id,
              name: pairedDevice.name,
              pairedAt: pairedDevice.paired_at,
              connected: liveStatus.deviceConnected,
              cameraBackend: liveStatus.cameraBackend
            }
          : null,
        streaming: liveStatus.streaming,
        streamMode: liveStatus.streamMode
      });
    } catch (err) {
      logger.error('Error consultando perfil actual', err);
      res.status(500).json({ error: 'Error interno del servidor.' });
    }
  });

  // POST /api/auth/logout
  router.post(
    '/auth/logout',
    requireAuth,
    requireCsrf,
    async (req: Request, res: Response) => {
      try {
        const auth = req.auth!;
        await pool.query(
          `UPDATE sessions
           SET revoked_at = NOW()
           WHERE session_hash = $1 AND revoked_at IS NULL`,
          [auth.sessionHash]
        );

        signalingHub.onSessionRevoked(auth.sessionHash);
        clearSessionCookie(res, config);

        res.status(200).json({ ok: true });
      } catch (err) {
        logger.error('Error al cerrar sesión', err);
        res.status(500).json({ error: 'Error interno al cerrar sesión.' });
      }
    }
  );

  // POST /api/auth/revoke-sessions
  router.post(
    '/auth/revoke-sessions',
    requireAuth,
    requireCsrf,
    async (req: Request, res: Response) => {
      try {
        const auth = req.auth!;
        await pool.query(
          `UPDATE sessions
           SET revoked_at = NOW()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [auth.userId]
        );

        signalingHub.onAllUserSessionsRevoked(auth.userId);
        clearSessionCookie(res, config);

        res.status(200).json({ ok: true });
      } catch (err) {
        logger.error('Error al revocar sesiones', err);
        res.status(500).json({ error: 'Error interno al revocar sesiones.' });
      }
    }
  );

  // POST /api/auth/change-password
  router.post(
    '/auth/change-password',
    requireAuth,
    requireCsrf,
    async (req: Request, res: Response) => {
      try {
        const auth = req.auth!;
        const currentPassword =
          typeof req.body?.currentPassword === 'string'
            ? req.body.currentPassword
            : '';
        const newPassword =
          typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

        if (!currentPassword || !newPassword) {
          res.status(400).json({ error: 'Completa la contraseña actual y la nueva.' });
          return;
        }

        if (newPassword.length < 10 || newPassword.length > 256) {
          res.status(400).json({
            error: 'La nueva contraseña debe tener al menos 10 caracteres.'
          });
          return;
        }

        if (currentPassword === newPassword) {
          res.status(400).json({
            error: 'La nueva contraseña debe ser diferente de la actual.'
          });
          return;
        }

        const userResult = await pool.query<{ password_hash: string }>(
          'SELECT password_hash FROM users WHERE id = $1',
          [auth.userId]
        );
        const user = userResult.rows[0];
        if (!user) {
          res.status(401).json({ error: 'Usuario no encontrado.' });
          return;
        }

        const valid = await verifyPassword(currentPassword, user.password_hash);
        if (!valid) {
          res.status(401).json({ error: 'La contraseña actual es incorrecta.' });
          return;
        }

        const newHash = await hashPassword(newPassword);
        const rawSessionToken = generateRandomToken(32);
        const newSessionHash = sha256Hex(rawSessionToken);
        const newCsrfToken = generateRandomToken(24);
        const expiresAt = new Date(Date.now() + config.sessionTtlMs);

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `UPDATE users
             SET password_hash = $1, password_changed_at = NOW()
             WHERE id = $2`,
            [newHash, auth.userId]
          );
          await client.query(
            `UPDATE sessions
             SET revoked_at = NOW()
             WHERE user_id = $1 AND revoked_at IS NULL`,
            [auth.userId]
          );
          await client.query(
            `INSERT INTO sessions (session_hash, user_id, csrf_token, expires_at)
             VALUES ($1, $2, $3, $4)`,
            [newSessionHash, auth.userId, newCsrfToken, expiresAt.toISOString()]
          );
          await client.query('COMMIT');
        } catch (txErr) {
          await client.query('ROLLBACK');
          throw txErr;
        } finally {
          client.release();
        }

        signalingHub.onAllUserSessionsRevoked(auth.userId);
        setSessionCookie(res, config, rawSessionToken);

        res.status(200).json({
          ok: true,
          csrfToken: newCsrfToken
        });
      } catch (err) {
        logger.error('Error al cambiar contraseña', err);
        res.status(500).json({ error: 'Error interno al cambiar la contraseña.' });
      }
    }
  );

  // POST /api/pairing-codes - Genera código temporal de un solo uso para vincular el J5
  router.post(
    '/pairing-codes',
    requireAuth,
    requireCsrf,
    async (req: Request, res: Response) => {
      try {
        const auth = req.auth!;
        const rate = pairingCreateLimiter.checkAndRecord(auth.userId);
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          res.status(429).json({
            error: `Demasiados códigos generados. Espera ${rate.retryAfterSec} segundos.`
          });
          return;
        }

        const { formatted, normalized } = generatePairingCode();
        const codeHash = sha256Hex(normalized);
        const expiresAt = new Date(Date.now() + config.pairingCodeTtlMs);

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Invalidar códigos previos sin usar del propietario
          await client.query(
            `UPDATE pairing_codes
             SET expires_at = NOW()
             WHERE owner_id = $1 AND used_at IS NULL AND expires_at > NOW()`,
            [auth.userId]
          );
          await client.query(
            `INSERT INTO pairing_codes (code_hash, owner_id, expires_at)
             VALUES ($1, $2, $3)`,
            [codeHash, auth.userId, expiresAt.toISOString()]
          );
          await client.query('COMMIT');
        } catch (txErr) {
          await client.query('ROLLBACK');
          throw txErr;
        } finally {
          client.release();
        }

        res.status(201).json({
          code: formatted,
          expiresAt: expiresAt.toISOString()
        });
      } catch (err) {
        logger.error('Error generando código de vinculación', err);
        res.status(500).json({ error: 'No se pudo generar el código de vinculación.' });
      }
    }
  );

  // POST /api/devices/pair - Canje atómico desde el Samsung Galaxy J5
  router.post('/devices/pair', async (req: Request, res: Response) => {
    try {
      const ip = getClientIp(req);
      const rateCheck = pairingRedeemLimiter.isBlocked(ip);
      if (rateCheck.blocked) {
        res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
        res.status(429).json({
          error: `Demasiados intentos de vinculación. Espera ${rateCheck.retryAfterSec} segundos.`
        });
        return;
      }

      const rawCode = typeof req.body?.code === 'string' ? req.body.code : '';
      const normalized = normalizePairingCode(rawCode);
      if (normalized.length !== 8) {
        pairingRedeemLimiter.recordFailure(ip);
        res.status(400).json({ error: 'Código de vinculación inválido o expirado.' });
        return;
      }

      const rawDeviceName =
        typeof req.body?.deviceName === 'string'
          ? req.body.deviceName.trim()
          : 'Samsung Galaxy J5';
      const deviceName = (rawDeviceName || 'Samsung Galaxy J5').slice(0, 80);

      const codeHash = sha256Hex(normalized);
      const rawCredential = generateRandomToken(32);
      const credentialHash = sha256Hex(rawCredential);
      const newDeviceId = crypto.randomUUID();

      let revokedDeviceIds: string[] = [];

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Canje atómico: UPDATE adquiere bloqueo de fila en PostgreSQL
        const codeUpdate = await client.query<{ owner_id: string }>(
          `UPDATE pairing_codes
           SET used_at = NOW()
           WHERE code_hash = $1
             AND used_at IS NULL
             AND expires_at > NOW()
           RETURNING owner_id`,
          [codeHash]
        );

        const redeemed = codeUpdate.rows[0];
        if (!redeemed) {
          await client.query('ROLLBACK');
          pairingRedeemLimiter.recordFailure(ip);
          res.status(400).json({ error: 'Código de vinculación inválido o expirado.' });
          return;
        }

        // Revocar cualquier J5 anterior del mismo propietario para mantener un único J5 activo
        const oldDevs = await client.query<{ id: string }>(
          `UPDATE devices
           SET revoked_at = NOW()
           WHERE owner_id = $1 AND revoked_at IS NULL
           RETURNING id`,
          [redeemed.owner_id]
        );
        revokedDeviceIds = oldDevs.rows.map((r) => r.id);

        await client.query(
          `INSERT INTO devices (id, owner_id, name, credential_hash)
           VALUES ($1, $2, $3, $4)`,
          [newDeviceId, redeemed.owner_id, deviceName, credentialHash]
        );

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      for (const oldId of revokedDeviceIds) {
        signalingHub.onDeviceRevoked(oldId);
      }

      res.status(201).json({
        deviceId: newDeviceId,
        deviceName,
        credential: rawCredential,
        stunUrl: config.stunUrl
      });
    } catch (err) {
      logger.error('Error canjeando código de vinculación', err);
      res.status(500).json({ error: 'Error interno al vincular el dispositivo.' });
    }
  });

  // GET /api/devices
  router.get('/devices', requireAuth, async (req: Request, res: Response) => {
    try {
      const auth = req.auth!;
      const devResult = await pool.query<{
        id: string;
        name: string;
        paired_at: string;
      }>(
        `SELECT id, name, paired_at
         FROM devices
         WHERE owner_id = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [auth.userId]
      );

      const dev = devResult.rows[0] ?? null;
      const live = signalingHub.getStatusForOwner(auth.userId);

      res.status(200).json({
        device: dev
          ? {
              id: dev.id,
              name: dev.name,
              pairedAt: dev.paired_at,
              connected: live.deviceConnected,
              cameraBackend: live.cameraBackend
            }
          : null
      });
    } catch (err) {
      logger.error('Error consultando dispositivo', err);
      res.status(500).json({ error: 'Error interno del servidor.' });
    }
  });

  // POST /api/devices/:id/revoke
  router.post(
    '/devices/:id/revoke',
    requireAuth,
    requireCsrf,
    async (req: Request, res: Response) => {
      try {
        const auth = req.auth!;
        const deviceId = req.params.id ?? '';
        if (!deviceId) {
          res.status(400).json({ error: 'Identificador de dispositivo requerido.' });
          return;
        }

        const result = await pool.query<{ id: string }>(
          `UPDATE devices
           SET revoked_at = NOW()
           WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL
           RETURNING id`,
          [deviceId, auth.userId]
        );

        if ((result.rowCount ?? result.rows.length) === 0) {
          res.status(404).json({ error: 'Dispositivo activo no encontrado.' });
          return;
        }

        signalingHub.onDeviceRevoked(deviceId);

        res.status(200).json({ ok: true });
      } catch (err) {
        logger.error('Error revocando dispositivo', err);
        res.status(500).json({ error: 'Error interno al revocar el dispositivo.' });
      }
    }
  );

  // Cualquier otra ruta /api/* devuelve 404 JSON (no hay registro público)
  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Ruta API no encontrada.' });
  });

  return router;
}
