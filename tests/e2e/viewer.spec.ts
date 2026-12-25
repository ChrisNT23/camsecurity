import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { WebSocket } from 'ws';
import { createJ5CamServer, type J5CamServerInstance } from '../../server/src/app.js';
import { createFirstOwner } from '../../server/src/cli/create-owner.js';
import { loadConfig } from '../../server/src/config.js';
import type { DbPool } from '../../server/src/db.js';
import { RELAY_HEADER_BYTES } from '../../server/src/signaling.js';
import { createInMemoryPostgresPool } from '../../server/tests/test-db.js';

// Imagen JPEG 1x1 píxel gris 100% estándar y decodificable por cualquier navegador
const VALID_1X1_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
);

function buildDecodableRelayPacket(seq: number): Buffer {
  const packet = Buffer.alloc(RELAY_HEADER_BYTES + VALID_1X1_JPEG.length);
  packet[0] = 0x4a; // 'J'
  packet[1] = 0x35; // '5'
  packet.writeUInt32BE(seq, 2);
  packet.writeUInt16BE(320, 6);
  packet.writeUInt16BE(240, 8);
  packet[10] = 52;
  packet[11] = 0;
  VALID_1X1_JPEG.copy(packet, RELAY_HEADER_BYTES);
  return packet;
}

function waitForJsonWs(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 8000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      reject(new Error('Timeout esperando mensaje WS en J5 simulado'));
    }, timeoutMs);

    const handler = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(msg);
      }
    };

    ws.on('message', handler);
  });
}

