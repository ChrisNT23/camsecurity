#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

Write-Host "Compilando visor web y arrancando servidor J5Cam en modo desarrollo..." -ForegroundColor Cyan
& npm run build --workspace=web
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& npm run dev
