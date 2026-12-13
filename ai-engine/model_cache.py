"""In-process AI model cache with Lazy-Load, VRAM tracking, and safe Auto-Unload."""

from __future__ import annotations

import gc
import threading
import time
from typing import Any, Callable


ProgressCallback = Callable[[int, str, str], None]

_LOCK = threading.RLock()
_SILERO_VAD_MODEL: Any = None
_WHISPER_CACHE: dict[str, tuple[Any, str, str]] = {}  # model_name -> (model, device, compute_type)
_LAST_USED_TS: float = 0.0
_CUDA_USED: bool = False


def _touch() -> None:
    global _LAST_USED_TS
    _LAST_USED_TS = time.monotonic()


def _release_cuda_cache() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            if hasattr(torch.cuda, "ipc_collect"):
                torch.cuda.ipc_collect()
    except Exception:
        pass


def get_silero_vad_model() -> Any:
    """Return cached Silero VAD model (loaded lazily on first use)."""
    global _SILERO_VAD_MODEL
    with _LOCK:
        _touch()
        if _SILERO_VAD_MODEL is not None:
            return _SILERO_VAD_MODEL
        from silero_vad import load_silero_vad

        _SILERO_VAD_MODEL = load_silero_vad(onnx=False)
        return _SILERO_VAD_MODEL


def get_whisper_model(
    model_name: str,
    progress_cb: ProgressCallback | None = None,
) -> tuple[Any, str, str]:
    """Return cached faster-whisper model; evicts any other cached Whisper model to save VRAM."""
    global _CUDA_USED
    with _LOCK:
        _touch()
        if model_name in _WHISPER_CACHE:
            model, device, compute_type = _WHISPER_CACHE[model_name]
            if progress_cb:
                progress_cb(
                    25,
                    "whisper",
                    f"Using warm {model_name} on {device} ({compute_type})...",
                )
            return model, device, compute_type

        # Evict any other cached Whisper model before loading a new one
        if _WHISPER_CACHE:
            _WHISPER_CACHE.clear()
            _release_cuda_cache()

        import torch
        from faster_whisper import WhisperModel

        attempts: list[tuple[str, str]] = []
        if torch.cuda.is_available():
            attempts.extend([("cuda", "float16"), ("cuda", "int8_float16")])
        attempts.append(("cpu", "int8"))

        last_err: Exception | None = None
        for device, compute_type in attempts:
            try:
                if progress_cb:
                    progress_cb(
                        25,
                        "whisper",
                        f"Loading {model_name} on {device} ({compute_type})...",
                    )
                model = WhisperModel(model_name, device=device, compute_type=compute_type)
                _WHISPER_CACHE[model_name] = (model, device, compute_type)
                if device == "cuda":
                    _CUDA_USED = True
                _touch()
                return model, device, compute_type
            except Exception as exc:
                last_err = exc
        raise RuntimeError(f"Failed to load Whisper model '{model_name}': {last_err}")


def has_vram_models_loaded() -> bool:
    """Return True if any GPU/heavy Whisper model is currently resident in cache."""
    with _LOCK:
        return bool(_WHISPER_CACHE)


def unload_vram_models(*, include_cpu: bool = False) -> dict[str, Any]:
    """Unload cached VRAM models (Whisper) and optionally CPU models (Silero VAD)."""
    global _SILERO_VAD_MODEL
    unloaded: list[str] = []
    with _LOCK:
        if _WHISPER_CACHE:
            for name in list(_WHISPER_CACHE.keys()):
                unloaded.append(f"whisper:{name}")
            _WHISPER_CACHE.clear()
        if include_cpu and _SILERO_VAD_MODEL is not None:
            _SILERO_VAD_MODEL = None
            unloaded.append("silero_vad")
        _release_cuda_cache()
        status = get_cache_status()
        status["unloaded"] = unloaded
        return status


def get_cache_status() -> dict[str, Any]:
    """Return live model cache and CUDA VRAM status without forcing unnecessary CUDA init."""
    with _LOCK:
        loaded: list[str] = []
        whisper_device = None
        for name, (_m, dev, ct) in _WHISPER_CACHE.items():
            short = name.split("/")[-1]
            loaded.append(f"Whisper ({short} · {dev}/{ct})")
            whisper_device = dev
        if _SILERO_VAD_MODEL is not None:
            loaded.append("Silero VAD")

        vram_alloc_mb = 0.0
        vram_reserved_mb = 0.0
        cuda_available = False
        if _CUDA_USED or whisper_device == "cuda":
            try:
                import torch

                if torch.cuda.is_available():
                    cuda_available = True
                    vram_alloc_mb = round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
                    vram_reserved_mb = round(torch.cuda.memory_reserved() / (1024 * 1024), 1)
            except Exception:
                pass

        idle_sec = round(max(0.0, time.monotonic() - _LAST_USED_TS), 1) if _LAST_USED_TS > 0 else 0.0
        return {
            "loaded_models": loaded,
            "has_vram_models": bool(_WHISPER_CACHE),
            "has_silero_vad": _SILERO_VAD_MODEL is not None,
            "cuda_active": cuda_available,
            "vram_allocated_mb": vram_alloc_mb,
            "vram_reserved_mb": vram_reserved_mb,
            "idle_seconds": idle_sec,
        }
