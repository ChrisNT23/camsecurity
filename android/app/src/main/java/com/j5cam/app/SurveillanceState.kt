package com.j5cam.app

import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet

enum class SurveillanceState(val labelEs: String) {
    SIN_VINCULAR("Sin vincular"),
    CONECTANDO("Conectando"),
    DISPONIBLE("Disponible"),
    TRANSMITIENDO("Transmitiendo"),
    RECONECTANDO("Reconectando"),
    ERROR("Error")
}

data class SurveillanceSnapshot(
    val state: SurveillanceState,
    val detail: String,
    val serviceActive: Boolean,
    val streamMode: String? = null
)

object SurveillanceStateBus {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(SurveillanceSnapshot) -> Unit>()

    @Volatile
    private var currentSnapshot = SurveillanceSnapshot(
        state = SurveillanceState.SIN_VINCULAR,
        detail = "Vincula este Samsung Galaxy J5 desde el visor web privado.",
        serviceActive = false,
        streamMode = null
    )

    fun current(): SurveillanceSnapshot = currentSnapshot

    fun update(
        state: SurveillanceState,
        detail: String,
        serviceActive: Boolean,
        streamMode: String? = null
    ) {
        val next = SurveillanceSnapshot(state, detail, serviceActive, streamMode)
        currentSnapshot = next
        mainHandler.post {
            for (listener in listeners) {
                listener(next)
            }
        }
    }

    fun addListener(listener: (SurveillanceSnapshot) -> Unit) {
        listeners.add(listener)
        mainHandler.post { listener(currentSnapshot) }
    }

    fun removeListener(listener: (SurveillanceSnapshot) -> Unit) {
        listeners.remove(listener)
    }
}
