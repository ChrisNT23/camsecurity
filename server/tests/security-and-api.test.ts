import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJ5CamServer, type J5CamServerInstance } from '../src/app.js';
import { createFirstOwner } from '../src/cli/create-owner.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import type { DbPool } from '../src/db.js';
import { RELAY_HEADER_BYTES } from '../src/signaling.js';
import { createInMemoryPostgresPool } from './test-db.js';

function extractCookieValue(setCookieHeader: string | string[] | undefined, cookieName: string): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const item of list) {
    if (item.startsWith(`${cookieName}=`)) {
      const firstPart = item.split(';')[0]!;
      return firstPart.slice(cookieName.length + 1);
    }
  }
  return null;
}

function waitForWsMessage(ws: WebSocket, predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timeout esperando mensaje WebSocket'));
    }, timeoutMs);

    const onMsg = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    };

    ws.on('message', onMsg);
  });
}

function buildValidRelayJpegPacket(seq: number, extraPayloadBytes = 64): Buffer {
  // Mínimo JPEG válido SOI (FF D8) ... EOI (FF D9)
  const jpegBody = Buffer.alloc(4 + extraPayloadBytes, 0xaa);
  jpegBody[0] = 0xff;
  jpegBody[1] = 0xd8;
  jpegBody[jpegBody.length - 2] = 0xff;
  jpegBody[jpegBody.length - 1] = 0xd9;

  const packet = Buffer.alloc(RELAY_HEADER_BYTES + jpegBody.length);
  packet[0] = 0x4a; // 'J'
  packet[1] = 0x35; // '5'
  packet.writeUInt32BE(seq, 2);
  packet.writeUInt16BE(320, 6);
  packet.writeUInt16BE(240, 8);
  packet[10] = 50;
  packet[11] = 0;
  jpegBody.copy(packet, RELAY_HEADER_BYTES);
  return packet;
}

