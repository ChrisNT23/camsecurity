package com.j5cam.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.view.TextureView
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var vault: CredentialVault
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private lateinit var tvStateBadge: TextView
    private lateinit var tvCameraBackendInfo: TextView
    private lateinit var tvStatusDetail: TextView
    private lateinit var btnStartSurveillance: Button
    private lateinit var btnStopSurveillance: Button

    private lateinit var switchLocalPreview: SwitchCompat
    private lateinit var textureLocalPreview: TextureView
    private lateinit var tvPreviewHint: TextView

    private lateinit var etServerUrl: EditText
    private lateinit var etPairingCode: EditText
    private lateinit var btnPairDevice: Button
    private lateinit var btnClearPairing: Button

    private var previewController: LocalPreviewController? = null
    private var pendingActionAfterPermission: (() -> Unit)? = null
    private var updatingPreviewSwitchProgrammatically = false

    private val stateListener: (SurveillanceSnapshot) -> Unit = { snapshot ->
        renderSnapshot(snapshot)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        vault = CredentialVault(this)
        bindViews()
        setupPreviewController()
        populateInitialFields()
    }

    override fun onStart() {
        super.onStart()
        SurveillanceStateBus.addListener(stateListener)
    }

    override fun onPause() {
        super.onPause()
        // Cerrar vista previa local al bloquear pantalla o salir de la Activity
        if (previewController?.isPreviewActive == true) {
            previewController?.stopPreview("Vista previa pausada. Cámara liberada.")
        }
        setPreviewSwitchSilently(false)
    }

    override fun onStop() {
        SurveillanceStateBus.removeListener(stateListener)
        super.onStop()
    }

    override fun onDestroy() {
        previewController?.dispose()
        ioExecutor.shutdown()
        super.onDestroy()
    }

    private fun bindViews() {
        tvStateBadge = findViewById(R.id.tvStateBadge)
        tvCameraBackendInfo = findViewById(R.id.tvCameraBackendInfo)
        tvStatusDetail = findViewById(R.id.tvStatusDetail)
        btnStartSurveillance = findViewById(R.id.btnStartSurveillance)
        btnStopSurveillance = findViewById(R.id.btnStopSurveillance)

        switchLocalPreview = findViewById(R.id.switchLocalPreview)
        textureLocalPreview = findViewById(R.id.textureLocalPreview)
        tvPreviewHint = findViewById(R.id.tvPreviewHint)

        etServerUrl = findViewById(R.id.etServerUrl)
        etPairingCode = findViewById(R.id.etPairingCode)
        btnPairDevice = findViewById(R.id.btnPairDevice)
        btnClearPairing = findViewById(R.id.btnClearPairing)

        btnStartSurveillance.setOnClickListener {
            ensureCameraPermissionThen {
                startSurveillanceServiceFromVisibleUi()
            }
        }

        btnStopSurveillance.setOnClickListener {
            stopSurveillanceService()
        }

        btnPairDevice.setOnClickListener {
            redeemPairingCode()
        }

        btnClearPairing.setOnClickListener {
            clearLocalPairing()
        }

        switchLocalPreview.setOnCheckedChangeListener { _, isChecked ->
            if (updatingPreviewSwitchProgrammatically) return@setOnCheckedChangeListener
            if (isChecked) {
                if (CameraArbitrator.isLiveStreamHoldingCamera) {
                    setPreviewSwitchSilently(false)
                    Toast.makeText(
                        this,
                        "No se puede abrir la vista previa mientras se transmite en directo.",
                        Toast.LENGTH_SHORT
                    ).show()
                    return@setOnCheckedChangeListener
                }
                ensureCameraPermissionThen {
                    activateLocalPreview()
                }
            } else {
                deactivateLocalPreview()
            }
        }
    }

    private fun setupPreviewController() {
        previewController = LocalPreviewController(
            context = this,
            textureView = textureLocalPreview,
            onPreviewStopped = { reason ->
                runOnUiThread {
                    setPreviewSwitchSilently(false)
                    textureLocalPreview.visibility = View.GONE
                    tvPreviewHint.visibility = View.VISIBLE
                    tvPreviewHint.text = reason
                }
            }
        )

        textureLocalPreview.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(
                surface: SurfaceTexture,
                width: Int,
                height: Int
            ) {
                if (switchLocalPreview.isChecked && !CameraArbitrator.isLiveStreamHoldingCamera) {
                    previewController?.startPreview()
                }
            }

            override fun onSurfaceTextureSizeChanged(
                surface: SurfaceTexture,
                width: Int,
                height: Int
            ) = Unit

            override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
                previewController?.stopPreview()
                return true
            }

            override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit
        }
    }

    private fun populateInitialFields() {
        val lastUrl = vault.getLastServerUrl()
        if (lastUrl.isNotBlank()) {
            etServerUrl.setText(lastUrl)
        }

        val selection = CameraBackendSelector.selectRearCamera(this)
        val abis = Build.SUPPORTED_ABIS?.firstOrNull() ?: Build.CPU_ABI
        tvCameraBackendInfo.text = "Cámara: ${selection.backend.wireName.uppercase()} · $abis"

        if (!vault.isPaired()) {
            SurveillanceStateBus.update(
                state = SurveillanceState.SIN_VINCULAR,
                detail = "Ingresa la URL del servidor y el código de vinculación generado en la web.",
                serviceActive = false
            )
        } else if (!SurveillanceStateBus.current().serviceActive) {
            SurveillanceStateBus.update(
                state = SurveillanceState.DISPONIBLE,
                detail = "Dispositivo vinculado. Pulsa «Activar vigilancia» para quedar disponible.",
                serviceActive = false
            )
        }
    }

    private fun activateLocalPreview() {
        textureLocalPreview.visibility = View.VISIBLE
        tvPreviewHint.visibility = View.GONE
        if (textureLocalPreview.isAvailable) {
            val started = previewController?.startPreview() ?: false
            if (!started) {
                setPreviewSwitchSilently(false)
                textureLocalPreview.visibility = View.GONE
                tvPreviewHint.visibility = View.VISIBLE
            }
        }
    }

    private fun deactivateLocalPreview() {
        previewController?.stopPreview("Vista previa apagada. La cámara permanece liberada.")
        textureLocalPreview.visibility = View.GONE
        tvPreviewHint.visibility = View.VISIBLE
        tvPreviewHint.text = getString(R.string.preview_inactive_hint)
    }

    private fun setPreviewSwitchSilently(checked: Boolean) {
        updatingPreviewSwitchProgrammatically = true
        switchLocalPreview.isChecked = checked
        updatingPreviewSwitchProgrammatically = false
    }

    private fun ensureCameraPermissionThen(action: () -> Unit) {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED

        if (granted) {
            action()
            return
        }

        pendingActionAfterPermission = action
        // Solo solicita CAMERA (nunca micrófono ni almacenamiento)
        ActivityCompat.requestPermissions(
            this,
            arrayOf(Manifest.permission.CAMERA),
            REQ_CAMERA_PERMISSION
        )
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_CAMERA_PERMISSION) return

        val action = pendingActionAfterPermission
        pendingActionAfterPermission = null

        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            action?.invoke()
        } else {
            setPreviewSwitchSilently(false)
            SurveillanceStateBus.update(
                state = SurveillanceState.ERROR,
                detail = "Se requiere permiso de cámara para transmitir video bajo demanda.",
                serviceActive = SurveillanceStateBus.current().serviceActive
            )
        }
    }

    private fun startSurveillanceServiceFromVisibleUi() {
        if (!vault.isPaired()) {
            Toast.makeText(
                this,
                "Primero vincula el J5 con la URL y el código de vinculación.",
                Toast.LENGTH_SHORT
            ).show()
            return
        }

        val serviceIntent = Intent(this, SurveillanceService::class.java).apply {
            action = SurveillanceService.ACTION_START_SURVEILLANCE
        }
        ContextCompat.startForegroundService(this, serviceIntent)
    }

    private fun stopSurveillanceService() {
        val stopIntent = Intent(this, SurveillanceService::class.java).apply {
            action = SurveillanceService.ACTION_STOP_SURVEILLANCE
        }
        startService(stopIntent)
    }

    private fun redeemPairingCode() {
        val rawUrl = CredentialVault.normalizeServerUrl(etServerUrl.text.toString())
        val rawCode = etPairingCode.text.toString().trim()

        if (!rawUrl.startsWith("https://", ignoreCase = true) &&
            !rawUrl.startsWith("http://", ignoreCase = true)
        ) {
            SurveillanceStateBus.update(
                state = SurveillanceState.ERROR,
                detail = "Ingresa una URL de servidor válida (ej. https://tu-app.onrender.com).",
                serviceActive = false
            )
            return
        }

        if (rawCode.replace("-", "").replace(" ", "").length != 8) {
            SurveillanceStateBus.update(
                state = SurveillanceState.ERROR,
                detail = "Ingresa el código temporal de 8 caracteres generado en el visor web.",
                serviceActive = false
            )
            return
        }

        btnPairDevice.isEnabled = false
        SurveillanceStateBus.update(
            state = SurveillanceState.CONECTANDO,
            detail = "Canjeando código de vinculación de forma segura…",
            serviceActive = false
        )

        val deviceModelName = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
            .ifBlank { "Samsung Galaxy J5" }

        ioExecutor.execute {
            try {
                val payload = JSONObject()
                    .put("code", rawCode)
                    .put("deviceName", deviceModelName)

                val body = payload.toString()
                    .toRequestBody("application/json; charset=utf-8".toMediaType())

                val req = Request.Builder()
                    .url("$rawUrl/api/devices/pair")
                    .post(body)
                    .build()

                val client = TlsCompatHttpClient.get(this)
                client.newCall(req).execute().use { resp ->
                    val respText = resp.body?.string() ?: "{}"
                    val json = try {
                        JSONObject(respText)
                    } catch (_: Exception) {
                        JSONObject()
                    }

                    if (!resp.isSuccessful) {
                        val errMsg = json.optString(
                            "error",
                            "No se pudo vincular (HTTP ${resp.code})."
                        )
                        runOnUiThread {
                            btnPairDevice.isEnabled = true
                            SurveillanceStateBus.update(
                                state = SurveillanceState.ERROR,
                                detail = errMsg,
                                serviceActive = false
                            )
                        }
                        return@execute
                    }

                    val deviceId = json.getString("deviceId")
                    val deviceName = json.optString("deviceName", deviceModelName)
                    val credential = json.getString("credential")
                    val stunUrl = json.optString("stunUrl", CredentialVault.DEFAULT_STUN)

                    vault.savePairing(
                        PairedServerConfig(
                            serverUrl = rawUrl,
                            deviceId = deviceId,
                            deviceName = deviceName,
                            credential = credential,
                            stunUrl = stunUrl
                        )
                    )

                    runOnUiThread {
                        btnPairDevice.isEnabled = true
                        etPairingCode.setText("")
                        SurveillanceStateBus.update(
                            state = SurveillanceState.DISPONIBLE,
                            detail = "J5 vinculado con éxito. Pulsa «Activar vigilancia» para iniciar.",
                            serviceActive = false
                        )
                        Toast.makeText(
                            this,
                            "Dispositivo vinculado y protegido en Android Keystore.",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    btnPairDevice.isEnabled = true
                    SurveillanceStateBus.update(
                        state = SurveillanceState.ERROR,
                        detail = "Error TLS/red al conectar con el servidor: ${e.message ?: "fallo"}",
                        serviceActive = false
                    )
                }
            }
        }
    }

    private fun clearLocalPairing() {
        if (SurveillanceStateBus.current().serviceActive) {
            stopSurveillanceService()
        }
        vault.clearPairing()
        SurveillanceStateBus.update(
            state = SurveillanceState.SIN_VINCULAR,
            detail = "Vinculación local eliminada. Genera un nuevo código en la web si deseas reconectar.",
            serviceActive = false
        )
    }

    private fun renderSnapshot(snapshot: SurveillanceSnapshot) {
        val paired = vault.isPaired()
        val effectiveState = if (!paired && snapshot.state != SurveillanceState.CONECTANDO &&
            snapshot.state != SurveillanceState.ERROR
        ) {
            SurveillanceState.SIN_VINCULAR
        } else {
            snapshot.state
        }

        tvStateBadge.text = effectiveState.labelEs
        tvStatusDetail.text = snapshot.detail

        val badgeBg = tvStateBadge.background
        if (badgeBg is GradientDrawable) {
            val colorRes = when (effectiveState) {
                SurveillanceState.SIN_VINCULAR -> R.color.border_subtle
                SurveillanceState.CONECTANDO,
                SurveillanceState.RECONECTANDO -> R.color.accent_amber
                SurveillanceState.DISPONIBLE -> R.color.accent_green
                SurveillanceState.TRANSMITIENDO -> R.color.accent_red
                SurveillanceState.ERROR -> R.color.accent_red
            }
            badgeBg.setColor(ContextCompat.getColor(this, colorRes))
        }

        btnStartSurveillance.isEnabled = paired && !snapshot.serviceActive
        btnStopSurveillance.isEnabled = snapshot.serviceActive
        btnClearPairing.isEnabled = paired

        // Impedir abrir la vista previa local mientras la transmisión en vivo ocupa la cámara
        val streamingNow = effectiveState == SurveillanceState.TRANSMITIENDO
        switchLocalPreview.isEnabled = !streamingNow
        if (streamingNow && switchLocalPreview.isChecked) {
            setPreviewSwitchSilently(false)
        }
    }

    companion object {
        private const val REQ_CAMERA_PERMISSION = 2301
    }
}
