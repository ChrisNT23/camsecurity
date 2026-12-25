#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$androidDir = Join-Path $repoRoot "android"

$sdkRoot = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA\Android\Sdk" }
if (-not (Test-Path $sdkRoot)) {
    Write-Error "No se encontró Android SDK en $sdkRoot. Define ANDROID_HOME."
}
$env:ANDROID_HOME = $sdkRoot

Set-Location $androidDir
try {
    Write-Host "=== Compilando APK de depuración (:app:assembleDebug) ===" -ForegroundColor Cyan
    & .\gradlew.bat :app:assembleDebug --no-daemon
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $apkPath = Join-Path $androidDir "app\build\outputs\apk\debug\app-debug.apk"
    if (-not (Test-Path $apkPath)) {
        Write-Error "No se encontró el APK generado en $apkPath"
    }
    Write-Host "[OK] APK generado en: $apkPath" -ForegroundColor Green

    # Verificar dispositivos ADB conectados
    $adbPath = Join-Path $sdkRoot "platform-tools\adb.exe"
    if (Test-Path $adbPath) {
        $rawDevices = & $adbPath devices
        $authorized = @($rawDevices | Select-Object -Skip 1 | Where-Object { $_ -match "\s+device$" })

        if ($authorized.Count -eq 1) {
            $serial = ($authorized[0] -split "\s+")[0]
            $model = (& $adbPath -s $serial shell getprop ro.product.model).Trim()
            $abiList = (& $adbPath -s $serial shell getprop ro.product.cpu.abilist).Trim()
            Write-Host "Un único dispositivo autorizado detectado ($model, ABIs: $abiList). Instalando APK..." -ForegroundColor Cyan
            & .\gradlew.bat :app:installDebug --no-daemon
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            Write-Host "[OK] J5Cam instalado en $model ($serial)." -ForegroundColor Green
        } elseif ($authorized.Count -gt 1) {
            Write-Host "[AVISO] Hay múltiples dispositivos ADB conectados ($($authorized.Count)). Desconecta los demás para instalar automáticamente en el J5." -ForegroundColor Yellow
        } else {
            Write-Host "[INFO] Ningún J5 conectado por USB. Conéctalo con Depuración USB activa y vuelve a ejecutar este script para instalar." -ForegroundColor Yellow
        }
    }
} finally {
    Set-Location $repoRoot
}
