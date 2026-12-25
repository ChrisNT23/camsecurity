import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { AppConfig } from './config.js';
import { parseCookieHeader } from './cookies.js';
import type { DbPool } from './db.js';
import { logger } from './logger.js';
import { sha256Hex } from './security.js';

// Límite estricto de 500 kbps = 62,500 bytes/segundo para modo calidad reducida
export const MAX_RELAY_BITRATE_BPS = 500_000;
export const MAX_RELAY_BYTES_PER_SECOND = MAX_RELAY_BITRATE_BPS / 8; // 62,500 B/s
export const MAX_RELAY_FRAME_BYTES = 65_536; // 64 KB máx por fotograma 320x240
export const MAX_VIEWER_BUFFERED_BYTES = 65_536; // Descartar si el visor acumula >64 KB
export const RELAY_HEADER_BYTES = 12;

interface ViewerConnection {
  ws: WebSocket;
  userId: string;
  username: string;
  sessionHash: string;
  isAlive: boolean;
  lastActivityAt: number;
}

interface DeviceConnection {
  ws: WebSocket;
  deviceId: string;
  ownerId: string;
  deviceName: string;
  cameraBackend: string | null;
  sdkInt: number | null;
  abi: string | null;
  isAlive: boolean;
  lastActivityAt: number;
}

interface ActiveStream {
  streamId: string;
  mode: 'webrtc' | 'relay';
  startedAt: number;
  bytesRelayedTotal: number;
  framesRelayedTotal: number;
  framesDroppedTotal: number;
  windowStartedAt: number;
  windowBytes: number;
  windowFrames: number;
  lastStatsSentAt: number;
}

