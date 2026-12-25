plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.j5cam.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.j5cam.app"
        // Samsung Galaxy J5 con Android 6.0.1 = API 23 (sin overrides de manifiesto)
        minSdk = 23
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"

        // Incluir explícitamente armeabi-v7a (32 bits del Galaxy J5 en Android 6.0.1) y arm64-v8a
        ndk {
            abiFilters += listOf("armeabi-v7a", "arm64-v8a")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8)
    }
}

dependencies {
    // Versiones fijadas y verificadas con minSdk <= 23 y soporte armeabi-v7a real
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // WebRTC M104: última rama estable con soporte nativo NDK para Android 6.0 (API 23) y armeabi-v7a
    implementation("io.github.webrtc-sdk:android:104.5112.09")
}
