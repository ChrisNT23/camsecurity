import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import type { AppConfig } from './config.js';
import type { DbPool } from './db.js';
import { createApiRouter } from './routes.js';
import { SignalingHub } from './signaling.js';

export interface J5CamServerInstance {
  app: Express;
  httpServer: http.Server;
  signalingHub: SignalingHub;
  close: () => Promise<void>;
}

export function getWebDistDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  return path.resolve(currentDir, '..', '..', 'web', 'dist');
}

export function createJ5CamServer(
  pool: DbPool,
  config: AppConfig,
  webDistDir: string = getWebDistDir()
): J5CamServerInstance {
  const app = express();
  app.disable('x-powered-by');

  // Render termina HTTPS en un proxy inverso delante del contenedor Node
  app.set('trust proxy', 1);

  // Encabezados de seguridad estrictos (impide acceso a cámara/micrófono del visor web)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=()'
    );
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    if (config.isProduction) {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains'
      );
    }
    next();
  });

  app.use(express.json({ limit: '32kb' }));

  // Health Check para Render (/health) - ligero para no despertar Neon innecesariamente 24/7
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'j5cam',
      uptimeSec: Math.floor(process.uptime())
    });
  });

  const signalingHub = new SignalingHub(pool, config);
  app.use('/api', createApiRouter(pool, config, signalingHub));

  // Servir visor web compilado desde el mismo servidor HTTP y dominio
  if (fs.existsSync(webDistDir)) {
    app.use(
      express.static(webDistDir, {
        index: false,
        maxAge: config.isProduction ? '1h' : 0
      })
    );

    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        next();
        return;
      }
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .status(200)
        .type('text/plain; charset=utf-8')
        .send('J5Cam API activa. Ejecuta "npm run build" para servir el visor web.');
    });
  }

  const httpServer = http.createServer(app);
  signalingHub.attach(httpServer);

  const close = async (): Promise<void> => {
    signalingHub.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
  };

  return {
    app,
    httpServer,
    signalingHub,
    close
  };
}