export function isOriginAllowed(
  req: IncomingMessage,
  config: AppConfig
): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    return false;
  }
  const normalizedOrigin = origin.trim().replace(/\/+$/, '').toLowerCase();

  if (config.appOrigin) {
    return normalizedOrigin === config.appOrigin.toLowerCase();
  }

  const host = req.headers.host;
  if (!host) {
    return false;
  }
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  const expectedProto =
    config.isProduction || forwardedProto === 'https' ? 'https' : 'http';

  if (normalizedOrigin === `${expectedProto}://${host.toLowerCase()}`) {
    return true;
  }

  // En desarrollo local permitir Vite dev server (localhost:5173) si no es producción
  if (
    !config.isProduction &&
    (normalizedOrigin === 'http://localhost:5173' ||
      normalizedOrigin === 'http://127.0.0.1:5173' ||
      normalizedOrigin === `http://${host.toLowerCase()}`)
  ) {
    return true;
  }

  return false;
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  const statusText =
    statusCode === 401
      ? 'Unauthorized'
      : statusCode === 403
        ? 'Forbidden'
        : 'Bad Request';
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        'Connection: close\r\n\r\n' +
        message
    );
  } catch {
    // Ignorar errores de escritura en sockets cerrados
  } finally {
    socket.destroy();
  }
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export class SignalingHub {
  private readonly wss: WebSocketServer;
  private activeViewer: ViewerConnection | null = null;
  private activeDevice: DeviceConnection | null = null;
  private activeStream: ActiveStream | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pool: DbPool,
    private readonly config: AppConfig
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_RELAY_FRAME_BYTES + 4096
    });
  }

  public attach(server: HttpServer): void {
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });

    this.heartbeatTimer = setInterval(() => {
      this.checkHeartbeats();
    }, 20_000);
    this.heartbeatTimer.unref?.();
  }

  public close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopActiveStream('Servidor detenido', false);
    this.activeViewer = null;
    this.activeDevice = null;
    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignorar
      }
    }
    this.wss.close();
  }

  public getStatusForOwner(ownerId: string): {
    deviceConnected: boolean;
    deviceName: string | null;
    cameraBackend: string | null;
    streaming: boolean;
    streamMode: 'webrtc' | 'relay' | null;
    viewerConnected: boolean;
  } {
    const dev =
      this.activeDevice &&
      this.activeDevice.ownerId === ownerId &&
      this.activeDevice.ws.readyState === WebSocket.OPEN
        ? this.activeDevice
        : null;

    return {
      deviceConnected: Boolean(dev),
      deviceName: dev?.deviceName ?? null,
      cameraBackend: dev?.cameraBackend ?? null,
      streaming: Boolean(this.activeStream),
      streamMode: this.activeStream?.mode ?? null,
      viewerConnected: Boolean(
        this.activeViewer &&
          this.activeViewer.userId === ownerId &&
          this.activeViewer.ws.readyState === WebSocket.OPEN
      )
    };
  }

  public onSessionRevoked(sessionHash: string): void {
    if (this.activeViewer && this.activeViewer.sessionHash === sessionHash) {
      this.stopActiveStream('Sesión cerrada');
      const viewerWs = this.activeViewer.ws;
      this.activeViewer = null;
      sendJson(viewerWs, {
        type: 'error',
        code: 'SESSION_REVOKED',
        message: 'Tu sesión ha sido cerrada.'
      });
      viewerWs.close(4001, 'SESSION_REVOKED');
    }
  }

  public onAllUserSessionsRevoked(userId: string): void {
    if (this.activeViewer && this.activeViewer.userId === userId) {
      this.stopActiveStream('Sesiones revocadas');
      const viewerWs = this.activeViewer.ws;
      this.activeViewer = null;
      sendJson(viewerWs, {
        type: 'error',
        code: 'SESSION_REVOKED',
        message: 'Todas las sesiones fueron revocadas.'
      });
      viewerWs.close(4001, 'SESSION_REVOKED');
    }
  }

  public onDeviceRevoked(deviceId: string): void {
    if (this.activeDevice && this.activeDevice.deviceId === deviceId) {
      this.stopActiveStream('El dispositivo J5 fue revocado');
      const devWs = this.activeDevice.ws;
      this.activeDevice = null;
      sendJson(devWs, {
        type: 'revoked',
        reason: 'Credencial revocada por el propietario.'
      });
      devWs.close(4003, 'DEVICE_REVOKED');

      if (this.activeViewer) {
        sendJson(this.activeViewer.ws, {
          type: 'device_status',
          connected: false,
          deviceName: null,
          reason: 'Dispositivo revocado'
        });
      }
    }
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    try {
      const host = req.headers.host ?? 'localhost';
      const url = new URL(req.url ?? '/', `http://${host}`);

      if (url.pathname !== '/ws') {
        rejectUpgrade(socket, 404, 'Ruta WebSocket no encontrada');
        return;
      }

      const role = url.searchParams.get('role');
      if (role === 'viewer') {
        await this.upgradeViewer(req, socket, head);
      } else if (role === 'device') {
        await this.upgradeDevice(req, socket, head);
      } else {
        rejectUpgrade(socket, 400, 'Rol WebSocket inválido');
      }
    } catch (err) {
      logger.error('Error durante upgrade de WebSocket', err);
      rejectUpgrade(socket, 500, 'Error interno');
    }
  }

  private async upgradeViewer(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    if (!isOriginAllowed(req, this.config)) {
      rejectUpgrade(socket, 403, 'Origen no autorizado');
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const rawSession = cookies[this.config.cookieName];
    if (!rawSession) {
      rejectUpgrade(socket, 401, 'Autenticación requerida');
      return;
    }

    const sessionHash = sha256Hex(rawSession);
    const res = await this.pool.query<{
      user_id: string;
      username: string;
    }>(
      `SELECT s.user_id, u.username
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.session_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > NOW()`,
      [sessionHash]
    );

    const row = res.rows[0];
    if (!row) {
      rejectUpgrade(socket, 401, 'Sesión inválida o expirada');
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      // Garantizar un único espectador simultáneo
      if (
        this.activeViewer &&
        this.activeViewer.ws.readyState === WebSocket.OPEN
      ) {
        sendJson(ws, {
          type: 'error',
          code: 'VIEWER_BUSY',
          message:
            'Ya hay un espectador conectado simultáneamente. Cierra la otra pestaña o sesión activa.'
        });
        ws.close(4009, 'VIEWER_BUSY');
        return;
      }

      const viewer: ViewerConnection = {
        ws,
        userId: row.user_id,
        username: row.username,
        sessionHash,
        isAlive: true,
        lastActivityAt: Date.now()
      };
      this.activeViewer = viewer;

      this.setupViewerHandlers(viewer);
    });
  }

  private async upgradeDevice(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    // Si el cliente envía Origin (p.ej. intento malicioso desde un navegador), validarlo estrictamente
    if (req.headers.origin && !isOriginAllowed(req, this.config)) {
      rejectUpgrade(socket, 403, 'Origen no autorizado');
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      rejectUpgrade(socket, 401, 'Credencial de dispositivo requerida');
      return;
    }

    const rawCredential = authHeader.slice('Bearer '.length).trim();
    if (rawCredential.length < 16) {
      rejectUpgrade(socket, 401, 'Credencial de dispositivo inválida');
      return;
    }

    const credentialHash = sha256Hex(rawCredential);
    const res = await this.pool.query<{
      id: string;
      owner_id: string;
      name: string;
    }>(
      `SELECT id, owner_id, name
       FROM devices
       WHERE credential_hash = $1
         AND revoked_at IS NULL`,
      [credentialHash]
    );

    const row = res.rows[0];
    if (!row) {
      rejectUpgrade(socket, 401, 'Credencial revocada o inválida');
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      // Si el mismo J5 se reconecta tras corte de Wi-Fi antes del timeout TCP, cerrar socket huérfano
      if (this.activeDevice) {
        if (this.activeDevice.deviceId !== row.id) {
          sendJson(ws, {
            type: 'error',
            code: 'DEVICE_BUSY',
            message: 'Ya existe otro dispositivo activo vinculado.'
          });
          ws.close(4009, 'DEVICE_BUSY');
          return;
        }
        const staleWs = this.activeDevice.ws;
        this.stopActiveStream('Reconexión del dispositivo J5');
        this.activeDevice = null;
        try {
          staleWs.close(4000, 'REPLACED_BY_RECONNECT');
        } catch {
          // Ignorar
        }
      }

      const device: DeviceConnection = {
        ws,
        deviceId: row.id,
        ownerId: row.owner_id,
        deviceName: row.name,
        cameraBackend: null,
        sdkInt: null,
        abi: null,
        isAlive: true,
        lastActivityAt: Date.now()
      };
      this.activeDevice = device;

      this.setupDeviceHandlers(device);
    });
  }

  private setupViewerHandlers(viewer: ViewerConnection): void {
    const devConnected = Boolean(
      this.activeDevice &&
        this.activeDevice.ownerId === viewer.userId &&
        this.activeDevice.ws.readyState === WebSocket.OPEN
    );

    sendJson(viewer.ws, {
      type: 'welcome',
      role: 'viewer',
      stunUrl: this.config.stunUrl,
      deviceConnected: devConnected,
      deviceName: devConnected ? this.activeDevice?.deviceName ?? null : null,
      cameraBackend: devConnected ? this.activeDevice?.cameraBackend ?? null : null,
      streamState: this.activeStream ? this.activeStream.mode : 'idle'
    });

    viewer.ws.on('pong', () => {
      viewer.isAlive = true;
      viewer.lastActivityAt = Date.now();
    });

    viewer.ws.on('message', (data, isBinary) => {
      if (this.activeViewer !== viewer) {
        return;
      }
      viewer.isAlive = true;
      viewer.lastActivityAt = Date.now();

      if (isBinary) {
        // El visor nunca está autorizado a enviar tramas binarias
        sendJson(viewer.ws, {
          type: 'error',
          code: 'FORBIDDEN_BINARY',
          message: 'El visor no puede transmitir datos binarios.'
        });
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        sendJson(viewer.ws, {
          type: 'error',
          code: 'INVALID_JSON',
          message: 'Mensaje JSON inválido.'
        });
        return;
      }

      this.handleViewerMessage(viewer, msg);
    });

    viewer.ws.on('close', () => {
      if (this.activeViewer === viewer) {
        this.activeViewer = null;
        this.stopActiveStream('El visor se desconectó');
      }
    });

    viewer.ws.on('error', (err) => {
      logger.warn('Error en WebSocket del visor', { error: String(err) });
    });
  }

  private setupDeviceHandlers(device: DeviceConnection): void {
    sendJson(device.ws, {
      type: 'welcome',
      role: 'device',
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      stunUrl: this.config.stunUrl
    });

    if (this.activeViewer && this.activeViewer.userId === device.ownerId) {
      sendJson(this.activeViewer.ws, {
        type: 'device_status',
        connected: true,
        deviceName: device.deviceName,
        cameraBackend: device.cameraBackend
      });
    }

    device.ws.on('pong', () => {
      device.isAlive = true;
      device.lastActivityAt = Date.now();
    });

    device.ws.on('message', (data, isBinary) => {
      if (this.activeDevice !== device) {
        return;
      }
      device.isAlive = true;
      device.lastActivityAt = Date.now();

      if (isBinary) {
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        this.handleDeviceBinaryFrame(device, buf);
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      this.handleDeviceMessage(device, msg);
    });

    device.ws.on('close', () => {
      if (this.activeDevice === device) {
        this.activeDevice = null;
        const hadStream = Boolean(this.activeStream);
        this.activeStream = null;
        if (this.activeViewer && this.activeViewer.userId === device.ownerId) {
          if (hadStream) {
            sendJson(this.activeViewer.ws, {
              type: 'stream_stopped',
              reason: 'Se perdió la conexión con el Samsung Galaxy J5.'
            });
          }
          sendJson(this.activeViewer.ws, {
            type: 'device_status',
            connected: false,
            deviceName: device.deviceName,
            reason: 'El J5 se desconectó'
          });
        }
      }
    });

    device.ws.on('error', (err) => {
      logger.warn('Error en WebSocket del J5', { error: String(err) });
    });
  }

  private handleViewerMessage(
    viewer: ViewerConnection,
    msg: Record<string, unknown>
  ): void {
    const type = msg.type;
    if (type === 'ping') {
      sendJson(viewer.ws, { type: 'pong', ts: msg.ts ?? Date.now() });
      return;
    }

    if (type === 'request_stream') {
      const mode = msg.mode === 'relay' ? 'relay' : 'webrtc';

      if (mode === 'relay' && msg.confirmedQuotaWarning !== true) {
        sendJson(viewer.ws, {
          type: 'error',
          code: 'RELAY_CONFIRMATION_REQUIRED',
          message:
            'Debes confirmar explícitamente el modo de calidad reducida (usa ancho de banda de Render).'
        });
        return;
      }

      if (
        !this.activeDevice ||
        this.activeDevice.ownerId !== viewer.userId ||
        this.activeDevice.ws.readyState !== WebSocket.OPEN
      ) {
        sendJson(viewer.ws, {
          type: 'error',
          code: 'DEVICE_OFFLINE',
          message: 'El Samsung Galaxy J5 no está disponible en este momento.'
        });
        return;
      }

      // Detener transmisión previa si se está cambiando de WebRTC a respaldo WSS
      if (this.activeStream) {
        this.stopActiveStream('Cambiando modo de transmisión', false);
      }

      const streamId = crypto.randomUUID();
      const now = Date.now();
      this.activeStream = {
        streamId,
        mode,
        startedAt: now,
        bytesRelayedTotal: 0,
        framesRelayedTotal: 0,
        framesDroppedTotal: 0,
        windowStartedAt: now,
        windowBytes: 0,
        windowFrames: 0,
        lastStatsSentAt: now
      };

      sendJson(viewer.ws, {
        type: 'stream_starting',
        streamId,
        mode,
        stunUrl: this.config.stunUrl
      });

      sendJson(this.activeDevice.ws, {
        type: 'start_stream',
        streamId,
        mode,
        stunUrl: this.config.stunUrl
      });
      return;
    }

    if (type === 'stop_stream') {
      this.stopActiveStream('Detenido por el propietario');
      return;
    }

    if (type === 'webrtc_answer') {
      if (
        !this.activeStream ||
        this.activeStream.mode !== 'webrtc' ||
        msg.streamId !== this.activeStream.streamId ||
        typeof msg.sdp !== 'string' ||
        !this.activeDevice
      ) {
        return;
      }
      sendJson(this.activeDevice.ws, {
        type: 'webrtc_answer',
        streamId: this.activeStream.streamId,
        sdp: msg.sdp
      });
      return;
    }

    if (type === 'webrtc_ice') {
      if (
        !this.activeStream ||
        this.activeStream.mode !== 'webrtc' ||
        msg.streamId !== this.activeStream.streamId ||
        typeof msg.candidate !== 'string' ||
        !this.activeDevice
      ) {
        return;
      }
      sendJson(this.activeDevice.ws, {
        type: 'webrtc_ice',
        streamId: this.activeStream.streamId,
        candidate: msg.candidate,
        sdpMid: typeof msg.sdpMid === 'string' ? msg.sdpMid : null,
        sdpMLineIndex:
          typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : null
      });
      return;
    }
  }

  private handleDeviceMessage(
    device: DeviceConnection,
    msg: Record<string, unknown>
  ): void {
    const type = msg.type;
    if (type === 'ping') {
      sendJson(device.ws, { type: 'pong', ts: msg.ts ?? Date.now() });
      return;
    }

    if (type === 'device_hello') {
      device.cameraBackend =
        typeof msg.cameraBackend === 'string' ? msg.cameraBackend.slice(0, 32) : null;
      device.sdkInt = typeof msg.sdkInt === 'number' ? msg.sdkInt : null;
      device.abi = typeof msg.abi === 'string' ? msg.abi.slice(0, 32) : null;

      if (this.activeViewer && this.activeViewer.userId === device.ownerId) {
        sendJson(this.activeViewer.ws, {
          type: 'device_status',
          connected: true,
          deviceName: device.deviceName,
          cameraBackend: device.cameraBackend
        });
      }
      return;
    }

    if (type === 'webrtc_offer') {
      if (
        !this.activeStream ||
        this.activeStream.mode !== 'webrtc' ||
        msg.streamId !== this.activeStream.streamId ||
        typeof msg.sdp !== 'string' ||
        !this.activeViewer ||
        this.activeViewer.userId !== device.ownerId
      ) {
        return;
      }
      sendJson(this.activeViewer.ws, {
        type: 'webrtc_offer',
        streamId: this.activeStream.streamId,
        sdp: msg.sdp
      });
      return;
    }

    if (type === 'webrtc_ice') {
      if (
        !this.activeStream ||
        this.activeStream.mode !== 'webrtc' ||
        msg.streamId !== this.activeStream.streamId ||
        typeof msg.candidate !== 'string' ||
        !this.activeViewer ||
        this.activeViewer.userId !== device.ownerId
      ) {
        return;
      }
      sendJson(this.activeViewer.ws, {
        type: 'webrtc_ice',
        streamId: this.activeStream.streamId,
        candidate: msg.candidate,
        sdpMid: typeof msg.sdpMid === 'string' ? msg.sdpMid : null,
        sdpMLineIndex:
          typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : null
      });
      return;
    }

    if (type === 'stream_error') {
      if (!this.activeStream || msg.streamId !== this.activeStream.streamId) {
        return;
      }
      const errMessage =
        typeof msg.message === 'string'
          ? msg.message.slice(0, 200)
          : 'Error al abrir la cámara en el J5.';
      this.stopActiveStream(errMessage);
      return;
    }
  }

  private handleDeviceBinaryFrame(device: DeviceConnection, frame: Buffer): void {
    // No aceptar ni procesar imágenes si no hay una sesión activa autorizada en modo relay
    if (
      !this.activeStream ||
      this.activeStream.mode !== 'relay' ||
      !this.activeViewer ||
      this.activeViewer.userId !== device.ownerId ||
      this.activeViewer.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    // Validar cabecera binaria J5 (12 bytes) + firma SOI JPEG (0xFF 0xD8) y tamaño máximo
    if (
      frame.length < RELAY_HEADER_BYTES + 4 ||
      frame.length > MAX_RELAY_FRAME_BYTES ||
      frame[0] !== 0x4a || // 'J'
      frame[1] !== 0x35 || // '5'
      frame[RELAY_HEADER_BYTES] !== 0xff ||
      frame[RELAY_HEADER_BYTES + 1] !== 0xd8
    ) {
      return;
    }

    const stream = this.activeStream;
    const now = Date.now();

    if (now - stream.windowStartedAt >= 1000) {
      stream.windowStartedAt = now;
      stream.windowBytes = 0;
      stream.windowFrames = 0;
    }

    // Descartar fotogramas si supera los 500 kbps o si el visor acumula backpressure en memoria
    if (
      stream.windowBytes + frame.length > MAX_RELAY_BYTES_PER_SECOND ||
      this.activeViewer.ws.bufferedAmount > MAX_VIEWER_BUFFERED_BYTES
    ) {
      stream.framesDroppedTotal += 1;
      return;
    }

    stream.windowBytes += frame.length;
    stream.windowFrames += 1;
    stream.bytesRelayedTotal += frame.length;
    stream.framesRelayedTotal += 1;

    // Reenviar en memoria directo al visor sin guardar en disco ni en PostgreSQL
    this.activeViewer.ws.send(frame, { binary: true });

    if (now - stream.lastStatsSentAt >= 2000) {
      const elapsedSec = Math.max(1, (now - stream.startedAt) / 1000);
      const avgBitrateKbps = Math.round(
        ((stream.bytesRelayedTotal * 8) / elapsedSec) / 1000
      );
      stream.lastStatsSentAt = now;
      sendJson(this.activeViewer.ws, {
        type: 'relay_stats',
        streamId: stream.streamId,
        bytesRelayed: stream.bytesRelayedTotal,
        framesRelayed: stream.framesRelayedTotal,
        framesDropped: stream.framesDroppedTotal,
        bitrateKbps: avgBitrateKbps
      });
    }
  }

  private stopActiveStream(reason: string, notifyViewer = true): void {
    const prev = this.activeStream;
    this.activeStream = null;

    if (this.activeDevice && this.activeDevice.ws.readyState === WebSocket.OPEN) {
      sendJson(this.activeDevice.ws, {
        type: 'stop_stream',
        streamId: prev?.streamId ?? null,
        reason
      });
    }

    if (
      notifyViewer &&
      prev &&
      this.activeViewer &&
      this.activeViewer.ws.readyState === WebSocket.OPEN
    ) {
      sendJson(this.activeViewer.ws, {
        type: 'stream_stopped',
        streamId: prev.streamId,
        reason
      });
    }
  }

  private checkHeartbeats(): void {
    const now = Date.now();
    if (this.activeViewer) {
      if (!this.activeViewer.isAlive && now - this.activeViewer.lastActivityAt > 40_000) {
        const deadWs = this.activeViewer.ws;
        this.activeViewer = null;
        this.stopActiveStream('Tiempo de espera del visor agotado');
        deadWs.terminate();
      } else {
        this.activeViewer.isAlive = false;
        try {
          this.activeViewer.ws.ping();
        } catch {
          // Ignorar
        }
      }
    }

    if (this.activeDevice) {
      if (!this.activeDevice.isAlive && now - this.activeDevice.lastActivityAt > 40_000) {
        const deadDev = this.activeDevice;
        this.activeDevice = null;
        this.stopActiveStream('Tiempo de espera del J5 agotado');
        if (this.activeViewer && this.activeViewer.userId === deadDev.ownerId) {
          sendJson(this.activeViewer.ws, {
            type: 'device_status',
            connected: false,
            deviceName: deadDev.deviceName,
            reason: 'Conexión perdida con el J5'
          });
        }
        deadDev.ws.terminate();
      } else {
        this.activeDevice.isAlive = false;
        try {
          this.activeDevice.ws.ping();
        } catch {
          // Ignorar
        }
      }
    }
  }
}
