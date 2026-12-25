package com.j5cam.app

import android.content.Context
import okhttp3.OkHttpClient
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Cliente HTTP/WSS con validación TLS estricta compatible con Android 6.0.1 (API 23).
 *
 * Android 6.0.1 ignora <network-security-config> (introducido en API 24) y su almacén
 * de fábrica de 2015/2016 carece de las raíces modernas ISRG Root X1/X2 (Let's Encrypt)
 * y GTS Root R1..R4 (Google Trust Services, usadas por Render).
 *
 * Esta clase combina las CA del sistema del dispositivo con las raíces públicas oficiales
 * incluidas en res/raw/modern_root_cas.pem usando TrustManagerFactory estándar (PKIX) y
 * verificación estricta de nombre de host RFC 2818. NUNCA desactiva la validación TLS.
 */
object TlsCompatHttpClient {
    @Volatile
    private var sharedClient: OkHttpClient? = null

    fun get(context: Context): OkHttpClient {
        val existing = sharedClient
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val secondCheck = sharedClient
            if (secondCheck != null) {
                return secondCheck
            }
            val built = buildValidatedClient(context.applicationContext)
            sharedClient = built
            return built
        }
    }

    private fun buildValidatedClient(appContext: Context): OkHttpClient {
        val trustManager = createCombinedSystemAndModernTrustManager(appContext)
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf(trustManager), SecureRandom())

        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private fun createCombinedSystemAndModernTrustManager(
        appContext: Context
    ): X509TrustManager {
        val combinedKeyStore = KeyStore.getInstance(KeyStore.getDefaultType())
        combinedKeyStore.load(null, null)

        // 1. Cargar todas las autoridades certificadoras confiables del sistema Android
        val defaultTmf = TrustManagerFactory.getInstance(
            TrustManagerFactory.getDefaultAlgorithm()
        )
        defaultTmf.init(null as KeyStore?)
        var sysIndex = 0
        for (tm in defaultTmf.trustManagers) {
            if (tm is X509TrustManager) {
                for (cert in tm.acceptedIssuers) {
                    combinedKeyStore.setCertificateEntry("system_ca_${sysIndex++}", cert)
                }
            }
        }

        // 2. Añadir raíces públicas oficiales modernas (ISRG Root X1/X2, GTS Root R1..R4, DigiCert G2)
        val certFactory = CertificateFactory.getInstance("X.509")
        appContext.resources.openRawResource(R.raw.modern_root_cas).use { inputStream ->
            val certs = certFactory.generateCertificates(inputStream)
            var modernIndex = 0
            for (cert in certs) {
                if (cert is X509Certificate) {
                    combinedKeyStore.setCertificateEntry("modern_ca_${modernIndex++}", cert)
                }
            }
        }

        val combinedTmf = TrustManagerFactory.getInstance(
            TrustManagerFactory.getDefaultAlgorithm()
        )
        combinedTmf.init(combinedKeyStore)

        val x509Tm = combinedTmf.trustManagers
            .filterIsInstance<X509TrustManager>()
            .firstOrNull()
            ?: throw IllegalStateException("No se encontró X509TrustManager válido.")

        return x509Tm
    }
}
