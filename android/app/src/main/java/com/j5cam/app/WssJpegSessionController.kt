package com.j5cam.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.SurfaceTexture
import android.graphics.YuvImage
import android.hardware.Camera
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import okhttp3.WebSocket
import okio.ByteString.Companion.toByteString
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Respaldo WSS de fotogramas JPEG binarios (modo «Ver con calidad reducida»).
 * - Resolución base: 320 x 240 a 3 FPS (~333 ms por fotograma).
 * - Tope estricto de tráfico: 500 kbps (62,500 bytes/s).
 * - Descarta fotogramas atrasados si la cola WebSocket o el codificador están ocupados.
 * - Nunca almacena imágenes en memoria persistente ni en almacenamiento local.
 */
class WssJpegSessionController(
    private val appContext: Context,
    private val streamId: String,
    private val sendBinaryFrame: (ByteArray) -> Boolean,
    private val getQueueSizeBytes: () -> Long,
    private val onStreamFatalError: (String, String) -> Unit
) {
    private val stopped = AtomicBoolean(false)
    private val encodingBusy = AtomicBoolean(false)

    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null

    @Suppress("DEPRECATION")
    private var camera1: Camera? = null
    private var dummySurfaceTexture: SurfaceTexture? = null

    private var camera2Device: CameraDevice? = null
    private var camera2Session: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null

    private var captureWidth = TARGET_WIDTH
    private var captureHeight = TARGET_HEIGHT
    private var sensorOrientation = 90

    private var lastFrameSentElapsedMs = 0L
    private var sequenceNumber = 0
    private var jpegQuality = INITIAL_JPEG_QUALITY

    private var windowStartedElapsedMs = 0L
    private var windowBytesSent = 0

    fun start() {
        val thread = HandlerThread("J5CamWssRelay").apply { start() }
        val handler = Handler(thread.looper)
        captureThread = thread
        captureHandler = handler

        handler.post {
            if (stopped.get()) return@post
            try {
                CameraArbitrator.acquireForLiveStream()
                synchronized(CameraArbitrator.cameraLock) {
                    val selection = CameraBackendSelector.selectRearCamera(appContext)
                    sensorOrientation = selection.sensorOrientation
                    if (selection.backend == CameraBackend.CAMERA2 && selection.camera2Id != null) {
                        startCamera2Relay(selection.camera2Id, handler)
                    } else {
                        startCamera1Relay(selection.camera1Index)
                    }
                }
            } catch (e: Exception) {
                val msg = "No se pudo abrir la cámara para el modo WSS: ${e.message ?: "error"}"
                stop()
                onStreamFatalError(streamId, msg)
            }
        }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) {
            return
        }
        val handler = captureHandler
        if (handler != null) {
            handler.post {
                releaseAllCameraResources()
            }
        } else {
            releaseAllCameraResources()
        }
    }

    @Suppress("DEPRECATION")
    private fun startCamera1Relay(cameraIndex: Int) {
        val cam = Camera.open(cameraIndex)
        camera1 = cam

        val params = cam.parameters
        params.previewFormat = ImageFormat.NV21

        val supported = params.supportedPreviewSizes
        val chosen = supported?.firstOrNull { it.width == TARGET_WIDTH && it.height == TARGET_HEIGHT }
            ?: supported?.minByOrNull {
                kotlin.math.abs(it.width - TARGET_WIDTH) + kotlin.math.abs(it.height - TARGET_HEIGHT)
            }

        captureWidth = chosen?.width ?: TARGET_WIDTH
        captureHeight = chosen?.height ?: TARGET_HEIGHT
        params.setPreviewSize(captureWidth, captureHeight)

        // Limitar rango FPS de hardware al mínimo compatible para reducir temperatura en el J5
        val fpsRanges = params.supportedPreviewFpsRange
        val lowRange = fpsRanges?.minByOrNull { it[Camera.Parameters.PREVIEW_FPS_MAX_INDEX] }
        if (lowRange != null) {
            params.setPreviewFpsRange(
                lowRange[Camera.Parameters.PREVIEW_FPS_MIN_INDEX],
                lowRange[Camera.Parameters.PREVIEW_FPS_MAX_INDEX]
            )
        }

        cam.parameters = params

        // SurfaceTexture sin pantalla: indispensable en Android 6.0.1 para recibir frames con pantalla bloqueada
        val dummyTex = SurfaceTexture(10)
        dummySurfaceTexture = dummyTex
        cam.setPreviewTexture(dummyTex)

        val bufferSize = (captureWidth * captureHeight * ImageFormat.getBitsPerPixel(ImageFormat.NV21)) / 8
        cam.addCallbackBuffer(ByteArray(bufferSize))
        cam.addCallbackBuffer(ByteArray(bufferSize))

        cam.setPreviewCallbackWithBuffer { data, cameraInstance ->
            if (stopped.get() || data == null) {
                return@setPreviewCallbackWithBuffer
            }
            try {
                maybeEncodeAndSendNv21(data, captureWidth, captureHeight)
            } finally {
                if (!stopped.get()) {
                    try {
                        cameraInstance.addCallbackBuffer(data)
                    } catch (_: Exception) {
                    }
                }
            }
        }

        cam.startPreview()
    }

    @SuppressLint("MissingPermission")
    private fun startCamera2Relay(cameraId: String, handler: Handler) {
        val reader = ImageReader.newInstance(
            TARGET_WIDTH,
            TARGET_HEIGHT,
            ImageFormat.YUV_420_888,
            2
        )
        imageReader = reader
        captureWidth = TARGET_WIDTH
        captureHeight = TARGET_HEIGHT

        reader.setOnImageAvailableListener(
            { imgReader ->
                val image = try {
                    imgReader.acquireLatestImage()
                } catch (_: Exception) {
                    null
                } ?: return@setOnImageAvailableListener

                try {
                    if (!stopped.get() && shouldCaptureNextFrame()) {
                        val nv21 = yuv420888ToNv21(image)
                        maybeEncodeAndSendNv21(nv21, image.width, image.height)
                    }
                } finally {
                    image.close()
                }
            },
            handler
        )

        val manager = appContext.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        manager.openCamera(
            cameraId,
            object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    if (stopped.get()) {
                        camera.close()
                        return
                    }
                    camera2Device = camera
                    try {
                        val reqBuilder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                        reqBuilder.addTarget(reader.surface)
                        @Suppress("DEPRECATION")
                        camera.createCaptureSession(
                            listOf(reader.surface),
                            object : CameraCaptureSession.StateCallback() {
                                override fun onConfigured(session: CameraCaptureSession) {
                                    if (stopped.get()) {
                                        session.close()
                                        return
                                    }
                                    camera2Session = session
                                    try {
                                        session.setRepeatingRequest(
                                            reqBuilder.build(),
                                            null,
                                            handler
                                        )
                                    } catch (_: Exception) {
                                    }
                                }

                                override fun onConfigureFailed(session: CameraCaptureSession) {
                                    onStreamFatalError(streamId, "Fallo configurando sesión Camera2 WSS.")
                                }
                            },
                            handler
                        )
                    } catch (e: Exception) {
                        onStreamFatalError(streamId, "Error Camera2 WSS: ${e.message}")
                    }
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    onStreamFatalError(streamId, "Cámara trasera desconectada.")
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    onStreamFatalError(streamId, "Error de cámara trasera ($error).")
                }
            },
            handler
        )
    }

    private fun shouldCaptureNextFrame(): Boolean {
        val now = SystemClock.elapsedRealtime()
        if (now - lastFrameSentElapsedMs < MIN_FRAME_INTERVAL_MS) {
            return false
        }
        // Si OkHttp tiene > 32 KB pendientes de envío, descartar fotograma inmediatamente
        if (getQueueSizeBytes() > MAX_WS_QUEUE_BYTES) {
            return false
        }
        return true
    }

    private fun maybeEncodeAndSendNv21(nv21: ByteArray, width: Int, height: Int) {
        if (!shouldCaptureNextFrame()) {
            return
        }
        if (!encodingBusy.compareAndSet(false, true)) {
            return
        }

        try {
            val now = SystemClock.elapsedRealtime()
            if (now - windowStartedElapsedMs >= 1000L) {
                windowStartedElapsedMs = now
                windowBytesSent = 0
            }

            val yuvImage = YuvImage(nv21, ImageFormat.NV21, width, height, null)
            val rawOut = ByteArrayOutputStream(16_384)
            yuvImage.compressToJpeg(Rect(0, 0, width, height), jpegQuality, rawOut)
            var jpegBytes = rawOut.toByteArray()
            var outWidth = width
            var outHeight = height

            // Si el sensor trasero está rotado (p.ej. 90° en retrato), orientar el fotograma 320x240
            if (sensorOrientation == 90 || sensorOrientation == 270) {
                val decoded = BitmapFactory.decodeByteArray(jpegBytes, 0, jpegBytes.size)
                if (decoded != null) {
                    val matrix = Matrix().apply { postRotate(sensorOrientation.toFloat()) }
                    val rotated = Bitmap.createBitmap(
                        decoded,
                        0,
                        0,
                        decoded.width,
                        decoded.height,
                        matrix,
                        false
                    )
                    if (rotated !== decoded) {
                        decoded.recycle()
                    }
                    val rotOut = ByteArrayOutputStream(16_384)
                    rotated.compress(Bitmap.CompressFormat.JPEG, jpegQuality, rotOut)
                    outWidth = rotated.width
                    outHeight = rotated.height
                    rotated.recycle()
                    jpegBytes = rotOut.toByteArray()
                }
            }

            val packetSize = HEADER_BYTES + jpegBytes.size

            // Respetar tope estricto de 500 kbps (62,500 bytes/s) y tamaño máximo de trama
            if (
                packetSize > MAX_FRAME_PACKET_BYTES ||
                windowBytesSent + packetSize > MAX_BYTES_PER_SECOND
            ) {
                // Reducir calidad JPEG dinámicamente para el siguiente fotograma y descartar el actual
                jpegQuality = (jpegQuality - 6).coerceAtLeast(MIN_JPEG_QUALITY)
                return
            }

            // Ajustar calidad suavemente según margen de ancho de banda
            if (packetSize > 16_000 && jpegQuality > MIN_JPEG_QUALITY) {
                jpegQuality = (jpegQuality - 3).coerceAtLeast(MIN_JPEG_QUALITY)
            } else if (packetSize < 8_000 && jpegQuality < MAX_JPEG_QUALITY) {
                jpegQuality = (jpegQuality + 2).coerceAtMost(MAX_JPEG_QUALITY)
            }

            sequenceNumber += 1
            val packet = ByteArray(packetSize)
            val header = ByteBuffer.wrap(packet, 0, HEADER_BYTES)
            header.put(0x4A.toByte()) // 'J'
            header.put(0x35.toByte()) // '5'
            header.putInt(sequenceNumber)
            header.putShort(outWidth.toShort())
            header.putShort(outHeight.toShort())
            header.put(jpegQuality.toByte())
            header.put(0x00.toByte())
            System.arraycopy(jpegBytes, 0, packet, HEADER_BYTES, jpegBytes.size)

            if (sendBinaryFrame(packet)) {
                lastFrameSentElapsedMs = now
                windowBytesSent += packetSize
            }
        } catch (_: Exception) {
            // Descartar fotograma defectuoso sin interrumpir el hilo
        } finally {
            encodingBusy.set(false)
        }
    }

    private fun yuv420888ToNv21(image: Image): ByteArray {
        val width = image.width
        val height = image.height
        val ySize = width * height
        val uvSize = width * height / 2
        val nv21 = ByteArray(ySize + uvSize)

        val yPlane = image.planes[0]
        val uPlane = image.planes[1]
        val vPlane = image.planes[2]

        val yBuffer = yPlane.buffer
        val yRowStride = yPlane.rowStride
        var pos = 0
        for (row in 0 until height) {
            yBuffer.position(row * yRowStride)
            yBuffer.get(nv21, pos, width)
            pos += width
        }

        val uBuffer = uPlane.buffer
        val vBuffer = vPlane.buffer
        val uvRowStride = uPlane.rowStride
        val uvPixelStride = uPlane.pixelStride
        val chromaHeight = height / 2
        val chromaWidth = width / 2

        for (row in 0 until chromaHeight) {
            for (col in 0 until chromaWidth) {
                val vuIndex = row * uvRowStride + col * uvPixelStride
                nv21[pos++] = vBuffer.get(vuIndex)
                nv21[pos++] = uBuffer.get(vuIndex)
            }
        }

        return nv21
    }

    @Suppress("DEPRECATION")
    private fun releaseAllCameraResources() {
        synchronized(CameraArbitrator.cameraLock) {
            try {
                camera2Session?.stopRepeating()
            } catch (_: Exception) {
            }
            try {
                camera2Session?.close()
            } catch (_: Exception) {
            }
            camera2Session = null

            try {
                camera2Device?.close()
            } catch (_: Exception) {
            }
            camera2Device = null

            try {
                imageReader?.close()
            } catch (_: Exception) {
            }
            imageReader = null

            val cam = camera1
            camera1 = null
            if (cam != null) {
                try {
                    cam.setPreviewCallbackWithBuffer(null)
                } catch (_: Exception) {
                }
                try {
                    cam.stopPreview()
                } catch (_: Exception) {
                }
                try {
                    cam.release()
                } catch (_: Exception) {
                }
            }

            try {
                dummySurfaceTexture?.release()
            } catch (_: Exception) {
            }
            dummySurfaceTexture = null

            CameraArbitrator.releaseFromLiveStream()
        }

        try {
            captureThread?.quitSafely()
        } catch (_: Exception) {
        }
        captureThread = null
        captureHandler = null
    }

    companion object {
        private const val TARGET_WIDTH = 320
        private const val TARGET_HEIGHT = 240
        private const val MIN_FRAME_INTERVAL_MS = 333L // ~3 FPS
        private const val HEADER_BYTES = 12

        private const val MAX_BYTES_PER_SECOND = 62_500 // 500 kbps estrictos
        private const val MAX_FRAME_PACKET_BYTES = 60_000
        private const val MAX_WS_QUEUE_BYTES = 32_768L

        private const val INITIAL_JPEG_QUALITY = 52
        private const val MIN_JPEG_QUALITY = 30
        private const val MAX_JPEG_QUALITY = 58
    }
}
