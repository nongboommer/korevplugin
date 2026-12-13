[CmdletBinding()]
param(
    [switch]$Copy,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$CepExtensionsDir = Join-Path $env:APPDATA "Adobe\CEP\extensions"
$TargetPath = Join-Path $CepExtensionsDir "QoreXPlugin"
$LegacyPath = Join-Path $CepExtensionsDir "FiveMEditAssistant"

Write-Host "=== QoreX Plugin - Premiere Pro 2026 Installer ===" -ForegroundColor Cyan

# Enable PlayerDebugMode across CSXS versions used by Premiere Pro 2020-2026+
$CsxsVersions = @("CSXS.10", "CSXS.11", "CSXS.12")
foreach ($ver in $CsxsVersions) {
    $regPath = "HKCU:\Software\Adobe\$ver"
    if (-not (Test-Path $regPath)) {
        New-Item -Path $regPath -Force | Out-Null
    }
    Set-ItemProperty -Path $regPath -Name "PlayerDebugMode" -Value "1" -Type String
    Set-ItemProperty -Path $regPath -Name "LogLevel" -Value "1" -Type String
    Write-Host "[OK] PlayerDebugMode=1 set for $ver" -ForegroundColor Green
}

# Remove legacy FiveMEditAssistant folder/junction to prevent duplicate menu entries
if (Test-Path $LegacyPath) {
    $legacyItem = Get-Item $LegacyPath -Force
    if ($legacyItem.LinkType) {
        [System.IO.Directory]::Delete($LegacyPath)
    } else {
        Remove-Item $LegacyPath -Recurse -Force
    }
    Write-Host "[OK] Removed legacy extension FiveMEditAssistant" -ForegroundColor Yellow
}

if ($Uninstall) {
    if (Test-Path $TargetPath) {
        $item = Get-Item $TargetPath -Force
        if ($item.LinkType) {
            [System.IO.Directory]::Delete($TargetPath)
        } else {
            Remove-Item $TargetPath -Recurse -Force
        }
        Write-Host "[OK] Removed extension at $TargetPath" -ForegroundColor Yellow
    } else {
        Write-Host "[INFO] Extension not installed at $TargetPath"
    }
    exit 0
}

if (-not (Test-Path $CepExtensionsDir)) {
    New-Item -ItemType Directory -Path $CepExtensionsDir -Force | Out-Null
    Write-Host "[OK] Created $CepExtensionsDir" -ForegroundColor Green
}

if (Test-Path $TargetPath) {
    $existing = Get-Item $TargetPath -Force
    if ($existing.LinkType) {
        [System.IO.Directory]::Delete($TargetPath)
    } else {
        Remove-Item $TargetPath -Recurse -Force
    }
}

if ($Copy) {
    Copy-Item -Path $ProjectRoot -Destination $TargetPath -Recurse -Force
    Write-Host "[OK] Copied QoreX Plugin to $TargetPath" -ForegroundColor Green
} else {
    New-Item -ItemType Junction -Path $TargetPath -Target $ProjectRoot | Out-Null
    Write-Host "[OK] Linked (Junction) $TargetPath -> $ProjectRoot" -ForegroundColor Green
}

Write-Host ""
Write-Host "Installation complete!" -ForegroundColor Cyan
Write-Host "Next step: Run .\setup-deps.ps1 if AI Engine is not installed yet." -ForegroundColor White
Write-Host "Then open Premiere Pro 2026 -> Window -> Extensions -> QoreX Plugin" -ForegroundColor White
