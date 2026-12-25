package com.j5cam.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraEnumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SoftwareVideoDecoderFactory
import org.webrtc.SoftwareVideoEncoderFactory
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCodecInfo
import org.webrtc.VideoEncoder
import org.webrtc.VideoEncoderFactory
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Fábrica de codificación compatible con Safari (VP8 y H.264 Baseline) que NO asume
 * codificación por hardware en el Samsung Galaxy J5 (Android 6.0.1, Snapdragon 410):
 * prioriza codificación por software confiable o envuelve codificadores con fallback automático.
 */
private class SafeApi23VideoEncoderFactory(
    eglContext: EglBase.Context
) : VideoEncoderFactory {
    private val softwareFactory = SoftwareVideoEncoderFactory()
    private val defaultFactory = DefaultVideoEncoderFactory(
        eglContext,
        /* enableIntelVp8Encoder = */ false,
        /* enableH264HighProfile = */ false
    )

    override fun createEncoder(codecInfo: VideoCodecInfo): VideoEncoder? {
        // En API 23 no asumimos codificación OMX por hardware: priorizamos SoftwareVideoEncoderFactory
        // (VP8 libvpx compatible con Safari) y delegamos el resto a DefaultVideoEncoderFactory
        // (que ya incluye internamente fallback por software).
        val swEncoder = softwareFactory.createEncoder(codecInfo)
        if (swEncoder != null) {
            return swEncoder
        }
        return try {
            defaultFactory.createEncoder(codecInfo)
        } catch (_: Exception) {
            null
        }
    }

    override fun getSupportedCodecs(): Array<VideoCodecInfo> {
        val result = LinkedHashMap<String, VideoCodecInfo>()
        for (codec in softwareFactory.supportedCodecs) {
            if (isSafariCompatible(codec)) {
                result[codecKey(codec)] = codec
            }
        }
        for (codec in defaultFactory.supportedCodecs) {
            if (isSafariCompatible(codec)) {
                val key = codecKey(codec)
                if (!result.containsKey(key)) {
                    result[key] = codec
                }
            }
        }
        return result.values.toTypedArray()
    }

    private fun isSafariCompatible(codec: VideoCodecInfo): Boolean {
        val upper = codec.name.uppercase()
        return upper == "VP8" || upper == "H264"
    }

    private fun codecKey(codec: VideoCodecInfo): String {
        val profile = codec.params["profile-level-id"] ?: ""
        return "${codec.name.uppercase()}:$profile"
    }
}