describe('J5Cam Backend: Autenticación, Vinculación, Seguridad y Señalización WSS', () => {
  let pool: DbPool;
  let server: J5CamServerInstance;
  let baseUrl: string;
  let wsBaseUrl: string;
  let config: AppConfig;

  beforeEach(async () => {
    pool = await createInMemoryPostgresPool();
    config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test?sslmode=disable'
    });

    server = createJ5CamServer(pool, config);
    await new Promise<void>((resolve) => {
      server.httpServer.listen(0, '127.0.0.1', () => resolve());
    });

    const port = (server.httpServer.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
    config.appOrigin = baseUrl;
  });

  afterEach(async () => {
    await server.close();
    await pool.end();
  });

  it('crea únicamente una cuenta de propietario con hash scrypt y rechaza registro público o segundo propietario', async () => {
    await expect(createFirstOwner(pool, 'propietario', 'admin12345')).rejects.toThrow();
    await expect(createFirstOwner(pool, 'propietario', 'corta')).rejects.toThrow();

    const created = await createFirstOwner(pool, 'propietario', 'ClaveSeguraJ5_2026!');
    expect(created.username).toBe('propietario');

    // Verificar que el hash guardado en PostgreSQL usa scrypt con sal y nunca texto plano
    const row = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [created.id]
    );
    expect(row.rows[0]?.password_hash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(row.rows[0]?.password_hash).not.toContain('ClaveSeguraJ5_2026!');

    // Impedir un segundo propietario
    await expect(createFirstOwner(pool, 'otro', 'OtraClaveSegura_2026!')).rejects.toThrow(
      /únicamente un propietario/i
    );

    // Confirmar que no existe ruta de registro público
    const regResp = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'hacker', password: 'PasswordLarga123!' })
    });
    expect(regResp.status).toBe(404);
  });

  it('devuelve errores idénticos de login sin revelar si el usuario existe y limita intentos fallidos', async () => {
    await createFirstOwner(pool, 'chris', 'MiClavePrivada_J5Cam!');

    const resUnknown = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'noexiste', password: 'PasswordIncorrecta123!' })
    });
    const bodyUnknown = (await resUnknown.json()) as { error: string };

    const resWrongPass = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'chris', password: 'PasswordIncorrecta123!' })
    });
    const bodyWrongPass = (await resWrongPass.json()) as { error: string };

    expect(resUnknown.status).toBe(401);
    expect(resWrongPass.status).toBe(401);
    expect(bodyUnknown.error).toBe(bodyWrongPass.error);

    // Agotar límite de intentos para la cuenta (5 intentos por ventana)
    for (let i = 0; i < 4; i++) {
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ username: 'chris', password: 'PasswordIncorrecta123!' })
      });
    }

    const blocked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'chris', password: 'MiClavePrivada_J5Cam!' })
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
  });

  it('protege mutaciones con CSRF, gestiona cambio de contraseña y revoca sesiones', async () => {
    await createFirstOwner(pool, 'chris', 'ClaveInicial_J5Cam99!');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'chris', password: 'ClaveInicial_J5Cam99!' })
    });
    expect(loginRes.status).toBe(200);

    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    const sid = extractCookieValue(setCookie, config.cookieName)!;
    const cookieHeader = `${config.cookieName}=${sid}`;
    const loginData = (await loginRes.json()) as { csrfToken: string };

    // Intento sin token CSRF debe fallar con 403
    const noCsrfRes = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, Origin: baseUrl }
    });
    expect(noCsrfRes.status).toBe(403);

    // Intento con Origin cruzado malicioso debe fallar con 403
    const badOriginRes = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: 'https://sitio-malicioso.example',
        'X-CSRF-Token': loginData.csrfToken
      }
    });
    expect(badOriginRes.status).toBe(403);

    // Cambio de contraseña válido revoca la sesión anterior y rota la cookie
    const pwdRes = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        Origin: baseUrl,
        'X-CSRF-Token': loginData.csrfToken
      },
      body: JSON.stringify({
        currentPassword: 'ClaveInicial_J5Cam99!',
        newPassword: 'NuevaClaveRotada_2026!'
      })
    });
    expect(pwdRes.status).toBe(200);
    const newSid = extractCookieValue(pwdRes.headers.get('set-cookie') ?? undefined, config.cookieName)!;
    const pwdBody = (await pwdRes.json()) as { csrfToken: string };

    // La cookie vieja debe quedar revocada (401)
    const oldMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookieHeader }
    });
    expect(oldMe.status).toBe(401);

    // La nueva sesión funciona y permite cerrar sesión
    const newCookieHeader = `${config.cookieName}=${newSid}`;
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: newCookieHeader,
        Origin: baseUrl,
        'X-CSRF-Token': pwdBody.csrfToken
      }
    });
    expect(logoutRes.status).toBe(200);

    const afterLogoutMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: newCookieHeader }
    });
    expect(afterLogoutMe.status).toBe(401);
  });

  it('valida vinculación atómica de un solo uso, expiración y no reutilización de códigos', async () => {
    await createFirstOwner(pool, 'chris', 'ClaveVinculacion_2026!');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'chris', password: 'ClaveVinculacion_2026!' })
    });
    const sid = extractCookieValue(loginRes.headers.get('set-cookie') ?? undefined, config.cookieName)!;
    const cookieHeader = `${config.cookieName}=${sid}`;
    const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

    // 1. Generar código y verificar que no se guarda en claro en PostgreSQL
    const codeRes = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: baseUrl,
        'X-CSRF-Token': csrfToken
      }
    });
    expect(codeRes.status).toBe(201);
    const { code } = (await codeRes.json()) as { code: string };
    const normalized = code.replace('-', '');

    const rawDbCodes = await pool.query<{ code_hash: string }>('SELECT code_hash FROM pairing_codes');
    expect(rawDbCodes.rows[0]?.code_hash).not.toBe(code);
    expect(rawDbCodes.rows[0]?.code_hash).not.toBe(normalized);
    expect(rawDbCodes.rows[0]?.code_hash).toHaveLength(64);

    // 2. Canje concurrente atómico: dos peticiones simultáneas con el mismo código -> solo 1 gana
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, deviceName: 'Galaxy J5 A' })
      }),
      fetch(`${baseUrl}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, deviceName: 'Galaxy J5 B' })
      })
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);

    // 3. Reutilización posterior del código ya canjeado debe fallar
    const reuseRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Galaxy J5 Reuso' })
    });
    expect(reuseRes.status).toBe(400);

    // 4. Expiración: generar un nuevo código, forzar expires_at en el pasado y comprobar rechazo
    const codeRes2 = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: baseUrl,
        'X-CSRF-Token': csrfToken
      }
    });
    const { code: expiredCode } = (await codeRes2.json()) as { code: string };
    await pool.query("UPDATE pairing_codes SET expires_at = NOW() - INTERVAL '1 minute' WHERE used_at IS NULL");

    const expiredAttempt = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: expiredCode })
    });
    expect(expiredAttempt.status).toBe(400);
  });

  it('impide acceso WS no autenticado, limita a 1 visor simultáneo, exige confirmación para WSS relay e interrumpe el directo al revocar', async () => {
    await createFirstOwner(pool, 'chris', 'ClaveDirecto_J5Cam2026!');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'chris', password: 'ClaveDirecto_J5Cam2026!' })
    });
    const sid = extractCookieValue(loginRes.headers.get('set-cookie') ?? undefined, config.cookieName)!;
    const cookieHeader = `${config.cookieName}=${sid}`;
    const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

    // Vincular J5
    const codeRes = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, Origin: baseUrl, 'X-CSRF-Token': csrfToken }
    });
    const { code } = (await codeRes.json()) as { code: string };
    const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Samsung SM-J500M' })
    });
    const paired = (await pairRes.json()) as { deviceId: string; credential: string };

    // 1. Un cliente no autenticado no puede abrir WS ni activar cámara
    await expect(
      new Promise<void>((resolve, reject) => {
        const unauthWs = new WebSocket(`${wsBaseUrl}/ws?role=viewer`, {
          headers: { Origin: baseUrl }
        });
        unauthWs.on('open', () => {
          unauthWs.close();
          resolve();
        });
        unauthWs.on('unexpected-response', (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        unauthWs.on('error', reject);
      })
    ).rejects.toThrow(/401/);

    // 2. Conectar J5 autenticado
    const deviceWs = new WebSocket(`${wsBaseUrl}/ws?role=device`, {
      headers: { Authorization: `Bearer ${paired.credential}` }
    });
    const devWelcome = await waitForWsMessage(deviceWs, (m) => m.type === 'welcome');
    expect(devWelcome.role).toBe('device');

    // 3. Conectar Visor 1 autenticado
    const viewerWs = new WebSocket(`${wsBaseUrl}/ws?role=viewer`, {
      headers: { Cookie: cookieHeader, Origin: baseUrl }
    });
    const viewerWelcome = await waitForWsMessage(viewerWs, (m) => m.type === 'welcome');
    expect(viewerWelcome.deviceConnected).toBe(true);

    // 4. Segundo visor simultáneo es rechazado con código 4009 (VIEWER_BUSY)
    const secondViewerCloseCode = await new Promise<number>((resolve) => {
      const viewer2 = new WebSocket(`${wsBaseUrl}/ws?role=viewer`, {
        headers: { Cookie: cookieHeader, Origin: baseUrl }
      });
      viewer2.on('close', (closeCode) => resolve(closeCode));
    });
    expect(secondViewerCloseCode).toBe(4009);

    // 5. Intentar modo relay sin confirmación explícita es rechazado y NO abre cámara en el J5
    const unconfirmedErrPromise = waitForWsMessage(viewerWs, (m) => m.type === 'error');
    viewerWs.send(JSON.stringify({ type: 'request_stream', mode: 'relay' }));
    const unconfirmedErr = await unconfirmedErrPromise;
    expect(unconfirmedErr.code).toBe('RELAY_CONFIRMATION_REQUIRED');

    // 6. Activar modo relay con confirmación explícita y transmitir fotograma JPEG binario
    const j5StartPromise = waitForWsMessage(deviceWs, (m) => m.type === 'start_stream');
    viewerWs.send(
      JSON.stringify({
        type: 'request_stream',
        mode: 'relay',
        confirmedQuotaWarning: true
      })
    );
    const j5Start = await j5StartPromise;
    expect(j5Start.mode).toBe('relay');

    const binaryReceivedPromise = new Promise<Buffer>((resolve) => {
      viewerWs.once('message', (data, isBinary) => {
        if (isBinary) {
          resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        }
      });
    });

    const sampleFrame = buildValidRelayJpegPacket(1, 120);
    deviceWs.send(sampleFrame, { binary: true });
    const relayedFrame = await binaryReceivedPromise;
    expect(relayedFrame.equals(sampleFrame)).toBe(true);

    // 7. Revocar el J5 interrumpe inmediatamente el directo activo y cierra el socket del J5 con 4003
    const viewerStoppedPromise = waitForWsMessage(viewerWs, (m) => m.type === 'stream_stopped');
    const deviceClosedPromise = new Promise<number>((resolve) => {
      deviceWs.once('close', (closeCode) => resolve(closeCode));
    });

    const revokeRes = await fetch(`${baseUrl}/api/devices/${paired.deviceId}/revoke`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: baseUrl,
        'X-CSRF-Token': csrfToken
      }
    });
    expect(revokeRes.status).toBe(200);

    await viewerStoppedPromise;
    const devCloseCode = await deviceClosedPromise;
    expect(devCloseCode).toBe(4003);

    // Reconexión con credencial revocada debe fallar con 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const revokedWs = new WebSocket(`${wsBaseUrl}/ws?role=device`, {
          headers: { Authorization: `Bearer ${paired.credential}` }
        });
        revokedWs.on('open', () => resolve());
        revokedWs.on('unexpected-response', (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
      })
    ).rejects.toThrow(/401/);

    viewerWs.close();
  });
});
