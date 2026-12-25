#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

Write-Host "=== J5Cam: Compilación y ejecución de pruebas automatizadas ===" -ForegroundColor Cyan
& npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& npm test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
