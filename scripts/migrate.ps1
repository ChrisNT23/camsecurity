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

$envFile = Join-Path $repoRoot ".env"
if (-not $env:DATABASE_URL -and -not (Test-Path $envFile)) {
    Write-Host "Ingresa la URL de conexión PostgreSQL de Neon (entrada oculta, no se guardará en disco):" -ForegroundColor Cyan
    $secDb = Read-Host "DATABASE_URL" -AsSecureString
    $plainDb = ConvertFrom-SecureToPlain $secDb
    if ([string]::IsNullOrWhiteSpace($plainDb)) {
        Write-Error "DATABASE_URL no puede estar vacío."
    }
    $env:DATABASE_URL = $plainDb.Trim()
}

if (-not (Test-Path (Join-Path $repoRoot "server\dist\cli\migrate.js"))) {
    Write-Host "Compilando proyecto antes de ejecutar migraciones..." -ForegroundColor Cyan
    & npm run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "Aplicando migraciones SQL versionadas en PostgreSQL..." -ForegroundColor Cyan
& npm run migrate
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