class WebRtcSessionController(
    private val appContext: Context,
    private val streamId: String,
    private val stunUrl: String,
    private val onLocalOffer: (String, String) -> Unit,
    private val onLocalIceCandidate: (String, IceCandidate) -> Unit,
    private val onStreamFatalError: (String, String) -> Unit
) {
    private val executor = Executors.newSingleThreadScheduledExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val stopped = AtomicBoolean(false)

    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var videoCapturer: CameraVideoCapturer? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var peerConnection: PeerConnection? = null

    private var qualityMonitorFuture: ScheduledFuture<*>? = null
    private var disconnectTimeoutFuture: ScheduledFuture<*>? = null
    private var currentQualityTier = 0 // 0=640x480@12, 1=480x360@10, 2=320x240@10
    private var consecutiveLimitationChecks = 0

    fun start() {
        executor.execute {
            if (stopped.get()) return@execute
            try {
                CameraArbitrator.acquireForLiveStream()
                synchronized(CameraArbitrator.cameraLock) {
                    initAndStartInternal()
                }
            } catch (e: Exception) {
                val msg = "Error iniciando WebRTC en el J5: ${e.message ?: "fallo desconocido"}"
                stop()
                mainHandler.post { onStreamFatalError(streamId, msg) }
            }
        }
    }

    fun applyRemoteAnswer(sdp: String) {
        executor.execute {
            if (stopped.get()) return@execute
            val pc = peerConnection ?: return@execute
            val desc = SessionDescription(SessionDescription.Type.ANSWER, sdp)
            pc.setRemoteDescription(
                object : SimpleSdpObserver() {
                    override fun onSetFailure(error: String?) {
                        mainHandler.post {
                            onStreamFatalError(
                                streamId,
                                "Error aplicando respuesta SDP: ${error ?: "inválida"}"
                            )
                        }
                    }
                },
                desc
            )
        }
    }

    fun addRemoteIceCandidate(candidate: String, sdpMid: String?, sdpMLineIndex: Int) {
        executor.execute {
            if (stopped.get()) return@execute
            val pc = peerConnection ?: return@execute
            try {
                pc.addIceCandidate(IceCandidate(sdpMid, sdpMLineIndex, candidate))
            } catch (_: Exception) {
                // Ignorar candidatos inválidos
            }
        }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) {
            return
        }
        executor.execute {
            qualityMonitorFuture?.cancel(false)
            qualityMonitorFuture = null
            disconnectTimeoutFuture?.cancel(false)
            disconnectTimeoutFuture = null

            synchronized(CameraArbitrator.cameraLock) {
                try {
                    videoCapturer?.stopCapture()
                } catch (_: Exception) {
                }
                try {
                    videoCapturer?.dispose()
                } catch (_: Exception) {
                }
                videoCapturer = null

                try {
                    videoTrack?.dispose()
                } catch (_: Exception) {
                }
                videoTrack = null

                try {
                    videoSource?.dispose()
                } catch (_: Exception) {
                }
                videoSource = null

                try {
                    surfaceTextureHelper?.dispose()
                } catch (_: Exception) {
                }
                surfaceTextureHelper = null

                try {
                    peerConnection?.close()
                } catch (_: Exception) {
                }
                try {
                    peerConnection?.dispose()
                } catch (_: Exception) {
                }
                peerConnection = null

                try {
                    factory?.dispose()
                } catch (_: Exception) {
                }
                factory = null

                try {
                    eglBase?.release()
                } catch (_: Exception) {
                }
                eglBase = null

                CameraArbitrator.releaseFromLiveStream()
            }
            executor.shutdown()
        }
    }

    private fun initAndStartInternal() {
        ensurePeerConnectionFactoryInitialized(appContext)

        val egl = EglBase.create()
        eglBase = egl

        val pcFactory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(SafeApi23VideoEncoderFactory(egl.eglBaseContext))
            .setVideoDecoderFactory(SoftwareVideoDecoderFactory())
            .createPeerConnectionFactory()
        factory = pcFactory

        val selection = CameraBackendSelector.selectRearCamera(appContext)
        val enumerator: CameraEnumerator = if (selection.backend == CameraBackend.CAMERA2) {
            Camera2Enumerator(appContext)
        } else {
            // captureToTexture=false evita problemas de texturas OMX en Android 6.0.1
            Camera1Enumerator(false)
        }

        val rearDeviceName = enumerator.deviceNames.firstOrNull { enumerator.isBackFacing(it) }
            ?: enumerator.deviceNames.firstOrNull()
            ?: throw IllegalStateException("No se encontró cámara trasera en el dispositivo.")

        val capturer = enumerator.createCapturer(rearDeviceName, null)
            ?: throw IllegalStateException("No se pudo crear el capturador de cámara trasera.")
        videoCapturer = capturer

        val texHelper = SurfaceTextureHelper.create("J5CamWebRtcCapture", egl.eglBaseContext)
        surfaceTextureHelper = texHelper

        val source = pcFactory.createVideoSource(capturer.isScreencast)
        videoSource = source
        capturer.initialize(texHelper, appContext, source.capturerObserver)

        // Arranque inicial requerido: 640 x 480 a 12 FPS (dentro del rango 10-15 FPS)
        capturer.startCapture(INITIAL_WIDTH, INITIAL_HEIGHT, INITIAL_FPS)

        val track = pcFactory.createVideoTrack("j5cam_video_0", source)
        track.setEnabled(true)
        videoTrack = track

        val iceServers = listOf(
            PeerConnection.IceServer.builder(stunUrl).createIceServer()
        )
        val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy =
                PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }

        val pc = pcFactory.createPeerConnection(rtcConfig, createPeerObserver())
            ?: throw IllegalStateException("No se pudo inicializar PeerConnection.")
        peerConnection = pc

        // Solo video SEND_ONLY (sin audio)
        val transceiverInit = RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
        )
        val transceiver = pc.addTransceiver(track, transceiverInit)

        // Limitar bitrate máximo inicial para estabilidad en el procesador Snapdragon 410 y Wi-Fi doméstico
        try {
            val params = transceiver.sender.parameters
            if (params.encodings.isNotEmpty()) {
                params.encodings[0].maxBitrateBps = 600_000
                params.encodings[0].minBitrateBps = 120_000
                params.encodings[0].maxFramerate = INITIAL_FPS
                transceiver.sender.parameters = params
            }
        } catch (_: Exception) {
        }

        // Timeout inicial de conexión ICE (16 s): libera cámara si WebRTC no logra conectar
        scheduleDisconnectWatchdog(16_000L)

        // Monitoreo adaptativo de rendimiento y conexión cada 4 segundos
        qualityMonitorFuture = executor.scheduleWithFixedDelay(
            { checkAndAdaptVideoQuality() },
            4,
            4,
            TimeUnit.SECONDS
        )

        val constraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "false"))
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }

        pc.createOffer(
            object : SimpleSdpObserver() {
                override fun onCreateSuccess(desc: SessionDescription?) {
                    if (desc == null || stopped.get()) return
                    pc.setLocalDescription(
                        object : SimpleSdpObserver() {
                            override fun onSetSuccess() {
                                if (!stopped.get()) {
                                    mainHandler.post { onLocalOffer(streamId, desc.description) }
                                }
                            }

                            override fun onSetFailure(error: String?) {
                                mainHandler.post {
                                    onStreamFatalError(
                                        streamId,
                                        "Fallo fijando oferta SDP local: ${error ?: "error"}"
                                    )
                                }
                            }
                        },
                        desc
                    )
                }

                override fun onCreateFailure(error: String?) {
                    mainHandler.post {
                        onStreamFatalError(
                            streamId,
                            "Fallo creando oferta WebRTC: ${error ?: "error"}"
                        )
                    }
                }
            },
            constraints
        )
    }

    private fun createPeerObserver(): PeerConnection.Observer {
        return object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate?) {
                if (candidate != null && !stopped.get()) {
                    mainHandler.post { onLocalIceCandidate(streamId, candidate) }
                }
            }

            override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
                if (stopped.get() || newState == null) return
                when (newState) {
                    PeerConnection.IceConnectionState.CONNECTED,
                    PeerConnection.IceConnectionState.COMPLETED -> {
                        disconnectTimeoutFuture?.cancel(false)
                        disconnectTimeoutFuture = null
                    }
                    PeerConnection.IceConnectionState.DISCONNECTED -> {
                        // Espera breve de 10 s por fluctuación Wi-Fi; si no vuelve, libera cámara
                        scheduleDisconnectWatchdog(10_000L)
                    }
                    PeerConnection.IceConnectionState.FAILED,
                    PeerConnection.IceConnectionState.CLOSED -> {
                        mainHandler.post {
                            onStreamFatalError(
                                streamId,
                                "Conexión WebRTC finalizada o bloqueada por NAT."
                            )
                        }
                    }
                    else -> Unit
                }
            }

            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(channel: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
        }
    }

    private fun scheduleDisconnectWatchdog(delayMs: Long) {
        disconnectTimeoutFuture?.cancel(false)
        disconnectTimeoutFuture = executor.schedule(
            {
                if (!stopped.get()) {
                    mainHandler.post {
                        onStreamFatalError(
                            streamId,
                            "Tiempo de espera agotado en transmisión WebRTC. Cámara liberada."
                        )
                    }
                }
            },
            delayMs,
            TimeUnit.MILLISECONDS
        )
    }

    private fun checkAndAdaptVideoQuality() {
        val pc = peerConnection ?: return
        if (stopped.get() || currentQualityTier >= 2) return

        pc.getStats { report: RTCStatsReport ->
            executor.execute {
                if (stopped.get()) return@execute
                var constrained = false
                for (stat in report.statsMap.values) {
                    if (stat.type == "outbound-rtp") {
                        val reason = stat.members["qualityLimitationReason"] as? String
                        if (reason == "cpu" || reason == "bandwidth") {
                            constrained = true
                            break
                        }
                    }
                }

                if (constrained) {
                    consecutiveLimitationChecks += 1
                    if (consecutiveLimitationChecks >= 2) {
                        consecutiveLimitationChecks = 0
                        stepDownCaptureQuality()
                    }
                } else {
                    consecutiveLimitationChecks = 0
                }
            }
        }
    }

    private fun stepDownCaptureQuality() {
        val capturer = videoCapturer ?: return
        currentQualityTier += 1
        try {
            if (currentQualityTier == 1) {
                capturer.changeCaptureFormat(480, 360, 10)
            } else if (currentQualityTier >= 2) {
                capturer.changeCaptureFormat(320, 240, 10)
            }
        } catch (_: Exception) {
        }
    }

    private open class SimpleSdpObserver : SdpObserver {
        override fun onCreateSuccess(desc: SessionDescription?) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String?) {}
        override fun onSetFailure(error: String?) {}
    }

    companion object {
        private const val INITIAL_WIDTH = 640
        private const val INITIAL_HEIGHT = 480
        private const val INITIAL_FPS = 12

        @Volatile
        private var factoryInitialized = false

        private fun ensurePeerConnectionFactoryInitialized(appContext: Context) {
            if (factoryInitialized) return
            synchronized(this) {
                if (factoryInitialized) return
                val options = PeerConnectionFactory.InitializationOptions.builder(appContext)
                    .setEnableInternalTracer(false)
                    .createInitializationOptions()
                PeerConnectionFactory.initialize(options)
                factoryInitialized = true
            }
        }
    }
}
