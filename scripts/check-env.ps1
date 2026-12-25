#Requires -Version 5.1
$ErrorActionPreference = "Stop"

Write-Host "=== J5Cam: Verificación de entorno en Windows ===" -ForegroundColor Cyan

$missing = @()

# 1. Node.js y npm
if (Get-Command node -ErrorAction SilentlyContinue) {
    $nodeVer = (& node -v).Trim()
    Write-Host "[OK] Node.js: $nodeVer" -ForegroundColor Green
} else {
    Write-Host "[FALTA] Node.js LTS (>= 20). Descárgalo de https://nodejs.org/" -ForegroundColor Red
    $missing += "Node.js"
}

if (Get-Command npm -ErrorAction SilentlyContinue) {
    $npmVer = (& npm -v).Trim()
    Write-Host "[OK] npm: $npmVer" -ForegroundColor Green
} else {
    Write-Host "[FALTA] npm." -ForegroundColor Red
    $missing += "npm"
}

# 2. Java JDK 17+
if (Get-Command javac -ErrorAction SilentlyContinue) {
    $javacVer = (& javac -version 2>&1 | Select-Object -First 1)
    Write-Host "[OK] JDK: $javacVer" -ForegroundColor Green
} else {
    Write-Host "[FALTA] JDK 17 (Temurin). Descárgalo de https://adoptium.net/" -ForegroundColor Red
    $missing += "JDK 17"
}

# 3. Android SDK y ADB
$sdkRoot = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA\Android\Sdk" }

if (Test-Path $sdkRoot) {
    Write-Host "[OK] Android SDK: $sdkRoot" -ForegroundColor Green
} else {
    Write-Host "[FALTA] Android SDK command-line tools en $sdkRoot." -ForegroundColor Red
    $missing += "Android SDK"
}

$adbPath = Join-Path $sdkRoot "platform-tools\adb.exe"
if (-not (Test-Path $adbPath)) {
    $adbCmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($adbCmd) { $adbPath = $adbCmd.Source }
}

if (Test-Path $adbPath) {
    Write-Host "[OK] ADB: $adbPath" -ForegroundColor Green
    $rawDevices = & $adbPath devices
    $authorized = @($rawDevices | Select-Object -Skip 1 | Where-Object { $_ -match "\s+device$" })

    if ($authorized.Count -eq 0) {
        Write-Host "[INFO] No hay ningún Samsung Galaxy J5 conectado/autorizado por USB actualmente." -ForegroundColor Yellow
    } else {
        foreach ($line in $authorized) {
            $serial = ($line -split "\s+")[0]
            $model = (& $adbPath -s $serial shell getprop ro.product.model).Trim()
            $androidVer = (& $adbPath -s $serial shell getprop ro.build.version.release).Trim()
            $sdkInt = (& $adbPath -s $serial shell getprop ro.build.version.sdk).Trim()
            $abiList = (& $adbPath -s $serial shell getprop ro.product.cpu.abilist).Trim()
            if (-not $abiList) {
                $abiList = (& $adbPath -s $serial shell getprop ro.product.cpu.abi).Trim()
            }
            Write-Host "[DISPOSITIVO] Serial=$serial | Modelo=$model | Android=$androidVer (API $sdkInt) | ABIs=$abiList" -ForegroundColor Cyan
            if ($abiList -notmatch "arm64-v8a") {
                Write-Host "  -> Nota: Dispositivo de 32 bits detectado ($abiList). El APK incluye armeabi-v7a nativo." -ForegroundColor Yellow
            }
        }
    }
} else {
    Write-Host "[FALTA] ADB (Android SDK Platform-Tools)." -ForegroundColor Red
    $missing += "ADB"
}

# 4. Gradle Wrapper
$repoRoot = Split-Path -Parent $PSScriptRoot
$gradlew = Join-Path $repoRoot "android\gradlew.bat"
if (Test-Path $gradlew) {
    Write-Host "[OK] Gradle Wrapper: $gradlew" -ForegroundColor Green
} else {
    Write-Host "[FALTA] Gradle Wrapper en android\gradlew.bat" -ForegroundColor Red
    $missing += "Gradle Wrapper"
}

if ($missing.Count -gt 0) {
    Write-Host "`nHerramientas faltantes: $($missing -join ', ')" -ForegroundColor Red
    exit 1
}

Write-Host "`nEntorno verificado correctamente." -ForegroundColor Green
