"""Fast media fingerprinting, result caching, and long-stream chunk planning."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any


DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / ".cache"


def compute_fast_media_fingerprint(file_path: str | Path) -> str:
    """Compute a fast SHA-256 fingerprint using size, mtime, and edge blocks.

    Hashing 1MB from head and tail avoids reading multi-GB FiveM VODs entirely
    while detecting file edits or replacements reliably.
    """
    p = Path(file_path)
    if not p.exists():
        raise FileNotFoundError(f"Media file not found: {p}")

    stat = p.stat()
    hasher = hashlib.sha256()
    hasher.update(str(p.resolve()).encode("utf-8"))
    hasher.update(str(stat.st_size).encode("utf-8"))
    hasher.update(str(stat.st_mtime_ns).encode("utf-8"))

    chunk_size = 1024 * 1024  # 1 MiB
    with p.open("rb") as fh:
        hasher.update(fh.read(chunk_size))
        if stat.st_size > chunk_size * 2:
            fh.seek(max(0, stat.st_size - chunk_size))
            hasher.update(fh.read(chunk_size))
    return hasher.hexdigest()[:24]


def make_cache_key(
    media_fingerprint: str,
    task_name: str,
    params: dict[str, Any],
) -> str:
    """Create a deterministic cache key for a task and its parameters."""
    canonical = json.dumps(params, sort_keys=True, ensure_ascii=False)
    param_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    return f"{task_name}_{media_fingerprint}_{param_hash}"


def load_cached_result(
    cache_key: str,
    cache_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Return cached JSON payload if present and readable."""
    root = cache_dir or DEFAULT_CACHE_DIR
    target = root / f"{cache_key}.json"
    if not target.exists():
        return None
    try:
        return json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return None


def save_cached_result(
    cache_key: str,
    payload: dict[str, Any],
    cache_dir: Path | None = None,
) -> Path:
    """Persist JSON result atomically into the cache directory."""
    root = cache_dir or DEFAULT_CACHE_DIR
    root.mkdir(parents=True, exist_ok=True)
    target = root / f"{cache_key}.json"
    tmp = root / f"{cache_key}.json.tmp"
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(target)
    return target


def plan_audio_chunks(
    total_duration_sec: float,
    chunk_duration_sec: float = 600.0,
    overlap_sec: float = 2.0,
) -> list[dict[str, float]]:
    """Split long VOD durations into overlapping chunks to prevent VRAM OOM."""
    if total_duration_sec <= 0:
        return []
    if total_duration_sec <= chunk_duration_sec:
        return [{"index": 0, "start": 0.0, "end": float(total_duration_sec)}]

    chunks: list[dict[str, float]] = []
    start = 0.0
    idx = 0
    step = max(10.0, chunk_duration_sec - overlap_sec)
    while start < total_duration_sec:
        end = min(total_duration_sec, start + chunk_duration_sec)
        chunks.append({"index": idx, "start": round(start, 3), "end": round(end, 3)})
        if end >= total_duration_sec:
            break
        start += step
        idx += 1
    return chunks
