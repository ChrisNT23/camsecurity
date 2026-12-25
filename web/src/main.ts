interface PairedDeviceInfo {
  id: string;
  name: string;
  pairedAt: string;
  connected: boolean;
  cameraBackend: string | null;
}

interface MeResponse {
  authenticated: boolean;
  user: {
    id: string;
    username: string;
  };
  csrfToken: string;
  stunUrl: string;
  device: PairedDeviceInfo | null;
  streaming: boolean;
  streamMode: 'webrtc' | 'relay' | null;
}

const RELAY_HEADER_BYTES = 12;
const STALE_FRAME_TIMEOUT_MS = 3500;
const WEBRTC_CONNECT_TIMEOUT_MS = 12000;

class J5CamViewerApp {
  private csrfToken = '';
  private stunUrl = 'stun:stun.cloudflare.com:3478';
  private currentUser: { id: string; username: string } | null = null;
  private pairedDevice: PairedDeviceInfo | null = null;
  private deviceOnline = false;

  private ws: WebSocket | null = null;
  private wsReconnectTimer: number | null = null;
  private wsReconnectAttempt = 0;
  private wsPingTimer: number | null = null;
  private intentionalWsClose = false;

  private activeStreamId: string | null = null;
  private activeMode: 'webrtc' | 'relay' | null = null;
  private streamConnected = false;

  private pc: RTCPeerConnection | null = null;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private webrtcConnectTimer: number | null = null;

  private lastFrameAt = 0;
  private lastDecodedCount = 0;
  private lastVideoTime = -1;
  private frameWatchdogTimer: number | null = null;
  private statsPollTimer: number | null = null;
  private isStaleWarningVisible = false;

  private isDrawingRelayFrame = false;
  private relayBytesClient = 0;
  private relayStartedAt = 0;
  private relayBitrateKbps = 0;

  private pairingExpiryTimer: number | null = null;

  // Elementos DOM
  private readonly coldStartBanner = document.getElementById('cold-start-banner')!;
  private readonly loginView = document.getElementById('login-view')!;
  private readonly dashboardView = document.getElementById('dashboard-view')!;
  private readonly loginForm = document.getElementById('login-form') as HTMLFormElement;
  private readonly loginUsername = document.getElementById('login-username') as HTMLInputElement;
  private readonly loginPassword = document.getElementById('login-password') as HTMLInputElement;
  private readonly loginSubmit = document.getElementById('login-submit') as HTMLButtonElement;
  private readonly loginError = document.getElementById('login-error')!;

  private readonly ownerUsername = document.getElementById('owner-username')!;
  private readonly globalAlert = document.getElementById('global-alert')!;
  private readonly wsReconnectBanner = document.getElementById('ws-reconnect-banner')!;

  private readonly passwordPanel = document.getElementById('password-panel')!;
  private readonly passwordForm = document.getElementById('password-form') as HTMLFormElement;
  private readonly pwdFeedback = document.getElementById('pwd-feedback')!;

  private readonly cameraStateBadge = document.getElementById('camera-state-badge')!;
  private readonly streamModeBadge = document.getElementById('stream-mode-badge')!;
  private readonly btnWatchLive = document.getElementById('btn-watch-live') as HTMLButtonElement;
  private readonly btnStopLive = document.getElementById('btn-stop-live') as HTMLButtonElement;
  private readonly btnFullscreen = document.getElementById('btn-fullscreen') as HTMLButtonElement;

  private readonly playerStage = document.getElementById('player-stage')!;
  private readonly webrtcVideo = document.getElementById('webrtc-video') as HTMLVideoElement;
  private readonly relayCanvas = document.getElementById('relay-canvas') as HTMLCanvasElement;
  private readonly playerPlaceholder = document.getElementById('player-placeholder')!;
  private readonly placeholderTitle = document.getElementById('placeholder-title')!;
  private readonly placeholderDesc = document.getElementById('placeholder-desc')!;
  private readonly staleFrameOverlay = document.getElementById('stale-frame-overlay')!;
  private readonly relayConfirmOverlay = document.getElementById('relay-confirm-overlay')!;

  private readonly relayTelemetry = document.getElementById('relay-telemetry')!;
  private readonly relayConsumption = document.getElementById('relay-consumption')!;
  private readonly relayBitrate = document.getElementById('relay-bitrate')!;

  private readonly devicePairedBox = document.getElementById('device-paired-box')!;
  private readonly deviceUnpairedBox = document.getElementById('device-unpaired-box')!;
  private readonly deviceNameVal = document.getElementById('device-name-val')!;
  private readonly deviceConnVal = document.getElementById('device-conn-val')!;
  private readonly deviceCamVal = document.getElementById('device-cam-val')!;
  private readonly deviceDateVal = document.getElementById('device-date-val')!;
  private readonly btnRevokeDevice = document.getElementById('btn-revoke-device') as HTMLButtonElement;

  private readonly btnGenerateCode = document.getElementById('btn-generate-code') as HTMLButtonElement;
  private readonly pairingCodeDisplay = document.getElementById('pairing-code-display')!;
  private readonly pairingCodeValue = document.getElementById('pairing-code-value')!;
  private readonly pairingCodeExpiry = document.getElementById('pairing-code-expiry')!;
  private readonly serverUrlHint = document.getElementById('server-url-hint')!;

