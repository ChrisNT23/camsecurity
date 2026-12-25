package com.j5cam.app

import android.content.Context
import android.hardware.Camera
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import org.webrtc.Camera2Enumerator
import java.util.concurrent.CopyOnWriteArraySet

enum class CameraBackend(val wireName: String) {
    CAMERA2("camera2"),
    CAMERA1("camera1")
}

data class RearCameraSelection(
    val backend: CameraBackend,
    val camera2Id: String?,
    val camera1Index: Int,
    val sensorOrientation: Int
)

/**
 * Verifica soporte real de Camera2 en la cámara trasera y usa Camera1 como alternativa.
 * En el Samsung Galaxy J5 (Android 6.0.1), el nivel de hardware suele ser LEGACY;
 * en dispositivos LEGACY se selecciona Camera1 automáticamente para evitar fallos del shim API 23.
 */
object CameraBackendSelector {
    @Suppress("DEPRECATION")
    fun selectRearCamera(context: Context): RearCameraSelection {
        val appContext = context.applicationContext
        val cam1Pair = findRearCamera1IndexAndOrientation()

        try {
            val manager = appContext.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            if (Camera2Enumerator.isSupported(appContext)) {
                for (id in manager.cameraIdList) {
                    val chars = manager.getCameraCharacteristics(id)
                    val facing = chars.get(CameraCharacteristics.LENS_FACING)
                    if (facing != CameraCharacteristics.LENS_FACING_BACK) {
                        continue
                    }
                    val level = chars.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL)
                    val nonLegacy = level == CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_FULL ||
                        level == CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LIMITED ||
                        level == CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_3

                    if (nonLegacy) {
                        val sensorOrientation =
                            chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
                        return RearCameraSelection(
                            backend = CameraBackend.CAMERA2,
                            camera2Id = id,
                            camera1Index = cam1Pair.first,
                            sensorOrientation = sensorOrientation
                        )
                    }
                }
            }
        } catch (_: Exception) {
            // Si CameraManager falla en ROM personalizada/Samsung, caer limpiamente a Camera1
        }

        return RearCameraSelection(
            backend = CameraBackend.CAMERA1,
            camera2Id = null,
            camera1Index = cam1Pair.first,
            sensorOrientation = cam1Pair.second
        )
    }

    @Suppress("DEPRECATION")
    private fun findRearCamera1IndexAndOrientation(): Pair<Int, Int> {
        return try {
            val count = Camera.getNumberOfCameras()
            val info = Camera.CameraInfo()
            for (i in 0 until count) {
                Camera.getCameraInfo(i, info)
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) {
                    return Pair(i, info.orientation)
                }
            }
            Pair(0, 90)
        } catch (_: Exception) {
            Pair(0, 90)
        }
    }
}

/**
 * Árbitro global de cámara para impedir que la vista previa local y la transmisión en vivo
 * abran la cámara simultáneamente. La transmisión en directo tiene prioridad exclusiva.
 */
object CameraArbitrator {
    val cameraLock = Any()
    private val previewStopHooks = CopyOnWriteArraySet<() -> Unit>()

    @Volatile
    var isLiveStreamHoldingCamera: Boolean = false
        private set

    fun registerPreviewStopHook(hook: () -> Unit) {
        previewStopHooks.add(hook)
    }

    fun unregisterPreviewStopHook(hook: () -> Unit) {
        previewStopHooks.remove(hook)
    }

    fun acquireForLiveStream() {
        isLiveStreamHoldingCamera = true
        for (hook in previewStopHooks) {
            try {
                hook.invoke()
            } catch (_: Exception) {
                // Ignorar
            }
        }
    }

    fun releaseFromLiveStream() {
        isLiveStreamHoldingCamera = false
    }
}
