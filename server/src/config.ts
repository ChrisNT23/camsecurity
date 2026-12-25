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

function cleanEnvValue(raw: string | undefined, stripKeyPrefix?: string): string {
  let val = (raw ?? '').trim();
  if (stripKeyPrefix && val.toUpperCase().startsWith(`${stripKeyPrefix.toUpperCase()}=`)) {
    val = val.slice(stripKeyPrefix.length + 1).trim();
  }
  if (
    (val.startsWith("'") && val.endsWith("'")) ||
    (val.startsWith('"') && val.endsWith('"'))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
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

  const host = cleanEnvValue(env.HOST) || '0.0.0.0';
  const databaseUrl = cleanEnvValue(env.DATABASE_URL, 'DATABASE_URL');
  const rawOrigin = cleanEnvValue(env.APP_ORIGIN, 'APP_ORIGIN').replace(/\/+$/, '');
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
