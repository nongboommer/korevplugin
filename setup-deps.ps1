[CmdletBinding()]
param(
    [switch]$SkipModels,
    [switch]$CpuOnly
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BinDir = Join-Path $Root "bin"
$AiDir = Join-Path $Root "ai-engine"
$ToolsDir = Join-Path $AiDir ".tools"
$UvDir = Join-Path $ToolsDir "uv"
$UvExe = Join-Path $UvDir "uv.exe"

New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
New-Item -ItemType Directory -Path $UvDir -Force | Out-Null

function Invoke-Checked {
    param([scriptblock]$Cmd, [string]$FailMsg)
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Cmd
        if ($LASTEXITCODE -ne 0) {
            throw "$FailMsg (exit code $LASTEXITCODE)"
        }
    } finally {
        $ErrorActionPreference = $prevPref
    }
}

Write-Host "=== QoreX Plugin - Portable AI & FFmpeg Setup ===" -ForegroundColor Cyan

# 1. Portable FFmpeg & FFprobe
$FfmpegExe = Join-Path $BinDir "ffmpeg.exe"
$FfprobeExe = Join-Path $BinDir "ffprobe.exe"
if (-not (Test-Path $FfmpegExe) -or -not (Test-Path $FfprobeExe)) {
    Write-Host "[1/4] Downloading portable FFmpeg essentials..." -ForegroundColor Yellow
    $ffZip = Join-Path $env:TEMP "ffmpeg-release-essentials.zip"
    $ffExtract = Join-Path $env:TEMP "ffmpeg-extract"
    Invoke-WebRequest -Uri "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" -OutFile $ffZip -UseBasicParsing
    if (Test-Path $ffExtract) { Remove-Item $ffExtract -Recurse -Force }
    Expand-Archive -Path $ffZip -DestinationPath $ffExtract -Force
    $foundFfmpeg = Get-ChildItem $ffExtract -Filter "ffmpeg.exe" -Recurse | Select-Object -First 1
    $foundFfprobe = Get-ChildItem $ffExtract -Filter "ffprobe.exe" -Recurse | Select-Object -First 1
    if ($foundFfmpeg) { Copy-Item $foundFfmpeg.FullName $FfmpegExe -Force }
    if ($foundFfprobe) { Copy-Item $foundFfprobe.FullName $FfprobeExe -Force }
    Remove-Item $ffZip -Force -ErrorAction SilentlyContinue
    Remove-Item $ffExtract -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] FFmpeg ready at $BinDir" -ForegroundColor Green
} else {
    Write-Host "[OK] FFmpeg already present in $BinDir" -ForegroundColor Green
}

# 2. Portable uv (manages isolated Python 3.11 + venv without touching system Python)
$GlobalUv = Get-Command uv -ErrorAction SilentlyContinue
if ($GlobalUv) {
    $UvExe = $GlobalUv.Source
    Write-Host "[OK] Using uv at $UvExe" -ForegroundColor Green
} elseif (-not (Test-Path $UvExe)) {
    Write-Host "[2/4] Installing portable uv package manager..." -ForegroundColor Yellow
    $uvZip = Join-Path $env:TEMP "uv-x86_64-pc-windows-msvc.zip"
    Invoke-WebRequest -Uri "https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip" -OutFile $uvZip -UseBasicParsing
    Expand-Archive -Path $uvZip -DestinationPath $UvDir -Force
    $nestedUv = Get-ChildItem $UvDir -Filter "uv.exe" -Recurse | Select-Object -First 1
    if ($nestedUv -and $nestedUv.FullName -ne $UvExe) {
        Copy-Item $nestedUv.FullName $UvExe -Force
    }
    Remove-Item $uvZip -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] Portable uv installed at $UvExe" -ForegroundColor Green
}

# 3. Create isolated Python 3.11 venv inside ai-engine/.venv
Write-Host "[3/4] Setting up isolated Python 3.11 + CUDA AI environment..." -ForegroundColor Yellow
Push-Location $AiDir
try {
    Invoke-Checked { & $UvExe python install 3.11 } "Failed to install Python 3.11 via uv"
    Invoke-Checked { & $UvExe venv .venv --python 3.11 --clear } "Failed to create .venv"
    $VenvPython = Join-Path $AiDir ".venv\Scripts\python.exe"

    if ($CpuOnly) {
        Invoke-Checked { & $UvExe pip install --python $VenvPython torch torchaudio --index-url https://download.pytorch.org/whl/cpu } "Failed to install CPU PyTorch"
        Invoke-Checked { & $UvExe pip install --python $VenvPython -r requirements.txt } "Failed to install AI requirements"
    } else {
        # CUDA 12.8 required for NVIDIA RTX 50-series (Blackwell sm_120) and backward-compatible with RTX 30/40
        Invoke-Checked { & $UvExe pip install --python $VenvPython torch torchaudio --index-url https://download.pytorch.org/whl/cu128 } "Failed to install CUDA 12.8 PyTorch"
        Invoke-Checked { & $UvExe pip install --python $VenvPython -r requirements.txt --extra-index-url https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match } "Failed to install AI requirements"
    }

    Write-Host "[OK] Verifying PyTorch CUDA device..." -ForegroundColor Cyan
    Invoke-Checked { & $VenvPython -c "import torch; print('PyTorch:', torch.__version__, 'CUDA available:', torch.cuda.is_available(), 'Device:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU')" } "PyTorch verification failed"

    if (-not $SkipModels) {
        Write-Host "[4/4] Pre-caching Silero VAD & Thai Whisper models..." -ForegroundColor Yellow
        Invoke-Checked { & $VenvPython -c "from silero_vad import load_silero_vad; load_silero_vad(onnx=False); print('Silero VAD cached!')" } "Silero VAD cache failed"
        Invoke-Checked { & $VenvPython -c "import torch; from faster_whisper import WhisperModel; dev = 'cuda' if torch.cuda.is_available() else 'cpu'; ct = 'float16' if dev == 'cuda' else 'int8'; WhisperModel('Systran/faster-whisper-large-v3-turbo', device=dev, compute_type=ct); print('Whisper large-v3-turbo cached!')" } "Whisper cache failed"
        Write-Host "[OK] Optional Thai fine-tuned Whisper (Vinxscribe/biodatlab-whisper-th-large-v3-faster) can be selected in panel Settings." -ForegroundColor Gray
    }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "Setup complete! Open Premiere Pro 2026 -> Window -> Extensions -> QoreX Plugin." -ForegroundColor Green