test.describe('Visor Web J5Cam (E2E con Playwright)', () => {
  let pool: DbPool;
  let server: J5CamServerInstance;
  let baseUrl: string;
  let wsBaseUrl: string;

  test.beforeEach(async () => {
    pool = await createInMemoryPostgresPool();
    await createFirstOwner(pool, 'propietario', 'ClaveSeguraE2E_2026!');

    const config = loadConfig({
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

  test.afterEach(async () => {
    await server.close();
    await pool.end();
  });

  test('un usuario no autenticado no puede ver el panel ni activar la cámara del J5', async ({
    page
  }) => {
    // Preparar un J5 vinculado y conectado en espera para confirmar que NUNCA recibe start_stream
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: 'propietario', password: 'ClaveSeguraE2E_2026!' })
    });
    const setCookie = loginRes.headers.get('set-cookie')!;
    const sidPart = setCookie.split(';')[0]!;
    const { csrfToken } = (await loginRes.json()) as { csrfToken: string };

    const codeRes = await fetch(`${baseUrl}/api/pairing-codes`, {
      method: 'POST',
      headers: { Cookie: sidPart, Origin: baseUrl, 'X-CSRF-Token': csrfToken }
    });
    const { code } = (await codeRes.json()) as { code: string };

    const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Samsung Galaxy J5' })
    });
    const { credential } = (await pairRes.json()) as { credential: string };

    // Cerrar la sesión administrativa temporal
    await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: sidPart, Origin: baseUrl, 'X-CSRF-Token': csrfToken }
    });

    let cameraActivatedUnauthorized = false;
    const j5Ws = new WebSocket(`${wsBaseUrl}/ws?role=device`, {
      headers: { Authorization: `Bearer ${credential}` }
    });
    await waitForJsonWs(j5Ws, (m) => m.type === 'welcome');
    j5Ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const msg = JSON.parse(data.toString()) as { type?: string };
        if (msg.type === 'start_stream') {
          cameraActivatedUnauthorized = true;
        }
      }
    });

    // Abrir el navegador sin sesión autenticada
    const resp = await page.goto(baseUrl);
    expect(resp?.headers()['permissions-policy']).toContain('camera=()');
    expect(resp?.headers()['permissions-policy']).toContain('microphone=()');

    await expect(page.locator('#login-view')).toBeVisible();
    await expect(page.locator('#dashboard-view')).toBeHidden();

    // Intentar abrir WebSocket desde la página sin sesión y enviar request_stream
    const wsBlocked = await page.evaluate((wsUrl) => {
      return new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`${wsUrl}/ws?role=viewer`);
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: 'request_stream', mode: 'webrtc' }));
          resolve(false);
        };
        ws.onerror = () => resolve(true);
        ws.onclose = () => resolve(true);
      });
    }, wsBaseUrl);

    expect(wsBlocked).toBe(true);
    expect(cameraActivatedUnauthorized).toBe(false);

    j5Ws.close();
  });

  test('flujo completo: login, vinculación J5, directo WebRTC -> confirmación calidad reducida WSS, aviso de fotogramas congelados, revocación y cierre', async ({
    page
  }) => {
    await page.goto(baseUrl);

    // 1. Iniciar sesión desde el visor en español
    await page.fill('#login-username', 'propietario');
    await page.fill('#login-password', 'ClaveSeguraE2E_2026!');
    await page.click('#login-submit');

    await expect(page.locator('#dashboard-view')).toBeVisible();
    await expect(page.locator('#camera-state-badge')).toHaveText('Sin J5 vinculado');

    // Verificar atributos obligatorios de Safari en iPhone: playsinline y muted (sin audio)
    const videoEl = page.locator('#webrtc-video');
    await expect(videoEl).toHaveAttribute('playsinline', '');
    await expect(videoEl).toHaveAttribute('webkit-playsinline', '');
    const isMuted = await videoEl.evaluate((el: HTMLVideoElement) => el.muted);
    expect(isMuted).toBe(true);

    // 2. Generar código de vinculación desde la web y canjearlo como el J5
    await page.click('#btn-generate-code');
    await expect(page.locator('#pairing-code-display')).toBeVisible();
    const pairingCode = (await page.locator('#pairing-code-value').textContent())?.trim() ?? '';
    expect(pairingCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode, deviceName: 'Samsung Galaxy J5 (SM-J500M)' })
    });
    expect(pairRes.status).toBe(201);
    const { credential } = (await pairRes.json()) as { credential: string };

    // Conectar el J5 por WebSocket
    const j5Ws = new WebSocket(`${wsBaseUrl}/ws?role=device`, {
      headers: { Authorization: `Bearer ${credential}` }
    });
    await waitForJsonWs(j5Ws, (m) => m.type === 'welcome');
    j5Ws.send(
      JSON.stringify({
        type: 'device_hello',
        appVersion: '1.0.0',
        sdkInt: 23,
        abi: 'armeabi-v7a',
        cameraBackend: 'camera1'
      })
    );

    await expect(page.locator('#camera-state-badge')).toContainText('J5 disponible');
    await expect(page.locator('#btn-watch-live')).toBeEnabled();

    // 3. Solicitar directo: el visor intenta WebRTC directo primero
    const webrtcStartPromise = waitForJsonWs(j5Ws, (m) => m.type === 'start_stream');
    await page.click('#btn-watch-live');
    const webrtcStart = await webrtcStartPromise;
    expect(webrtcStart.mode).toBe('webrtc');
    expect(webrtcStart.stunUrl).toBe('stun:stun.cloudflare.com:3478');

    // Esperar el timeout real de 12s de WebRTC sin respuesta SDP del J5 -> debe ofrecer «Ver con calidad reducida» SIN activarlo solo
    const stopWebRtcPromise = waitForJsonWs(j5Ws, (m) => m.type === 'stop_stream', 16_000);
    await stopWebRtcPromise;
    await expect(page.locator('#relay-confirm-overlay')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#relay-confirm-overlay')).toContainText('Render');

    // 4. Confirmar explícitamente «Ver con calidad reducida»
    const relayStartPromise = waitForJsonWs(j5Ws, (m) => m.type === 'start_stream');
    await page.click('#btn-confirm-relay');
    const relayStart = await relayStartPromise;
    expect(relayStart.mode).toBe('relay');

    // Enviar fotogramas JPEG binarios reales desde el J5
    j5Ws.send(buildDecodableRelayPacket(1), { binary: true });
    j5Ws.send(buildDecodableRelayPacket(2), { binary: true });

    await expect(page.locator('#relay-canvas')).toBeVisible();
    await expect(page.locator('#camera-state-badge')).toHaveText('En vivo');
    await expect(page.locator('#stream-mode-badge')).toHaveText('Calidad reducida (WSS)');
    await expect(page.locator('#relay-telemetry')).toBeVisible();

    // 5. Dejar de enviar fotogramas (> 3.5 s) -> oculta imagen congelada y muestra aviso en vivo
    await expect(page.locator('#stale-frame-overlay')).toBeVisible({ timeout: 7_000 });
    await expect(page.locator('#relay-canvas')).toBeHidden();
    await expect(page.locator('#camera-state-badge')).toHaveText('Sin fotogramas');

    // 6. Detener transmisión libera la cámara en el J5
    const manualStopPromise = waitForJsonWs(j5Ws, (m) => m.type === 'stop_stream');
    await page.click('#btn-stop-live');
    await manualStopPromise;

    // 7. Revocar el J5 desde el visor web
    const j5RevokedClose = new Promise<number>((resolve) => {
      j5Ws.once('close', (code) => resolve(code));
    });
    page.once('dialog', (dialog) => void dialog.accept());
    await page.click('#btn-revoke-device');
    expect(await j5RevokedClose).toBe(4003);
    await expect(page.locator('#camera-state-badge')).toHaveText('Sin J5 vinculado');

    // 8. Cerrar sesión
    await page.click('#btn-logout');
    await expect(page.locator('#login-view')).toBeVisible();
  });
});
