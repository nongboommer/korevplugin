"""Audio extraction, waveform peaking, stream probing, and optional Demucs isolation."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable

import numpy as np
import soundfile as sf


ProgressCallback = Callable[[int, str, str], None]

PROJECT_ROOT = Path(__file__).resolve().parent.parent
BIN_DIR = PROJECT_ROOT / "bin"


def find_binary(name: str) -> str:
    """Locate portable binary inside ./bin first, then fallback to system PATH."""
    exe_name = f"{name}.exe" if not name.endswith(".exe") else name
    local_candidate = BIN_DIR / exe_name
    if local_candidate.exists():
        return str(local_candidate)
    sys_candidate = shutil.which(name) or shutil.which(exe_name)
    if sys_candidate:
        return sys_candidate
    raise FileNotFoundError(
        f"Binary '{name}' not found in {BIN_DIR} or PATH. Run setup-deps.ps1 first."
    )


def probe_media(media_path: str | Path) -> dict[str, Any]:
    """Inspect media duration, video dimensions, fps, and audio streams via ffprobe."""
    ffprobe = find_binary("ffprobe")
    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(media_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    raw = json.loads(proc.stdout)

    streams = raw.get("streams", [])
    fmt = raw.get("format", {})
    audio_streams = []
    video_info: dict[str, Any] = {}

    audio_idx = 0
    for st in streams:
        codec_type = st.get("codec_type")
        if codec_type == "audio":
            audio_streams.append(
                {
                    "audio_index": audio_idx,
                    "stream_index": st.get("index"),
                    "channels": st.get("channels", 2),
                    "sample_rate": int(st.get("sample_rate") or 48000),
                    "title": st.get("tags", {}).get("title") or f"Track {audio_idx + 1}",
                    "codec": st.get("codec_name", "unknown"),
                }
            )
            audio_idx += 1
        elif codec_type == "video" and not video_info:
            fps_str = st.get("r_frame_rate", "60/1")
            num, _, den = fps_str.partition("/")
            fps = float(num) / float(den or 1) if float(den or 1) > 0 else 60.0
            video_info = {
                "width": int(st.get("width") or 1920),
                "height": int(st.get("height") or 1080),
                "fps": round(fps, 3),
            }

    duration = float(fmt.get("duration") or 0.0)
    return {
        "duration": duration,
        "video": video_info,
        "audio_streams": audio_streams,
    }


def extract_audio_wav(
    media_path: str | Path,
    out_wav: str | Path,
    audio_stream_index: int = 0,
    sample_rate: int = 16000,
    mono: bool = True,
    start_sec: float | None = None,
    duration_sec: float | None = None,
    speech_bandpass: bool = False,
    speech_denoise: bool = False,
) -> Path:
    """Extract a specific audio track (or mix) to PCM WAV using FFmpeg."""
    out_path = Path(out_wav)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_binary("ffmpeg")

    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    if start_sec is not None and start_sec > 0:
        cmd.extend(["-ss", f"{start_sec:.3f}"])
    cmd.extend(["-i", str(media_path)])
    if duration_sec is not None and duration_sec > 0:
        cmd.extend(["-t", f"{duration_sec:.3f}"])

    if audio_stream_index >= 0:
        cmd.extend(["-map", f"0:a:{audio_stream_index}"])
    else:
        cmd.extend(["-map", "0:a"])

    if speech_denoise:
        # Clean FiveM car drone, mic fan noise, and boost quiet Thai word endings
        cmd.extend(["-af", "highpass=f=85,lowpass=f=7600,afftdn=nf=-25:tn=1,dynaudnorm=f=150:g=11"])
    elif speech_bandpass:
        # Gentle high-pass + low-pass removes FiveM car rumble (<85Hz) and harsh hiss (>7.6kHz)
        cmd.extend(["-af", "highpass=f=85,lowpass=f=7600"])

    cmd.extend(
        [
            "-ac",
            "1" if mono else "2",
            "-ar",
            str(sample_rate),
            "-c:a",
            "pcm_s16le",
            str(out_path),
        ]
    )
    subprocess.run(cmd, check=True)
    return out_path


def _run_demucs_raw(
    wav_path: Path,
    target_stems: list[str],
    out_sr: int,
    mono: bool,
    progress_cb: ProgressCallback | None = None,
) -> np.ndarray:
    """Run Demucs separation via Python API with CUDA -> CPU fallback on OOM."""
    import gc
    import torch
    from demucs.api import Separator

    # Free any cached Whisper VRAM before running heavy Demucs separation
    try:
        from model_cache import unload_vram_models

        unload_vram_models(include_cpu=False)
    except Exception:
        pass

    audio, sr = sf.read(str(wav_path), dtype="float32")
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=1)  # stereo (samples, 2)
    wav_tensor = torch.from_numpy(audio.T.copy())  # (2, samples)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if progress_cb:
        label = "+".join(target_stems)
        progress_cb(15, "demucs", f"Separating '{label}' stem with Demucs ({device})...")

    def _run_sep(dev: str) -> np.ndarray:
        sep = Separator(model="htdemucs", device=dev, progress=False)
        try:
            if sr != sep.samplerate:
                import torchaudio.functional as F

                resampled = F.resample(wav_tensor, sr, sep.samplerate)
            else:
                resampled = wav_tensor
            _origin, separated = sep.separate_tensor(resampled)
            combined = None
            for stem_name in target_stems:
                if stem_name not in separated:
                    raise KeyError(f"Demucs stem '{stem_name}' missing from output: {list(separated.keys())}")
                t = separated[stem_name].cpu()
                combined = t if combined is None else (combined + t)
            assert combined is not None
            if sep.samplerate != out_sr:
                import torchaudio.functional as F

                combined = F.resample(combined, sep.samplerate, out_sr)
            if mono:
                return combined.mean(dim=0).numpy().astype(np.float32)
            # Transpose (channels, samples) -> (samples, channels) for soundfile
            return combined.clamp(-1.0, 1.0).T.numpy().astype(np.float32)
        finally:
            del sep
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

    try:
        return _run_sep(device)
    except Exception:
        if device == "cuda":
            if progress_cb:
                progress_cb(20, "demucs", "CUDA VRAM limit hit; retrying Demucs on CPU...")
            return _run_sep("cpu")
        raise


def separate_stems_demucs(
    wav_path: str | Path,
    out_dir: str | Path,
    target_stem: str = "vocals",
    progress_cb: ProgressCallback | None = None,
) -> Path:
    """Run Demucs separation to isolate vocals/drums cleanly as 16kHz mono WAV."""
    out_root = Path(out_dir)
    out_root.mkdir(parents=True, exist_ok=True)
    src = Path(wav_path)
    mono_stem = _run_demucs_raw(src, [target_stem], out_sr=16000, mono=True, progress_cb=progress_cb)
    out_file = out_root / f"{src.stem}_{target_stem}_16k.wav"
    sf.write(str(out_file), mono_stem, 16000, subtype="PCM_16")
    return out_file


def separate_instrumental_stereo_demucs(
    audio_path: str | Path,
    out_wav: str | Path,
    progress_cb: ProgressCallback | None = None,
) -> Path:
    """Isolate 48kHz Stereo Instrumental (drums + bass + other, removing vocals) via Demucs."""
    import tempfile

    src = Path(audio_path)
    out_path = Path(out_wav)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="qorex_inst_") as tmp:
        prep_wav = Path(tmp) / "input_44k_stereo.wav"
        extract_audio_wav(src, prep_wav, audio_stream_index=0, sample_rate=44100, mono=False)
        stereo_inst = _run_demucs_raw(
            prep_wav,
            ["drums", "bass", "other"],
            out_sr=48000,
            mono=False,
            progress_cb=progress_cb,
        )
    sf.write(str(out_path), stereo_inst, 48000, subtype="PCM_16")
    return out_path


def compute_waveform_peaks(wav_path: str | Path, num_bins: int = 400) -> list[float]:
    """Compute normalized [0..1] amplitude peaks for compact UI canvas rendering."""
    audio, _sr = sf.read(str(wav_path), dtype="float32")
    if audio.ndim > 1:
        audio = np.mean(audio, axis=1)
    if len(audio) == 0:
        return [0.0] * num_bins

    bin_size = max(1, len(audio) // num_bins)
    usable = len(audio) // bin_size * bin_size
    trimmed = np.abs(audio[:usable]).reshape(-1, bin_size)
    peaks = trimmed.max(axis=1)
    max_val = float(peaks.max()) if peaks.size else 1.0
    if max_val > 1e-6:
        peaks = peaks / max_val
    return [round(float(x), 4) for x in peaks[:num_bins]]


def read_wav_mono(wav_path: str | Path) -> tuple[np.ndarray, int]:
    """Load WAV file as float32 mono array and return (samples, sample_rate)."""
    audio, sr = sf.read(str(wav_path), dtype="float32")
    if audio.ndim > 1:
        audio = np.mean(audio, axis=1)
    return audio.astype(np.float32), int(sr)
