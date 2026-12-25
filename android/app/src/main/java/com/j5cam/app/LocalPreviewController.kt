package com.j5cam.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.SurfaceTexture
import android.hardware.Camera
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import android.view.TextureView

/**
 * Controlador de vista previa local opcional para ajustar la posición física del J5.
 * Nunca abre la cámara si hay una transmisión en directo activa, y la libera de inmediato
 * si el propietario solicita el directo o la pantalla pasa a segundo plano.
 */
class LocalPreviewController(
    private val context: Context,
    private val textureView: TextureView,
    private val onPreviewStopped: (String) -> Unit
) {
    @Suppress("DEPRECATION")
    private var camera1: Camera? = null

    private var camera2Device: CameraDevice? = null
    private var camera2Session: CameraCaptureSession? = null
    private var camera2Surface: Surface? = null
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null

    @Volatile
    var isPreviewActive: Boolean = false
        private set

    private val forceReleaseHook: () -> Unit = {
        stopPreview("Vista previa liberada para iniciar transmisión en directo.")
    }

    init {
        CameraArbitrator.registerPreviewStopHook(forceReleaseHook)
    }

    fun dispose() {
        CameraArbitrator.unregisterPreviewStopHook(forceReleaseHook)
        stopPreview("Vista previa cerrada.")
    }

    fun startPreview(): Boolean {
        synchronized(CameraArbitrator.cameraLock) {
            if (CameraArbitrator.isLiveStreamHoldingCamera) {
                onPreviewStopped("La cámara está ocupada transmitiendo en vivo.")
                return false
            }
            if (isPreviewActive) {
                return true
            }

            val surfaceTexture = textureView.surfaceTexture ?: return false
            val selection = CameraBackendSelector.selectRearCamera(context)

            return try {
                if (selection.backend == CameraBackend.CAMERA2 && selection.camera2Id != null) {
                    startCamera2Preview(selection.camera2Id, surfaceTexture)
                } else {
                    startCamera1Preview(selection.camera1Index, surfaceTexture)
                }
                isPreviewActive = true
                true
            } catch (e: Exception) {
                stopPreviewInternal()
                onPreviewStopped("No se pudo abrir la vista previa: ${e.message ?: "error"}")
                false
            }
        }
    }

    fun stopPreview(reason: String = "Vista previa desactivada. Cámara liberada.") {
        val wasActive: Boolean
        synchronized(CameraArbitrator.cameraLock) {
            wasActive = isPreviewActive
            stopPreviewInternal()
        }
        if (wasActive) {
            onPreviewStopped(reason)
        }
    }

    @Suppress("DEPRECATION")
    private fun startCamera1Preview(cameraIndex: Int, surfaceTexture: SurfaceTexture) {
        val cam = Camera.open(cameraIndex)
        camera1 = cam
        val params = cam.parameters
        val supported = params.supportedPreviewSizes
        val chosen = supported?.firstOrNull { it.width == 640 && it.height == 480 }
            ?: supported?.firstOrNull()
        if (chosen != null) {
            params.setPreviewSize(chosen.width, chosen.height)
        }
        val focusModes = params.supportedFocusModes
        if (focusModes != null && focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO)) {
            params.focusMode = Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO
        }
        cam.parameters = params
        cam.setDisplayOrientation(90)
        cam.setPreviewTexture(surfaceTexture)
        cam.startPreview()
    }

    @SuppressLint("MissingPermission")
    private fun startCamera2Preview(cameraId: String, surfaceTexture: SurfaceTexture) {
        val thread = HandlerThread("J5CamLocalPreview").apply { start() }
        val handler = Handler(thread.looper)
        bgThread = thread
        bgHandler = handler

        surfaceTexture.setDefaultBufferSize(640, 480)
        val surface = Surface(surfaceTexture)
        camera2Surface = surface

        val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        manager.openCamera(
            cameraId,
            object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    synchronized(CameraArbitrator.cameraLock) {
                        if (CameraArbitrator.isLiveStreamHoldingCamera || !isPreviewActive) {
                            camera.close()
                            return
                        }
                        camera2Device = camera
                        try {
                            val reqBuilder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                            reqBuilder.addTarget(surface)
                            @Suppress("DEPRECATION")
                            camera.createCaptureSession(
                                listOf(surface),
                                object : CameraCaptureSession.StateCallback() {
                                    override fun onConfigured(session: CameraCaptureSession) {
                                        synchronized(CameraArbitrator.cameraLock) {
                                            if (camera2Device == null || !isPreviewActive) {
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
                                                // Ignorar al cerrar
                                            }
                                        }
                                    }

                                    override fun onConfigureFailed(session: CameraCaptureSession) {
                                        stopPreview("Error configurando vista previa Camera2.")
                                    }
                                },
                                handler
                            )
                        } catch (_: Exception) {
                            stopPreview("Error iniciando sesión Camera2.")
                        }
                    }
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    stopPreview("Cámara desconectada.")
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    stopPreview("Error de cámara ($error).")
                }
            },
            handler
        )
    }

    @Suppress("DEPRECATION")
    private fun stopPreviewInternal() {
        isPreviewActive = false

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
            camera2Surface?.release()
        } catch (_: Exception) {
        }
        camera2Surface = null

        try {
            bgThread?.quitSafely()
        } catch (_: Exception) {
        }
        bgThread = null
        bgHandler = null

        val cam1 = camera1
        camera1 = null
        if (cam1 != null) {
            try {
                cam1.stopPreview()
            } catch (_: Exception) {
            }
            try {
                cam1.release()
            } catch (_: Exception) {
            }
        }
    }
}
