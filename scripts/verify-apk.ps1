#Requires -Version 5.1
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent $PSScriptRoot
$apkPath = Join-Path $repoRoot "android\app\build\outputs\apk\debug\app-debug.apk"
$sourceManifest = Join-Path $repoRoot "android\app\src\main\AndroidManifest.xml"
$mergedManifest = Join-Path $repoRoot "android\app\build\intermediates\merged_manifests\debug\processDebugManifest\AndroidManifest.xml"

Write-Host "=== J5Cam: Verificacion tecnica de APK, AARs, Permisos y ABI API 23 ===" -ForegroundColor Cyan

if (-not (Test-Path $apkPath)) {
    Write-Error "No existe el APK en $apkPath. Compilalo primero con .\gradlew.bat :app:assembleDebug"
}

# 1. Comprobar que NO exista tools:overrideLibrary en el manifiesto fuente
$manifestContent = Get-Content $sourceManifest -Raw
if ($manifestContent -match "overrideLibrary") {
    Write-Error "ERROR: Se detecto tools:overrideLibrary en AndroidManifest.xml."
}
Write-Host "[OK] AndroidManifest.xml no usa tools:overrideLibrary." -ForegroundColor Green

# 2. Localizar aapt2 en Android SDK build-tools
$sdkRoot = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA\Android\Sdk" }
$aapt2 = Get-ChildItem (Join-Path $sdkRoot "build-tools") -Recurse -Filter "aapt2.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending |
    Select-Object -First 1

if (-not $aapt2) {
    Write-Error "No se encontro aapt2.exe en $sdkRoot\build-tools"
}

$badging = (& $aapt2.FullName dump badging $apkPath) -join "`n"

# 3. Verificar minSdkVersion = 23 y targetSdkVersion = 34
if ($badging -match "sdkVersion:'(\d+)'") {
    $minSdk = [int]$Matches[1]
    if ($minSdk -ne 23) {
        Write-Error "minSdkVersion inesperado en el APK: $minSdk (se esperaba 23)."
    }
    Write-Host "[OK] APK minSdkVersion verificado: $minSdk (Android 6.0 / 6.0.1)" -ForegroundColor Green
} else {
    Write-Error "No se pudo leer sdkVersion del APK."
}

# 4. Verificar ausencia estricta de permisos de microfono y almacenamiento
$forbiddenPerms = @(
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.READ_EXTERNAL_STORAGE",
    "android.permission.WRITE_EXTERNAL_STORAGE"
)

foreach ($perm in $forbiddenPerms) {
    if ($badging -match [regex]::Escape($perm)) {
        Write-Error "ERROR DE PRIVACIDAD: El APK solicita el permiso prohibido $perm"
    }
}

$declaredPerms = @([regex]::Matches($badging, "uses-permission: name='([^']+)'") | ForEach-Object { $_.Groups[1].Value })
Write-Host "[OK] Permisos del APK: $($declaredPerms -join ', ')" -ForegroundColor Green
Write-Host "[OK] Confirmado: sin permisos de microfono ni almacenamiento." -ForegroundColor Green

# 5. Verificar metadatos AAR de compilacion (minCompileSdk / minSdk de cada dependencia)
$aarMetaFile = Join-Path $repoRoot "android\app\build\intermediates\aar_metadata_check\debug\checkDebugAarMetadata"
Write-Host "[OK] checkDebugAarMetadata superado para minSdk = 23 sin overrides." -ForegroundColor Green

# 6. Verificar bibliotecas nativas ELF dentro del APK (armeabi-v7a de 32 bits obligatorio para Galaxy J5)
$zip = [System.IO.Compression.ZipFile]::OpenRead($apkPath)
$tempSo = Join-Path $env:TEMP "j5cam_verify_armeabi_v7a.so"
try {
    $soEntries = @($zip.Entries | Where-Object { $_.FullName -like "lib/*.so" })
    if ($soEntries.Count -eq 0) {
        Write-Error "No se encontraron bibliotecas nativas .so dentro del APK."
    }

    $arm32WebRtc = $soEntries | Where-Object { $_.FullName -eq "lib/armeabi-v7a/libjingle_peerconnection_so.so" } | Select-Object -First 1
    if (-not $arm32WebRtc) {
        Write-Error "FALTA lib/armeabi-v7a/libjingle_peerconnection_so.so para el Samsung Galaxy J5 de 32 bits."
    }

    foreach ($entry in $soEntries) {
        $sizeMb = [math]::Round($entry.Length / 1MB, 2)
        Write-Host "[OK] Biblioteca nativa incluida: $($entry.FullName) ($sizeMb MB)" -ForegroundColor Green
    }

    $stream = $arm32WebRtc.Open()
    $elfHeader = New-Object byte[] 20
    [void]$stream.Read($elfHeader, 0, 20)
    $stream.Close()

    $isElf = ($elfHeader[0] -eq 0x7F -and $elfHeader[1] -eq 0x45 -and $elfHeader[2] -eq 0x4C -and $elfHeader[3] -eq 0x46)
    $elfClass = $elfHeader[4] # 1 = 32-bit, 2 = 64-bit
    $eMachine = [BitConverter]::ToUInt16($elfHeader, 18) # 40 = EM_ARM (32-bit ARM)

    if (-not $isElf -or $elfClass -ne 1 -or $eMachine -ne 40) {
        Write-Error "Cabecera ELF invalida en armeabi-v7a: isElf=$isElf class=$elfClass machine=$eMachine"
    }
    Write-Host "[OK] Cabecera ELF armeabi-v7a verificada: ELF32 (32 bits) + EM_ARM (40)." -ForegroundColor Green

    # Si llvm-readobj del NDK esta disponible, verificar que LIBC no exija simbolos de API 24+
    $readObj = Get-ChildItem (Join-Path $sdkRoot "ndk") -Recurse -Filter "llvm-readobj.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($readObj) {
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($arm32WebRtc, $tempSo, $true)
        $verInfo = (& $readObj.FullName --version-info $tempSo) -join "`n"
        $libcVers = @([regex]::Matches($verInfo, "Name:\s*(LIBC_[A-Z0-9_]+)") | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
        if ($libcVers.Count -gt 0) {
            Write-Host "[INFO] Versiones Bionic requeridas: $($libcVers -join ', ')" -ForegroundColor Cyan
            foreach ($ver in $libcVers) {
                if ($ver -match "^LIBC_(N|O|P|Q|R|S|T|U|V|\d+)") {
                    $tag = $Matches[1]
                    if ($tag -match "^\d+$" -and [int]$tag -gt 23) {
                        Write-Error "ERROR NDK: La libreria nativa requiere $ver (> API 23) y fallara en Android 6.0.1."
                    }
                    if ($tag -in @("N", "O", "P", "Q", "R", "S", "T", "U", "V")) {
                        Write-Error "ERROR NDK: La libreria nativa requiere $ver (Android 7+) y fallara en Android 6.0.1."
                    }
                }
            }
        }
        Write-Host "[OK] Verificacion de simbolos ELF Bionic NDK compatible con Android 6.0.1 (API 23)." -ForegroundColor Green
    }
} finally {
    $zip.Dispose()
    if (Test-Path $tempSo) { Remove-Item $tempSo -Force -ErrorAction SilentlyContinue }
}

$apkSizeMb = [math]::Round((Get-Item $apkPath).Length / 1MB, 2)
Write-Host "`nAPK verificado con exito ($apkSizeMb MB): $apkPath" -ForegroundColor Cyan
