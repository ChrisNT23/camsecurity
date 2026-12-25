package com.j5cam.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class PairedServerConfig(
    val serverUrl: String,
    val deviceId: String,
    val deviceName: String,
    val credential: String,
    val stunUrl: String
)

/**
 * Almacena la credencial revocable cifrada con AES-GCM dentro de AndroidKeyStore (nativo desde API 23).
 * Nunca persiste la credencial en texto plano ni registra secretos en Logcat.
 */
class CredentialVault(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(
        PREFS_NAME,
        Context.MODE_PRIVATE
    )

    fun isPaired(): Boolean {
        return !prefs.getString(KEY_SERVER_URL, null).isNullOrBlank() &&
            !prefs.getString(KEY_CIPHERTEXT, null).isNullOrBlank() &&
            !prefs.getString(KEY_IV, null).isNullOrBlank()
    }

    fun getLastServerUrl(): String {
        return prefs.getString(KEY_SERVER_URL, "") ?: ""
    }

    fun savePairing(config: PairedServerConfig) {
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val ivBytes = cipher.iv
        val cipherBytes = cipher.doFinal(
            config.credential.toByteArray(StandardCharsets.UTF_8)
        )

        prefs.edit()
            .putString(KEY_SERVER_URL, normalizeServerUrl(config.serverUrl))
            .putString(KEY_DEVICE_ID, config.deviceId)
            .putString(KEY_DEVICE_NAME, config.deviceName)
            .putString(KEY_STUN_URL, config.stunUrl)
            .putString(KEY_IV, Base64.encodeToString(ivBytes, Base64.NO_WRAP))
            .putString(KEY_CIPHERTEXT, Base64.encodeToString(cipherBytes, Base64.NO_WRAP))
            .apply()
    }

    fun loadPairing(): PairedServerConfig? {
        val serverUrl = prefs.getString(KEY_SERVER_URL, null) ?: return null
        val deviceId = prefs.getString(KEY_DEVICE_ID, null) ?: return null
        val deviceName = prefs.getString(KEY_DEVICE_NAME, "Samsung Galaxy J5") ?: "Samsung Galaxy J5"
        val stunUrl = prefs.getString(KEY_STUN_URL, DEFAULT_STUN) ?: DEFAULT_STUN
        val ivB64 = prefs.getString(KEY_IV, null) ?: return null
        val cipherB64 = prefs.getString(KEY_CIPHERTEXT, null) ?: return null

        return try {
            val secretKey = getOrCreateSecretKey()
            val iv = Base64.decode(ivB64, Base64.NO_WRAP)
            val cipherBytes = Base64.decode(cipherB64, Base64.NO_WRAP)

            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, iv))
            val plainBytes = cipher.doFinal(cipherBytes)
            val credential = String(plainBytes, StandardCharsets.UTF_8)

            PairedServerConfig(
                serverUrl = serverUrl,
                deviceId = deviceId,
                deviceName = deviceName,
                credential = credential,
                stunUrl = stunUrl
            )
        } catch (_: Exception) {
            null
        }
    }

    fun clearPairing() {
        val lastUrl = getLastServerUrl()
        prefs.edit()
            .clear()
            .putString(KEY_SERVER_URL, lastUrl)
            .apply()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        if (existing != null) {
            return existing.secretKey
        }

        val keyGenerator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE
        )

        return try {
            keyGenerator.init(buildKeySpec(256))
            keyGenerator.generateKey()
        } catch (_: Exception) {
            // Respaldo a AES-128-GCM si el proveedor TEE de un firmware API 23 limita AES-256
            keyGenerator.init(buildKeySpec(128))
            keyGenerator.generateKey()
        }
    }

    private fun buildKeySpec(keySizeBits: Int): KeyGenParameterSpec {
        return KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setKeySize(keySizeBits)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "j5cam_device_credential_aes_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val PREFS_NAME = "j5cam_secure_prefs"

        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_STUN_URL = "stun_url"
        private const val KEY_IV = "cred_iv"
        private const val KEY_CIPHERTEXT = "cred_ciphertext"

        const val DEFAULT_STUN = "stun:stun.cloudflare.com:3478"

        fun normalizeServerUrl(rawUrl: String): String {
            return rawUrl.trim().trimEnd('/')
        }
    }
}
