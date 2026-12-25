#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function ConvertFrom-SecureToPlain([System.Security.SecureString]$SecureValue) {
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

Write-Host "=== J5Cam: Creación interactiva de la cuenta de propietario ===" -ForegroundColor Cyan

$envFile = Join-Path $repoRoot ".env"
$injectedTempDbUrl = $false

if (-not $env:DATABASE_URL -and -not (Test-Path $envFile)) {
    Write-Host "Ingresa tu DATABASE_URL de Neon Free (entrada oculta, no quedará en el historial):" -ForegroundColor Yellow
    $secDb = Read-Host "DATABASE_URL" -AsSecureString
    $plainDb = ConvertFrom-SecureToPlain $secDb
    if ([string]::IsNullOrWhiteSpace($plainDb)) {
        Write-Error "DATABASE_URL es obligatorio."
    }
    $env:DATABASE_URL = $plainDb.Trim()
    $injectedTempDbUrl = $true
}

try {
    $username = (Read-Host "Nombre de usuario del propietario (3-64 caracteres)").Trim()
    if ($username.Length -lt 3) {
        Write-Error "El nombre de usuario debe tener al menos 3 caracteres."
    }

    $secPass1 = Read-Host "Contraseña del propietario (mín. 10 caracteres, oculta)" -AsSecureString
    $secPass2 = Read-Host "Confirmar contraseña (oculta)" -AsSecureString

    $pass1 = ConvertFrom-SecureToPlain $secPass1
    $pass2 = ConvertFrom-SecureToPlain $secPass2

    if ($pass1 -cne $pass2) {
        $pass1 = $null
        $pass2 = $null
        Write-Error "Las contraseñas no coinciden."
    }

    if ($pass1.Length -lt 10) {
        $pass1 = $null
        $pass2 = $null
        Write-Error "La contraseña debe tener al menos 10 caracteres."
    }

    if (-not (Test-Path (Join-Path $repoRoot "server\dist\cli\create-owner.js"))) {
        Write-Host "Compilando servidor..." -ForegroundColor Cyan
        & npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    # Pasar usuario y contraseña por stdin en memoria (nunca como argumentos visibles de proceso)
    $payload = "$username`n$pass1`n"
    $pass1 = $null
    $pass2 = $null

    $payload | & node "server/dist/cli/create-owner.js"
    $exitCode = $LASTEXITCODE
    $payload = $null

    if ($exitCode -ne 0) {
        exit $exitCode
    }
} finally {
    if ($injectedTempDbUrl) {
        Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
    }
}