  public async init(): Promise<void> {
    this.bindUiEvents();
    this.serverUrlHint.textContent = window.location.origin;
    await this.checkSessionOnStartup();
  }

  private bindUiEvents(): void {
    this.loginForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleLogin();
    });

    document.getElementById('btn-logout')!.addEventListener('click', () => {
      void this.handleLogout();
    });

    document.getElementById('btn-toggle-password')!.addEventListener('click', () => {
      this.passwordPanel.classList.toggle('hidden');
      this.pwdFeedback.classList.add('hidden');
    });

    document.getElementById('btn-close-password')!.addEventListener('click', () => {
      this.passwordPanel.classList.add('hidden');
    });

    this.passwordForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleChangePassword();
    });

    this.btnWatchLive.addEventListener('click', () => {
      this.startDirectWebRtcRequest();
    });

    this.btnStopLive.addEventListener('click', () => {
      this.requestStopStream('Transmisión detenida por el propietario.');
    });

    this.btnFullscreen.addEventListener('click', () => {
      void this.toggleFullscreen();
    });

    document.getElementById('btn-confirm-relay')!.addEventListener('click', () => {
      this.startConfirmedRelayRequest();
    });

    document.getElementById('btn-cancel-relay')!.addEventListener('click', () => {
      this.relayConfirmOverlay.classList.add('hidden');
      this.showIdlePlaceholder(
        'Directo cancelado',
        'No se activó el modo de calidad reducida. La cámara del J5 permanece liberada.'
      );
      this.updateBadgesAndControls();
    });

    this.btnGenerateCode.addEventListener('click', () => {
      void this.handleGeneratePairingCode();
    });

    this.btnRevokeDevice.addEventListener('click', () => {
      void this.handleRevokeDevice();
    });

    // Cerrar socket limpiamente al recargar o cerrar Safari en iPhone
    const cleanUnload = (): void => {
      this.intentionalWsClose = true;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          if (this.activeStreamId) {
            this.ws.send(JSON.stringify({ type: 'stop_stream' }));
          }
          this.ws.close(1000, 'pagehide');
        } catch {
          // Ignorar
        }
      }
    };
    window.addEventListener('pagehide', cleanUnload);
    window.addEventListener('beforeunload', cleanUnload);
  }

  private async apiFetch<T>(
    path: string,
    options: RequestInit = {},
    showColdStartHint = false
  ): Promise<{ status: number; data: T }> {
    let coldTimer: number | null = null;
    if (showColdStartHint) {
      coldTimer = window.setTimeout(() => {
        this.coldStartBanner.classList.remove('hidden');
      }, 2200);
    }

    const headers = new Headers(options.headers ?? {});
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.csrfToken && options.method && options.method !== 'GET') {
      headers.set('X-CSRF-Token', this.csrfToken);
    }

    try {
      const response = await fetch(path, {
        ...options,
        headers,
        credentials: 'same-origin'
      });
      const data = (await response.json().catch(() => ({}))) as T;
      return { status: response.status, data };
    } finally {
      if (coldTimer !== null) {
        clearTimeout(coldTimer);
      }
      this.coldStartBanner.classList.add('hidden');
    }
  }

  private async checkSessionOnStartup(): Promise<void> {
    try {
      const { status, data } = await this.apiFetch<MeResponse>(
        '/api/auth/me',
        { method: 'GET' },
        true
      );
      if (status === 200 && data.authenticated) {
        this.enterDashboard(data);
      } else {
        this.enterLoginView();
      }
    } catch {
      this.enterLoginView(
        'No se pudo contactar con el servidor. Verifica tu conexión a internet o espera a que Render termine de arrancar.'
      );
    }
  }

  private enterLoginView(errorMessage?: string): void {
    this.teardownStreamMedia();
    this.disconnectWebSocket();
    this.currentUser = null;
    this.csrfToken = '';

    this.dashboardView.classList.add('hidden');
    this.loginView.classList.remove('hidden');

    if (errorMessage) {
      this.loginError.textContent = errorMessage;
      this.loginError.classList.remove('hidden');
    } else {
      this.loginError.classList.add('hidden');
    }
  }

  private enterDashboard(me: MeResponse): void {
    this.currentUser = me.user;
    this.csrfToken = me.csrfToken;
    this.stunUrl = me.stunUrl || 'stun:stun.cloudflare.com:3478';
    this.pairedDevice = me.device;
    this.deviceOnline = Boolean(me.device?.connected);

    this.loginView.classList.add('hidden');
    this.dashboardView.classList.remove('hidden');
    this.ownerUsername.textContent = me.user.username;
    this.hideGlobalAlert();

    this.renderDeviceCard();
    this.updateBadgesAndControls();
    this.connectWebSocket();
  }

  private async handleLogin(): Promise<void> {
    const username = this.loginUsername.value.trim();
    const password = this.loginPassword.value;

    if (!username || !password) {
      this.loginError.textContent = 'Ingresa tu usuario y contraseña.';
      this.loginError.classList.remove('hidden');
      return;
    }

    this.loginSubmit.disabled = true;
    this.loginError.classList.add('hidden');

    try {
      const { status, data } = await this.apiFetch<
        MeResponse & { error?: string }
      >(
        '/api/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ username, password })
        },
        true
      );

      if (status !== 200 || !data.authenticated) {
        this.loginError.textContent =
          data.error ?? 'No se pudo iniciar sesión.';
        this.loginError.classList.remove('hidden');
        return;
      }

      this.csrfToken = data.csrfToken;
      this.loginPassword.value = '';

      const meResp = await this.apiFetch<MeResponse>('/api/auth/me');
      if (meResp.status === 200 && meResp.data.authenticated) {
        this.enterDashboard(meResp.data);
      }
    } catch {
      this.loginError.textContent =
        'Error de red al conectar con el servidor. Inténtalo de nuevo.';
      this.loginError.classList.remove('hidden');
    } finally {
      this.loginSubmit.disabled = false;
    }
  }

  private async handleLogout(): Promise<void> {
    try {
      await this.apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Continuar limpieza local incluso si hay corte de red
    }
    this.enterLoginView();
  }

  private async handleChangePassword(): Promise<void> {
    const currentInput = document.getElementById(
      'current-password'
    ) as HTMLInputElement;
    const newInput = document.getElementById('new-password') as HTMLInputElement;
    const confirmInput = document.getElementById(
      'confirm-password'
    ) as HTMLInputElement;

    this.pwdFeedback.className = 'alert hidden';

    if (newInput.value.length < 10) {
      this.showPasswordFeedback(
        'La nueva contraseña debe tener al menos 10 caracteres.',
        true
      );
      return;
    }

    if (newInput.value !== confirmInput.value) {
      this.showPasswordFeedback('La confirmación no coincide.', true);
      return;
    }

    try {
      const { status, data } = await this.apiFetch<{
        ok?: boolean;
        csrfToken?: string;
        error?: string;
      }>('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: currentInput.value,
          newPassword: newInput.value
        })
      });

      if (status !== 200 || !data.ok) {
        this.showPasswordFeedback(
          data.error ?? 'No se pudo actualizar la contraseña.',
          true
        );
        return;
      }

      if (data.csrfToken) {
        this.csrfToken = data.csrfToken;
      }
      currentInput.value = '';
      newInput.value = '';
      confirmInput.value = '';

      this.showPasswordFeedback(
        'Contraseña actualizada y sesiones anteriores revocadas.',
        false
      );

      // Reconectar WebSocket con la nueva cookie de sesión rotada
      this.connectWebSocket();
    } catch {
      this.showPasswordFeedback('Error de red al cambiar la contraseña.', true);
    }
  }

  private showPasswordFeedback(message: string, isError: boolean): void {
    this.pwdFeedback.textContent = message;
    this.pwdFeedback.className = isError
      ? 'alert alert-error'
      : 'alert alert-success';
  }

  private async handleGeneratePairingCode(): Promise<void> {
    this.btnGenerateCode.disabled = true;
    this.hideGlobalAlert();

    try {
      const { status, data } = await this.apiFetch<{
        code?: string;
        expiresAt?: string;
        error?: string;
      }>('/api/pairing-codes', { method: 'POST' });

      if (status !== 201 || !data.code || !data.expiresAt) {
        this.showGlobalAlert(
          data.error ?? 'No se pudo generar el código de vinculación.'
        );
        return;
      }

      this.pairingCodeValue.textContent = data.code;
      this.pairingCodeDisplay.classList.remove('hidden');
      this.startPairingCountdown(new Date(data.expiresAt).getTime());
    } catch {
      this.showGlobalAlert('Error de red al generar código de vinculación.');
    } finally {
      this.btnGenerateCode.disabled = false;
    }
  }

  private startPairingCountdown(expiresAtMs: number): void {
    if (this.pairingExpiryTimer !== null) {
      clearInterval(this.pairingExpiryTimer);
    }

    const update = (): void => {
      const remainingSec = Math.max(
        0,
        Math.floor((expiresAtMs - Date.now()) / 1000)
      );
      if (remainingSec <= 0) {
        this.pairingCodeExpiry.textContent = 'Código expirado. Genera uno nuevo.';
        this.pairingCodeValue.textContent = 'EXPIRADO';
        if (this.pairingExpiryTimer !== null) {
          clearInterval(this.pairingExpiryTimer);
          this.pairingExpiryTimer = null;
        }
        return;
      }
      const min = Math.floor(remainingSec / 60);
      const sec = String(remainingSec % 60).padStart(2, '0');
      this.pairingCodeExpiry.textContent = `Expira en ${min}:${sec}`;
    };

    update();
    this.pairingExpiryTimer = window.setInterval(update, 1000);
  }

  private async handleRevokeDevice(): Promise<void> {
    if (!this.pairedDevice) return;
    const confirmed = window.confirm(
      `¿Seguro que deseas revocar "${this.pairedDevice.name}"? Se interrumpirá cualquier transmisión activa y el J5 deberá vincularse de nuevo.`
    );
    if (!confirmed) return;

    this.btnRevokeDevice.disabled = true;
    try {
      const { status, data } = await this.apiFetch<{
        ok?: boolean;
        error?: string;
      }>(`/api/devices/${encodeURIComponent(this.pairedDevice.id)}/revoke`, {
        method: 'POST'
      });

      if (status !== 200 || !data.ok) {
        this.showGlobalAlert(data.error ?? 'No se pudo revocar el dispositivo.');
        return;
      }

      this.teardownStreamMedia();
      this.pairedDevice = null;
      this.deviceOnline = false;
      this.renderDeviceCard();
      this.showIdlePlaceholder(
        'Dispositivo J5 revocado',
        'La credencial del J5 fue revocada y cualquier transmisión activa fue interrumpida.'
      );
      this.updateBadgesAndControls();
    } catch {
      this.showGlobalAlert('Error de red al revocar el dispositivo.');
    } finally {
      this.btnRevokeDevice.disabled = false;
    }
  }

  private async refreshDeviceMetadata(): Promise<void> {
    try {
      const { status, data } = await this.apiFetch<{
        device: PairedDeviceInfo | null;
      }>('/api/devices');
      if (status === 200) {
        this.pairedDevice = data.device;
        this.deviceOnline = Boolean(data.device?.connected);
        this.renderDeviceCard();
        this.updateBadgesAndControls();
      }
    } catch {
      // Ignorar fallos transitorios
    }
  }

  // ==================== Señalización WebSocket ====================

  private connectWebSocket(): void {
    this.disconnectWebSocket();
    if (!this.currentUser) return;

    this.intentionalWsClose = false;
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${window.location.host}/ws?role=viewer`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.wsReconnectAttempt = 0;
      this.wsReconnectBanner.classList.add('hidden');
      this.startWsPing();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        this.handleBinaryRelayFrame(event.data);
        return;
      }
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as Record<string, unknown>;
          void this.handleSignalingMessage(msg);
        } catch {
          // Ignorar JSON malformado
        }
      }
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.stopWsPing();
      this.ws = null;

      if (this.activeStreamId) {
        this.teardownStreamMedia();
        this.showIdlePlaceholder(
          'Conexión interrumpida',
          'Se cerró el canal con el servidor. La cámara del J5 se liberará automáticamente.'
        );
      }

      if (this.intentionalWsClose || !this.currentUser) {
        return;
      }

      if (event.code === 4001) {
        this.enterLoginView('Tu sesión expiró o fue cerrada.');
        return;
      }

      if (event.code === 4009) {
        this.deviceOnline = false;
        this.updateBadgesAndControls();
        this.showGlobalAlert(
          'Ya hay otro espectador conectado simultáneamente. J5Cam admite únicamente un visor activo a la vez.'
        );
        return;
      }

      this.scheduleWsReconnect();
    });
  }

  private disconnectWebSocket(): void {
    this.intentionalWsClose = true;
    if (this.wsReconnectTimer !== null) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    this.stopWsPing();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, 'client_disconnect');
      } catch {
        // Ignorar
      }
    }
  }

  private scheduleWsReconnect(): void {
    if (this.wsReconnectTimer !== null || !this.currentUser) return;
    this.wsReconnectBanner.classList.remove('hidden');
    const delayMs = Math.min(20000, 1500 * Math.pow(2, this.wsReconnectAttempt));
    this.wsReconnectAttempt += 1;

    this.wsReconnectTimer = window.setTimeout(async () => {
      this.wsReconnectTimer = null;
      const check = await this.apiFetch<MeResponse>('/api/auth/me').catch(
        () => null
      );
      if (check && check.status === 401) {
        this.enterLoginView('Sesión finalizada. Inicia sesión nuevamente.');
        return;
      }
      this.connectWebSocket();
    }, delayMs);
  }

  private startWsPing(): void {
    this.stopWsPing();
    this.wsPingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      }
    }, 18000);
  }

  private stopWsPing(): void {
    if (this.wsPingTimer !== null) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
  }

  private sendWs(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.showGlobalAlert(
        'Sin conexión WebSocket activa con el servidor. Esperando reconexión…'
      );
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private async handleSignalingMessage(
    msg: Record<string, unknown>
  ): Promise<void> {
    const type = msg.type;

    if (type === 'welcome') {
      if (typeof msg.stunUrl === 'string' && msg.stunUrl) {
        this.stunUrl = msg.stunUrl;
      }
      this.deviceOnline = Boolean(msg.deviceConnected);
      if (this.deviceOnline && !this.pairedDevice) {
        await this.refreshDeviceMetadata();
      } else if (this.pairedDevice) {
        this.pairedDevice.connected = this.deviceOnline;
        if (typeof msg.cameraBackend === 'string') {
          this.pairedDevice.cameraBackend = msg.cameraBackend;
        }
      }
      this.renderDeviceCard();
      this.updateBadgesAndControls();
      return;
    }

    if (type === 'device_status') {
      const wasOnline = this.deviceOnline;
      this.deviceOnline = Boolean(msg.connected);
      if (this.deviceOnline && !wasOnline) {
        // Si acaba de vincularse un nuevo J5, ocultar el código usado y refrescar datos
        this.pairingCodeDisplay.classList.add('hidden');
        await this.refreshDeviceMetadata();
      } else if (this.pairedDevice) {
        this.pairedDevice.connected = this.deviceOnline;
        if (typeof msg.cameraBackend === 'string') {
          this.pairedDevice.cameraBackend = msg.cameraBackend;
        }
      }

      if (!this.deviceOnline && this.activeStreamId) {
        this.teardownStreamMedia();
        this.showIdlePlaceholder(
          'J5 desconectado',
          'El Samsung Galaxy J5 perdió la conexión con el servidor.'
        );
      }

      this.renderDeviceCard();
      this.updateBadgesAndControls();
      return;
    }

    if (type === 'stream_starting') {
      const streamId = typeof msg.streamId === 'string' ? msg.streamId : null;
      const mode = msg.mode === 'relay' ? 'relay' : 'webrtc';
      if (!streamId) return;

      this.activeStreamId = streamId;
      this.activeMode = mode;
      this.streamConnected = false;

      if (mode === 'webrtc') {
        this.prepareWebRtcPeerConnection(streamId);
      } else {
        this.prepareRelayCanvas();
      }
      this.updateBadgesAndControls();
      return;
    }

    if (type === 'webrtc_offer') {
      if (
        !this.pc ||
        !this.activeStreamId ||
        msg.streamId !== this.activeStreamId ||
        typeof msg.sdp !== 'string'
      ) {
        return;
      }

      await this.pc.setRemoteDescription(
        new RTCSessionDescription({ type: 'offer', sdp: msg.sdp })
      );

      for (const candidate of this.pendingRemoteCandidates) {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
      this.pendingRemoteCandidates = [];

      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);

      this.sendWs({
        type: 'webrtc_answer',
        streamId: this.activeStreamId,
        sdp: answer.sdp ?? ''
      });
      return;
    }

    if (type === 'webrtc_ice') {
      if (
        !this.pc ||
        !this.activeStreamId ||
        msg.streamId !== this.activeStreamId ||
        typeof msg.candidate !== 'string'
      ) {
        return;
      }

      const candidateInit: RTCIceCandidateInit = {
        candidate: msg.candidate,
        sdpMid: typeof msg.sdpMid === 'string' ? msg.sdpMid : null,
        sdpMLineIndex:
          typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : null
      };

      if (this.pc.remoteDescription) {
        try {
          await this.pc.addIceCandidate(new RTCIceCandidate(candidateInit));
        } catch {
          // Ignorar candidatos tardíos inválidos
        }
      } else {
        this.pendingRemoteCandidates.push(candidateInit);
      }
      return;
    }

    if (type === 'relay_stats') {
      if (this.activeMode !== 'relay') return;
      if (typeof msg.bytesRelayed === 'number') {
        this.relayBytesClient = Math.max(this.relayBytesClient, msg.bytesRelayed);
      }
      if (typeof msg.bitrateKbps === 'number') {
        this.relayBitrateKbps = msg.bitrateKbps;
      }
      this.renderRelayTelemetry();
      return;
    }

    if (type === 'stream_stopped') {
      // Si ya cerramos localmente la transmisión (p.ej. mostrando confirmación de calidad reducida), ignorar eco
      if (!this.activeStreamId) {
        return;
      }
      if (typeof msg.streamId === 'string' && msg.streamId !== this.activeStreamId) {
        return;
      }

      // Si falló el intento WebRTC antes de recibir video (p.ej. error NAT reportado por el J5), ofrecer respaldo WSS
      if (this.activeMode === 'webrtc' && !this.streamConnected) {
        this.offerReducedQualityFallback(false);
        return;
      }

      const reason =
        typeof msg.reason === 'string'
          ? msg.reason
          : 'La transmisión ha finalizado.';
      this.teardownStreamMedia();
      this.showIdlePlaceholder('Transmisión detenida', reason);
      this.updateBadgesAndControls();
      return;
    }

    if (type === 'error') {
      const errMsg =
        typeof msg.message === 'string'
          ? msg.message
          : 'Ocurrió un error en el servidor.';
      this.showGlobalAlert(errMsg);
      if (msg.code === 'DEVICE_OFFLINE') {
        this.teardownStreamMedia();
        this.deviceOnline = false;
        this.updateBadgesAndControls();
      }
      return;
    }
  }

  // ==================== Transmisión WebRTC Directa ====================

  private startDirectWebRtcRequest(): void {
    this.hideGlobalAlert();
    this.relayConfirmOverlay.classList.add('hidden');
    this.staleFrameOverlay.classList.add('hidden');
    this.teardownStreamMedia();

    this.showIdlePlaceholder(
      'Conectando directo con el J5…',
      'Negociando WebRTC P2P cifrado usando STUN gratuito (stun.cloudflare.com:3478).'
    );

    const sent = this.sendWs({
      type: 'request_stream',
      mode: 'webrtc'
    });

    if (sent) {
      this.btnWatchLive.disabled = true;
      this.btnStopLive.classList.remove('hidden');
    }
  }

  private prepareWebRtcPeerConnection(streamId: string): void {
    this.closePeerConnection();
    this.pendingRemoteCandidates = [];

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: this.stunUrl }]
    });
    this.pc = pc;

    // Timeout si WebRTC directo no entrega fotogramas (p.ej. NAT simétrico sin TURN)
    this.webrtcConnectTimer = window.setTimeout(() => {
      if (this.activeStreamId === streamId && !this.streamConnected) {
        this.offerReducedQualityFallback();
      }
    }, WEBRTC_CONNECT_TIMEOUT_MS);

    pc.onicecandidate = (event) => {
      if (event.candidate && this.activeStreamId === streamId) {
        this.sendWs({
          type: 'webrtc_ice',
          streamId,
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.activeStreamId !== streamId) return;
      const state = pc.iceConnectionState;
      if (state === 'failed') {
        if (!this.streamConnected) {
          this.offerReducedQualityFallback();
        } else {
          this.markFrameStale();
        }
      }
    };

    pc.ontrack = (event) => {
      if (this.pc !== pc || this.activeStreamId !== streamId) return;
      if (event.track.kind !== 'video') {
        // Sin audio permitido por especificación
        event.track.stop();
        return;
      }

      const stream = event.streams[0] ?? new MediaStream([event.track]);
      // Eliminar cualquier pista de audio si existiera accidentalmente
      for (const audioTrack of stream.getAudioTracks()) {
        stream.removeTrack(audioTrack);
        audioTrack.stop();
      }

      this.webrtcVideo.muted = true;
      this.webrtcVideo.srcObject = stream;
      void this.webrtcVideo.play().catch(() => {
        // Safari playsinline + muted permite reproducción automática tras el clic del usuario
      });

      this.attachVideoFrameTracker(streamId);
      this.startFrameWatchdog();
    };
  }

  private attachVideoFrameTracker(streamId: string): void {
    const videoAny = this.webrtcVideo as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };

    if (typeof videoAny.requestVideoFrameCallback === 'function') {
      const onFrame = (): void => {
        if (this.activeStreamId !== streamId || this.activeMode !== 'webrtc') {
          return;
        }
        this.onLiveFrameRendered();
        videoAny.requestVideoFrameCallback!(onFrame);
      };
      videoAny.requestVideoFrameCallback(onFrame);
    }

    // Respaldo con getStats / currentTime para navegadores sin requestVideoFrameCallback
    if (this.statsPollTimer !== null) {
      clearInterval(this.statsPollTimer);
    }
    this.lastDecodedCount = 0;
    this.lastVideoTime = -1;

    this.statsPollTimer = window.setInterval(async () => {
      if (
        !this.pc ||
        this.activeStreamId !== streamId ||
        this.activeMode !== 'webrtc'
      ) {
        return;
      }

      if (
        this.webrtcVideo.readyState >= 2 &&
        this.webrtcVideo.currentTime > this.lastVideoTime &&
        this.webrtcVideo.videoWidth > 0
      ) {
        this.lastVideoTime = this.webrtcVideo.currentTime;
        this.onLiveFrameRendered();
      }

      try {
        const stats = await this.pc.getStats();
        stats.forEach((report) => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            const decoded =
              typeof report.framesDecoded === 'number'
                ? report.framesDecoded
                : 0;
            if (decoded > this.lastDecodedCount) {
              this.lastDecodedCount = decoded;
              this.onLiveFrameRendered();
            }
          }
        });
      } catch {
        // Ignorar
      }
    }, 1000);
  }

  private offerReducedQualityFallback(notifyServerStop = true): void {
    // Detener intento WebRTC en el servidor para liberar la cámara del J5 mientras el propietario decide
    const hadStream = Boolean(this.activeStreamId);
    this.teardownStreamMedia();
    if (notifyServerStop && hadStream) {
      this.sendWs({ type: 'stop_stream', reason: 'webrtc_failed' });
    }
    this.playerPlaceholder.classList.add('hidden');
    this.relayConfirmOverlay.classList.remove('hidden');
    this.updateBadgesAndControls();
  }

  // ==================== Respaldo WSS JPEG (Calidad Reducida) ====================

  private startConfirmedRelayRequest(): void {
    this.hideGlobalAlert();
    this.relayConfirmOverlay.classList.add('hidden');
    this.staleFrameOverlay.classList.add('hidden');
    this.teardownStreamMedia();

    this.showIdlePlaceholder(
      'Iniciando modo de calidad reducida…',
      'Solicitando fotogramas JPEG binarios (320×240 a 3 FPS, máx. 500 kbps) por WSS.'
    );

    this.sendWs({
      type: 'request_stream',
      mode: 'relay',
      confirmedQuotaWarning: true
    });
  }

  private prepareRelayCanvas(): void {
    this.relayBytesClient = 0;
    this.relayBitrateKbps = 0;
    this.relayStartedAt = Date.now();
    this.isDrawingRelayFrame = false;

    const ctx = this.relayCanvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, this.relayCanvas.width, this.relayCanvas.height);
    }

    this.relayTelemetry.classList.remove('hidden');
    this.renderRelayTelemetry();
    this.startFrameWatchdog();
  }

  private handleBinaryRelayFrame(buffer: ArrayBuffer): void {
    if (this.activeMode !== 'relay' || !this.activeStreamId) {
      return;
    }

    if (buffer.byteLength <= RELAY_HEADER_BYTES + 4) {
      return;
    }

    const view = new DataView(buffer);
    // Verificar firma 'J5' (0x4A 0x35)
    if (view.getUint8(0) !== 0x4a || view.getUint8(1) !== 0x35) {
      return;
    }

    this.relayBytesClient += buffer.byteLength;
    const elapsedSec = Math.max(1, (Date.now() - this.relayStartedAt) / 1000);
    this.relayBitrateKbps = Math.round(
      ((this.relayBytesClient * 8) / elapsedSec) / 1000
    );
    this.renderRelayTelemetry();

    // Descartar fotograma atrasado si el navegador aún está decodificando el anterior
    if (this.isDrawingRelayFrame) {
      return;
    }

    const width = view.getUint16(6, false) || 320;
    const height = view.getUint16(8, false) || 240;
    const jpegBytes = new Uint8Array(buffer, RELAY_HEADER_BYTES);
    const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
    const objectUrl = URL.createObjectURL(blob);

    this.isDrawingRelayFrame = true;
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      this.isDrawingRelayFrame = false;

      if (this.activeMode !== 'relay' || !this.activeStreamId) {
        return;
      }

      if (this.relayCanvas.width !== width || this.relayCanvas.height !== height) {
        this.relayCanvas.width = width;
        this.relayCanvas.height = height;
      }

      const ctx = this.relayCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, width, height);
      }
      this.onLiveFrameRendered();
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      this.isDrawingRelayFrame = false;
    };
    img.src = objectUrl;
  }

  private renderRelayTelemetry(): void {
    const mb = (this.relayBytesClient / (1024 * 1024)).toFixed(2);
    this.relayConsumption.textContent = `Consumo estimado: ${mb} MB`;
    this.relayBitrate.textContent = `Tasa: ${this.relayBitrateKbps} kbps (límite 500 kbps)`;
  }

  // ==================== Control de fotogramas congelados y limpieza ====================

  private onLiveFrameRendered(): void {
    this.lastFrameAt = Date.now();

    if (!this.streamConnected) {
      this.streamConnected = true;
      if (this.webrtcConnectTimer !== null) {
        clearTimeout(this.webrtcConnectTimer);
        this.webrtcConnectTimer = null;
      }
    }

    this.playerPlaceholder.classList.add('hidden');
    this.relayConfirmOverlay.classList.add('hidden');

    if (this.isStaleWarningVisible) {
      this.isStaleWarningVisible = false;
      this.staleFrameOverlay.classList.add('hidden');
    }

    if (this.activeMode === 'webrtc') {
      this.relayCanvas.classList.add('hidden');
      this.webrtcVideo.classList.remove('hidden');
    } else if (this.activeMode === 'relay') {
      this.webrtcVideo.classList.add('hidden');
      this.relayCanvas.classList.remove('hidden');
    }

    this.updateBadgesAndControls();
  }

  private startFrameWatchdog(): void {
    this.stopFrameWatchdog();
    this.lastFrameAt = Date.now();
    this.isStaleWarningVisible = false;

    this.frameWatchdogTimer = window.setInterval(() => {
      if (!this.activeStreamId || !this.streamConnected) {
        return;
      }
      if (Date.now() - this.lastFrameAt > STALE_FRAME_TIMEOUT_MS) {
        this.markFrameStale();
      }
    }, 1000);
  }

  private markFrameStale(): void {
    if (this.isStaleWarningVisible) return;
    this.isStaleWarningVisible = true;

    // Nunca mostrar una imagen congelada como si siguiera en vivo
    this.webrtcVideo.classList.add('hidden');
    this.relayCanvas.classList.add('hidden');
    const ctx = this.relayCanvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, this.relayCanvas.width, this.relayCanvas.height);
    }

    this.staleFrameOverlay.classList.remove('hidden');
    this.updateBadgesAndControls();
  }

  private stopFrameWatchdog(): void {
    if (this.frameWatchdogTimer !== null) {
      clearInterval(this.frameWatchdogTimer);
      this.frameWatchdogTimer = null;
    }
    if (this.statsPollTimer !== null) {
      clearInterval(this.statsPollTimer);
      this.statsPollTimer = null;
    }
  }

  private requestStopStream(placeholderReason: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activeStreamId) {
      this.ws.send(JSON.stringify({ type: 'stop_stream' }));
    }
    this.teardownStreamMedia();
    this.showIdlePlaceholder('Directo detenido', placeholderReason);
    this.updateBadgesAndControls();
  }

  private closePeerConnection(): void {
    if (this.webrtcConnectTimer !== null) {
      clearTimeout(this.webrtcConnectTimer);
      this.webrtcConnectTimer = null;
    }
    if (this.pc) {
      const oldPc = this.pc;
      this.pc = null;
      oldPc.ontrack = null;
      oldPc.onicecandidate = null;
      oldPc.oniceconnectionstatechange = null;
      try {
        oldPc.close();
      } catch {
        // Ignorar
      }
    }
    this.pendingRemoteCandidates = [];
  }

  private teardownStreamMedia(): void {
    this.stopFrameWatchdog();
    this.closePeerConnection();

    this.activeStreamId = null;
    this.activeMode = null;
    this.streamConnected = false;
    this.isStaleWarningVisible = false;
    this.isDrawingRelayFrame = false;

    if (this.webrtcVideo.srcObject) {
      const media = this.webrtcVideo.srcObject as MediaStream;
      for (const track of media.getTracks()) {
        track.stop();
      }
      this.webrtcVideo.srcObject = null;
    }
    this.webrtcVideo.removeAttribute('src');
    this.webrtcVideo.classList.add('hidden');

    const ctx = this.relayCanvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, this.relayCanvas.width, this.relayCanvas.height);
    }
    this.relayCanvas.classList.add('hidden');
    this.relayTelemetry.classList.add('hidden');
    this.staleFrameOverlay.classList.add('hidden');
    this.relayConfirmOverlay.classList.add('hidden');
  }

  private async toggleFullscreen(): Promise<void> {
    const docAny = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void>;
    };
    const stageAny = this.playerStage as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void>;
    };
    const videoAny = this.webrtcVideo as HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    };

    try {
      if (document.fullscreenElement || docAny.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (docAny.webkitExitFullscreen) {
          await docAny.webkitExitFullscreen();
        }
        return;
      }

      if (stageAny.requestFullscreen) {
        await stageAny.requestFullscreen();
      } else if (stageAny.webkitRequestFullscreen) {
        await stageAny.webkitRequestFullscreen();
      } else if (
        this.activeMode === 'webrtc' &&
        typeof videoAny.webkitEnterFullscreen === 'function'
      ) {
        // Soporte nativo de Safari en iPhone para <video> en línea
        videoAny.webkitEnterFullscreen();
      }
    } catch {
      // Ignorar si el navegador restringe pantalla completa
    }
  }

  // ==================== Renderizado de Estado UI ====================

  private showIdlePlaceholder(title: string, description: string): void {
    this.placeholderTitle.textContent = title;
    this.placeholderDesc.textContent = description;
    this.playerPlaceholder.classList.remove('hidden');
  }

  private renderDeviceCard(): void {
    if (!this.pairedDevice) {
      this.devicePairedBox.classList.add('hidden');
      this.deviceUnpairedBox.classList.remove('hidden');
      return;
    }

    this.deviceUnpairedBox.classList.add('hidden');
    this.devicePairedBox.classList.remove('hidden');

    this.deviceNameVal.textContent = this.pairedDevice.name;
    this.deviceConnVal.textContent = this.deviceOnline
      ? 'Disponible (WSS activo)'
      : 'Sin conexión';
    this.deviceCamVal.textContent = this.pairedDevice.cameraBackend
      ? this.pairedDevice.cameraBackend.toUpperCase()
      : 'Trasera (en espera)';

    const parsedDate = new Date(this.pairedDevice.pairedAt);
    this.deviceDateVal.textContent = Number.isNaN(parsedDate.getTime())
      ? this.pairedDevice.pairedAt
      : parsedDate.toLocaleString('es-ES', {
          dateStyle: 'medium',
          timeStyle: 'short'
        });
  }

  private updateBadgesAndControls(): void {
    // Indicador de modo
    if (this.activeMode === 'webrtc') {
      this.streamModeBadge.textContent = 'Modo directo (WebRTC)';
      this.streamModeBadge.classList.remove('hidden');
    } else if (this.activeMode === 'relay') {
      this.streamModeBadge.textContent = 'Calidad reducida (WSS)';
      this.streamModeBadge.classList.remove('hidden');
    } else {
      this.streamModeBadge.classList.add('hidden');
    }

    // Estado principal de la cámara
    if (this.isStaleWarningVisible) {
      this.cameraStateBadge.textContent = 'Sin fotogramas';
      this.cameraStateBadge.className = 'badge badge-warn';
    } else if (this.activeStreamId && this.streamConnected) {
      this.cameraStateBadge.textContent = 'En vivo';
      this.cameraStateBadge.className = 'badge badge-live';
    } else if (this.activeStreamId && !this.streamConnected) {
      this.cameraStateBadge.textContent = 'Conectando cámara…';
      this.cameraStateBadge.className = 'badge badge-warn';
    } else if (!this.pairedDevice) {
      this.cameraStateBadge.textContent = 'Sin J5 vinculado';
      this.cameraStateBadge.className = 'badge badge-neutral';
    } else if (this.deviceOnline) {
      this.cameraStateBadge.textContent = 'J5 disponible (cámara en reposo)';
      this.cameraStateBadge.className = 'badge badge-online';
    } else {
      this.cameraStateBadge.textContent = 'J5 sin conexión';
      this.cameraStateBadge.className = 'badge badge-neutral';
    }

    // Botones
    const isStreamingOrConnecting = Boolean(this.activeStreamId);
    this.btnWatchLive.disabled = !this.deviceOnline || isStreamingOrConnecting;

    if (isStreamingOrConnecting) {
      this.btnStopLive.classList.remove('hidden');
    } else {
      this.btnStopLive.classList.add('hidden');
    }

    const canFullscreen =
      this.streamConnected &&
      !this.isStaleWarningVisible &&
      Boolean(
        document.fullscreenEnabled ||
          (document as Document & { webkitFullscreenEnabled?: boolean })
            .webkitFullscreenEnabled ||
          (this.activeMode === 'webrtc' &&
            typeof (
              this.webrtcVideo as HTMLVideoElement & {
                webkitEnterFullscreen?: () => void;
              }
            ).webkitEnterFullscreen === 'function')
      );

    if (canFullscreen) {
      this.btnFullscreen.classList.remove('hidden');
    } else {
      this.btnFullscreen.classList.add('hidden');
    }
  }

  private showGlobalAlert(message: string): void {
    this.globalAlert.textContent = message;
    this.globalAlert.classList.remove('hidden');
  }

  private hideGlobalAlert(): void {
    this.globalAlert.classList.add('hidden');
  }
}

const app = new J5CamViewerApp();
void app.init();
