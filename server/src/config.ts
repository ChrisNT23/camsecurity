export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  isProduction: boolean;
  host: string;
  port: number;
  databaseUrl: string;
  appOrigin: string | null;
  stunUrl: string;
  sessionTtlMs: number;
  pairingCodeTtlMs: number;
  cookieName: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawEnv = env.NODE_ENV ?? 'development';
  const nodeEnv: AppConfig['nodeEnv'] =
    rawEnv === 'production' ? 'production' : rawEnv === 'test' ? 'test' : 'development';
  const isProduction = nodeEnv === 'production';

  const port = Number.parseInt(env.PORT ?? '3000', 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    throw new Error('PORT inválido en variables de entorno.');
  }

  const host = (env.HOST ?? '0.0.0.0').trim() || '0.0.0.0';
  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  const rawOrigin = (env.APP_ORIGIN ?? '').trim().replace(/\/+$/, '');
  const appOrigin = rawOrigin.length > 0 ? rawOrigin : null;

  if (isProduction && appOrigin && /localhost|127\.0\.0\.1/i.test(appOrigin)) {
    throw new Error('APP_ORIGIN no puede apuntar a localhost en producción.');
  }

  const stunUrl = (env.STUN_URL ?? 'stun:stun.cloudflare.com:3478').trim();

  return {
    nodeEnv,
    isProduction,
    host,
    port,
    databaseUrl,
    appOrigin,
    stunUrl,
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000, // 7 días
    pairingCodeTtlMs: 10 * 60 * 1000, // 10 minutos
    cookieName: isProduction ? '__Host-j5cam_sid' : 'j5cam_sid'
  };
}
