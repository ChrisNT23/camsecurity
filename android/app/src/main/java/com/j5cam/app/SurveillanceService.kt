package com.j5cam.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import org.webrtc.IceCandidate
import kotlin.random.Random

/**
 * Servicio en primer plano encargado de mantener la señalización WSS disponible con la
 * pantalla bloqueada y abrir la cámara trasera únicamente bajo demanda autorizada.
 */
class SurveillanceService : Service() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var vault: CredentialVault

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    private var webSocket: WebSocket? = null
    private var serviceRunning = false
    private var reconnectAttempt = 0
    private var hasConnectedOnce = false

    private var activeStreamId: String? = null
    private var activeWebRtc: WebRtcSessionController? = null
    private var activeWssRelay: WssJpegSessionController? = null

    private val reconnectRunnable = Runnable {
        if (serviceRunning) {
            connectSignalingSocket()
        }
    }

    private val appPingRunnable = object : Runnable {
        override fun run() {
            if (!serviceRunning) return
            val ws = webSocket
            if (ws != null) {
                val ping = JSONObject()
                    .put("type", "ping")
                    .put("ts", System.currentTimeMillis())
                ws.send(ping.toString())
            }
            mainHandler.postDelayed(this, 25_000L)
        }
    }

    @Suppress("DEPRECATION")
    private val networkReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (!serviceRunning || webSocket != null) return
            if (isNetworkConnected()) {
                // Al recuperar el Wi-Fi, adelantar la reconexión progresiva
                mainHandler.removeCallbacks(reconnectRunnable)
                mainHandler.postDelayed(reconnectRunnable, 800L)
            }
        }
    }

    private var networkReceiverRegistered = false

    override fun onCreate() {
        super.onCreate()
        vault = CredentialVault(this)
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP_SURVEILLANCE) {
            stopSurveillanceCleanly(
                SurveillanceState.DISPONIBLE,
                "Vigilancia desactivada por el usuario. Cámara y conexión liberadas.",
                keepAvailableLabel = false
            )
            return START_NOT_STICKY
        }

        val pairing = vault.loadPairing()
        if (pairing == null) {
            SurveillanceStateBus.update(
                SurveillanceState.SIN_VINCULAR,
                "Vincula primero el J5 con un código desde el visor web.",
                serviceActive = false
            )
            stopSelf()
            return START_NOT_STICKY
        }

        if (!serviceRunning) {
            serviceRunning = true
            reconnectAttempt = 0
            hasConnectedOnce = false

            startForeground(
                NOTIFICATION_ID,
                buildNotification("Conectando señalización con el servidor…")
            )
            acquirePowerResources()
            registerConnectivityWatcher()
            connectSignalingSocket()
        }

        return START_STICKY
    }

    override fun onDestroy() {
        stopSurveillanceCleanly(
            if (vault.isPaired()) SurveillanceState.DISPONIBLE else SurveillanceState.SIN_VINCULAR,
            "Servicio detenido. Cámara liberada.",
            keepAvailableLabel = false
        )
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun connectSignalingSocket() {
        if (!serviceRunning) return

        val pairing = vault.loadPairing()
        if (pairing == null) {
            stopSurveillanceCleanly(
                SurveillanceState.SIN_VINCULAR,
                "Credencial no disponible. Vincula nuevamente el J5.",
                keepAvailableLabel = false
            )
            return
        }

        closeCurrentSocketOnly()

        val wsUrl = toWebSocketUrl(pairing.serverUrl)
        if (wsUrl == null) {
            stopSurveillanceCleanly(
                SurveillanceState.ERROR,
                "URL del servidor inválida.",
                keepAvailableLabel = false
            )
            return
        }

        val connectingState = if (hasConnectedOnce || reconnectAttempt > 0) {
            SurveillanceState.RECONECTANDO
        } else {
            SurveillanceState.CONECTANDO
        }
        val stateDetail = if (connectingState == SurveillanceState.RECONECTANDO) {
            "Reconectando señalización (intento ${reconnectAttempt + 1})…"
        } else {
            "Conectando con ${pairing.serverUrl}…"
        }

        updateStateAndNotification(connectingState, stateDetail)

        val request = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer ${pairing.credential}")
            .build()

        val client = TlsCompatHttpClient.get(this)
        webSocket = client.newWebSocket(request, SignalingSocketListener(pairing))
    }

    private inner class SignalingSocketListener(
        private val pairing: PairedServerConfig
    ) : WebSocketListener() {

        override fun onOpen(ws: WebSocket, response: Response) {
            mainHandler.post {
                if (!serviceRunning || webSocket !== ws) return@post
                reconnectAttempt = 0
                hasConnectedOnce = true

                val selection = CameraBackendSelector.selectRearCamera(this@SurveillanceService)
                val abis = Build.SUPPORTED_ABIS?.joinToString(",") ?: Build.CPU_ABI
                val hello = JSONObject()
                    .put("type", "device_hello")
                    .put("appVersion", "1.0.0")
                    .put("sdkInt", Build.VERSION.SDK_INT)
                    .put("abi", abis)
                    .put("cameraBackend", selection.backend.wireName)
                ws.send(hello.toString())

                mainHandler.removeCallbacks(appPingRunnable)
                mainHandler.postDelayed(appPingRunnable, 25_000L)

                updateStateAndNotification(
                    SurveillanceState.DISPONIBLE,
                    "Disponible con pantalla bloqueada. Cámara trasera en reposo."
                )
            }
        }

        override fun onMessage(ws: WebSocket, text: String) {
            mainHandler.post {
                if (!serviceRunning || webSocket !== ws) return@post
                handleServerMessage(ws, pairing, text)
            }
        }

        override fun onMessage(ws: WebSocket, bytes: ByteString) {
            // El J5 nunca procesa tramas binarias entrantes
        }

        override fun onClosing(ws: WebSocket, code: Int, reason: String) {
            ws.close(code, reason)
        }

        override fun onClosed(ws: WebSocket, code: Int, reason: String) {
            mainHandler.post {
                if (webSocket !== ws) return@post
                webSocket = null
                mainHandler.removeCallbacks(appPingRunnable)
                stopActiveCameraStream()

                if (!serviceRunning) return@post

                if (code == 4003) {
                    // Credencial revocada por el propietario
                    vault.clearPairing()
                    stopSurveillanceCleanly(
                        SurveillanceState.SIN_VINCULAR,
                        "El propietario revocó este J5 desde la web.",
                        keepAvailableLabel = false
                    )
                    return@post
                }

                scheduleProgressiveReconnect("Conexión cerrada ($code). Reintentando…")
            }
        }

        override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
            mainHandler.post {
                if (webSocket !== ws) return@post
                webSocket = null
                mainHandler.removeCallbacks(appPingRunnable)
                stopActiveCameraStream()

                if (!serviceRunning) return@post

                val httpCode = response?.code
                if (httpCode == 401 || httpCode == 403) {
                    vault.clearPairing()
                    stopSurveillanceCleanly(
                        SurveillanceState.SIN_VINCULAR,
                        "Credencial rechazada o revocada por el servidor.",
                        keepAvailableLabel = false
                    )
                    return@post
                }

                val netHint = if (!isNetworkConnected()) {
                    "Esperando recuperación de Wi-Fi…"
                } else {
                    "Sin respuesta del servidor (${t.javaClass.simpleName})."
                }
                scheduleProgressiveReconnect(netHint)
            }
        }
    }

    private fun handleServerMessage(
        ws: WebSocket,
        pairing: PairedServerConfig,
        rawJson: String
    ) {
        val msg = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return
        }

        when (msg.optString("type")) {
            "welcome" -> {
                // Confirmado por el servidor
            }
            "revoked" -> {
                vault.clearPairing()
                stopSurveillanceCleanly(
                    SurveillanceState.SIN_VINCULAR,
                    "Vinculación revocada desde el visor web.",
                    keepAvailableLabel = false
                )
            }
            "start_stream" -> {
                val streamId = msg.optString("streamId")
                val mode = msg.optString("mode", "webrtc")
                val stunUrl = msg.optString("stunUrl", pairing.stunUrl)
                    .ifBlank { CredentialVault.DEFAULT_STUN }

                if (streamId.isBlank()) return
                startRequestedCameraStream(ws, streamId, mode, stunUrl)
            }
            "webrtc_answer" -> {
                val streamId = msg.optString("streamId")
                val sdp = msg.optString("sdp")
                if (streamId == activeStreamId && sdp.isNotBlank()) {
                    activeWebRtc?.applyRemoteAnswer(sdp)
                }
            }
            "webrtc_ice" -> {
                val streamId = msg.optString("streamId")
                val candidate = msg.optString("candidate")
                val sdpMid = if (msg.isNull("sdpMid")) null else msg.optString("sdpMid")
                val sdpMLineIndex = msg.optInt("sdpMLineIndex", 0)
                if (streamId == activeStreamId && candidate.isNotBlank()) {
                    activeWebRtc?.addRemoteIceCandidate(candidate, sdpMid, sdpMLineIndex)
                }
            }
            "stop_stream" -> {
                stopActiveCameraStream()
                if (serviceRunning && webSocket != null) {
                    updateStateAndNotification(
                        SurveillanceState.DISPONIBLE,
                        "Directo finalizado. Cámara trasera liberada."
                    )
                }
            }
        }
    }

    private fun startRequestedCameraStream(
        ws: WebSocket,
        streamId: String,
        mode: String,
        stunUrl: String
    ) {
        stopActiveCameraStream()
        activeStreamId = streamId

        if (mode == "relay") {
            updateStateAndNotification(
                SurveillanceState.TRANSMITIENDO,
                "Transmitiendo en calidad reducida (WSS 320×240, 3 FPS).",
                streamMode = "relay"
            )
            val relay = WssJpegSessionController(
                appContext = applicationContext,
                streamId = streamId,
                sendBinaryFrame = { packet ->
                    val currentWs = webSocket
                    if (currentWs === ws && activeStreamId == streamId) {
                        currentWs.send(packet.toByteString(0, packet.size))
                    } else {
                        false
                    }
                },
                getQueueSizeBytes = { ws.queueSize() },
                onStreamFatalError = { failedId, errMsg ->
                    mainHandler.post { handleStreamFailure(ws, failedId, errMsg) }
                }
            )
            activeWssRelay = relay
            relay.start()
        } else {
            updateStateAndNotification(
                SurveillanceState.TRANSMITIENDO,
                "Transmitiendo en directo (WebRTC 640×480).",
                streamMode = "webrtc"
            )
            val rtc = WebRtcSessionController(
                appContext = applicationContext,
                streamId = streamId,
                stunUrl = stunUrl,
                onLocalOffer = { id, sdp ->
                    if (activeStreamId == id && webSocket === ws) {
                        val payload = JSONObject()
                            .put("type", "webrtc_offer")
                            .put("streamId", id)
                            .put("sdp", sdp)
                        ws.send(payload.toString())
                    }
                },
                onLocalIceCandidate = { id, cand: IceCandidate ->
                    if (activeStreamId == id && webSocket === ws) {
                        val payload = JSONObject()
                            .put("type", "webrtc_ice")
                            .put("streamId", id)
                            .put("candidate", cand.sdp)
                            .put("sdpMid", cand.sdpMid ?: JSONObject.NULL)
                            .put("sdpMLineIndex", cand.sdpMLineIndex)
                        ws.send(payload.toString())
                    }
                },
                onStreamFatalError = { failedId, errMsg ->
                    mainHandler.post { handleStreamFailure(ws, failedId, errMsg) }
                }
            )
            activeWebRtc = rtc
            rtc.start()
        }
    }

    private fun handleStreamFailure(ws: WebSocket, failedStreamId: String, errMsg: String) {
        if (activeStreamId != failedStreamId) return
        stopActiveCameraStream()

        if (webSocket === ws) {
            val errJson = JSONObject()
                .put("type", "stream_error")
                .put("streamId", failedStreamId)
                .put("message", errMsg)
            ws.send(errJson.toString())

            updateStateAndNotification(
                SurveillanceState.DISPONIBLE,
                "Cámara liberada tras aviso: $errMsg"
            )
        }
    }

    private fun stopActiveCameraStream() {
        activeStreamId = null

        val rtc = activeWebRtc
        activeWebRtc = null
        rtc?.stop()

        val relay = activeWssRelay
        activeWssRelay = null
        relay?.stop()
    }

    private fun scheduleProgressiveReconnect(reason: String) {
        if (!serviceRunning) return
        mainHandler.removeCallbacks(reconnectRunnable)

        val baseSec = minOf(60, 2 * (1 shl minOf(reconnectAttempt, 5)))
        val jitterMs = Random.nextLong(0L, 1200L)
        val delayMs = baseSec * 1000L + jitterMs
        reconnectAttempt += 1

        updateStateAndNotification(
            SurveillanceState.RECONECTANDO,
            "$reason Próximo intento en ${baseSec}s."
        )
        mainHandler.postDelayed(reconnectRunnable, delayMs)
    }

    private fun stopSurveillanceCleanly(
        finalState: SurveillanceState,
        detail: String,
        keepAvailableLabel: Boolean
    ) {
        serviceRunning = false
        mainHandler.removeCallbacks(reconnectRunnable)
        mainHandler.removeCallbacks(appPingRunnable)

        stopActiveCameraStream()
        closeCurrentSocketOnly()
        unregisterConnectivityWatcher()
        releasePowerResources()

        val effectiveState = when {
            !vault.isPaired() -> SurveillanceState.SIN_VINCULAR
            finalState == SurveillanceState.ERROR -> SurveillanceState.ERROR
            keepAvailableLabel -> SurveillanceState.DISPONIBLE
            else -> SurveillanceState.DISPONIBLE
        }
        val effectiveDetail = if (vault.isPaired() && finalState != SurveillanceState.ERROR) {
            "Vigilancia desactivada. Pulsa «Activar vigilancia» para quedar disponible."
        } else {
            detail
        }

        SurveillanceStateBus.update(
            state = effectiveState,
            detail = effectiveDetail,
            serviceActive = false,
            streamMode = null
        )

        @Suppress("DEPRECATION")
        stopForeground(true)
        stopSelf()
    }

    private fun closeCurrentSocketOnly() {
        val ws = webSocket
        webSocket = null
        if (ws != null) {
            try {
                ws.close(1000, "service_stop")
            } catch (_: Exception) {
            }
        }
    }

    private fun acquirePowerResources() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "J5Cam:SignalingWakeLock"
                ).apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Exception) {
        }

        try {
            if (wifiLock == null) {
                @Suppress("DEPRECATION")
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                @Suppress("DEPRECATION")
                wifiLock = wm.createWifiLock(
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                    "J5Cam:SignalingWifiLock"
                ).apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun releasePowerResources() {
        try {
            wakeLock?.let {
                if (it.isHeld) it.release()
            }
        } catch (_: Exception) {
        }
        wakeLock = null

        try {
            wifiLock?.let {
                if (it.isHeld) it.release()
            }
        } catch (_: Exception) {
        }
        wifiLock = null
    }

    @Suppress("DEPRECATION")
    private fun registerConnectivityWatcher() {
        if (networkReceiverRegistered) return
        try {
            registerReceiver(
                networkReceiver,
                IntentFilter(ConnectivityManager.CONNECTIVITY_ACTION)
            )
            networkReceiverRegistered = true
        } catch (_: Exception) {
        }
    }

    private fun unregisterConnectivityWatcher() {
        if (!networkReceiverRegistered) return
        networkReceiverRegistered = false
        try {
            unregisterReceiver(networkReceiver)
        } catch (_: Exception) {
        }
    }

    @Suppress("DEPRECATION")
    private fun isNetworkConnected(): Boolean {
        return try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val info = cm.activeNetworkInfo
            info != null && info.isConnected
        } catch (_: Exception) {
            true
        }
    }

    private fun updateStateAndNotification(
        state: SurveillanceState,
        detail: String,
        streamMode: String? = null
    ) {
        SurveillanceStateBus.update(
            state = state,
            detail = detail,
            serviceActive = serviceRunning,
            streamMode = streamMode
        )

        if (serviceRunning) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIFICATION_ID, buildNotification("${state.labelEs}: $detail"))
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Mantiene J5Cam disponible con la pantalla bloqueada."
                setShowBadge(false)
            }
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(contentText: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val contentPending = PendingIntent.getActivity(this, 0, openIntent, pendingFlags)

        val stopIntent = Intent(this, SurveillanceService::class.java).apply {
            action = ACTION_STOP_SURVEILLANCE
        }
        val stopPending = PendingIntent.getService(this, 1, stopIntent, pendingFlags)

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_camera)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(contentText))
            .setContentIntent(contentPending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(
                android.R.drawable.ic_media_pause,
                getString(R.string.notif_action_stop),
                stopPending
            )
            .build()
    }

    private fun toWebSocketUrl(serverUrl: String): String? {
        val clean = serverUrl.trim().trimEnd('/')
        return when {
            clean.startsWith("https://", ignoreCase = true) ->
                "wss://${clean.substring("https://".length)}/ws?role=device"
            clean.startsWith("http://", ignoreCase = true) ->
                "ws://${clean.substring("http://".length)}/ws?role=device"
            else -> null
        }
    }

    companion object {
        const val ACTION_START_SURVEILLANCE = "com.j5cam.app.action.START_SURVEILLANCE"
        const val ACTION_STOP_SURVEILLANCE = "com.j5cam.app.action.STOP_SURVEILLANCE"
        private const val CHANNEL_ID = "j5cam_surveillance_channel"
        private const val NOTIFICATION_ID = 5001
    }
}
