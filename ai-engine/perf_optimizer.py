"""Premiere Pro Performance Optimizer: Hardware Scan, Safe Cache Cleaner, VFR Check & GPU Proxy."""

from __future__ import annotations

import ctypes
import json
import os
import platform
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from audio_utils import find_binary
from cache_utils import DEFAULT_CACHE_DIR


ProgressCallback = Callable[[int, str, str], None]


def _get_windows_memory_gb() -> tuple[float, float]:
    """Return (total_ram_gb, free_ram_gb) instantly via Win32 GlobalMemoryStatusEx."""
    if os.name != "nt":
        return 16.0, 8.0
    try:
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        stat = MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
            gb = 1024.0 ** 3
            return round(stat.ullTotalPhys / gb, 1), round(stat.ullAvailPhys / gb, 1)
    except Exception:
        pass
    return 16.0, 8.0


def _detect_gpu_info() -> dict[str, Any]:
    """Detect NVIDIA GPU name & VRAM via nvidia-smi (fast, zero CUDA context overhead)."""
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            timeout=3,
            text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).strip()
        if out:
            first = out.splitlines()[0]
            parts = [p.strip() for p in first.split(",")]
            if len(parts) >= 3:
                return {
                    "vendor": "NVIDIA",
                    "name": parts[0],
                    "vram_total_mb": int(float(parts[1])),
                    "vram_free_mb": int(float(parts[2])),
                    "cuda_capable": True,
                }
    except Exception:
        pass
    return {
        "vendor": "Unknown",
        "name": "Integrated / Non-NVIDIA GPU",
        "vram_total_mb": 0,
        "vram_free_mb": 0,
        "cuda_capable": False,
    }


def _detect_cpu_name() -> str:
    if os.name == "nt":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            ) as key:
                name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
                if name:
                    return str(name).strip()
        except Exception:
            pass
    return platform.processor() or "Unknown CPU"


def get_adobe_cache_dirs(appdata_dir: Path | None = None) -> dict[str, Path]:
    """Return standard Windows Adobe Premiere Pro Common cache directories."""
    base_appdata = appdata_dir or Path(os.environ.get("APPDATA", ""))
    common = base_appdata / "Adobe" / "Common"
    return {
        "media_cache_files": common / "Media Cache Files",
        "media_cache_db": common / "Media Cache",
        "peak_files": common / "Peak Files",
        "qorex_cache": DEFAULT_CACHE_DIR,
    }


def _scan_dir_stats(folder: Path) -> dict[str, Any]:
    if not folder or not folder.exists() or not folder.is_dir():
        return {"path": str(folder), "exists": False, "file_count": 0, "size_bytes": 0, "size_mb": 0.0}
    total_bytes = 0
    file_count = 0
    try:
        for root, _dirs, files in os.walk(folder):
            for fname in files:
                fpath = Path(root) / fname
                try:
                    total_bytes += fpath.stat().st_size
                    file_count += 1
                except OSError:
                    pass
    except OSError:
        pass
    return {
        "path": str(folder),
        "exists": True,
        "file_count": file_count,
        "size_bytes": total_bytes,
        "size_mb": round(total_bytes / (1024.0 * 1024.0), 1),
    }


def scan_cache_summary(appdata_dir: Path | None = None) -> dict[str, Any]:
    """Scan Adobe Media Cache, Peak Files, and QoreX AI cache sizes."""
    dirs = get_adobe_cache_dirs(appdata_dir)
    mcf = _scan_dir_stats(dirs["media_cache_files"])
    mcdb = _scan_dir_stats(dirs["media_cache_db"])
    peaks = _scan_dir_stats(dirs["peak_files"])
    qorex = _scan_dir_stats(dirs["qorex_cache"])

    media_cache_mb = round(mcf["size_mb"] + mcdb["size_mb"], 1)
    media_cache_files = mcf["file_count"] + mcdb["file_count"]
    total_mb = round(media_cache_mb + peaks["size_mb"] + qorex["size_mb"], 1)

    return {
        "media_cache": {
            "size_mb": media_cache_mb,
            "file_count": media_cache_files,
            "paths": [mcf["path"], mcdb["path"]],
        },
        "peak_files": peaks,
        "qorex_cache": qorex,
        "total_mb": total_mb,
        "total_gb": round(total_mb / 1024.0, 2),
    }


def find_latest_premiere_prefs(documents_dir: Path | None = None) -> Path | None:
    """Locate the newest Adobe Premiere Pro Prefs file under Documents (including OneDrive Documents)."""
    roots = [documents_dir] if documents_dir else [
        Path.home() / "Documents",
        Path.home() / "OneDrive" / "Documents",
    ]
    candidates: list[Path] = []
    for docs in roots:
        if not docs:
            continue
        ppro_root = docs / "Adobe" / "Premiere Pro"
        if not ppro_root.exists():
            continue
        try:
            for p in ppro_root.glob("*/Profile-*/Adobe Premiere Pro Prefs"):
                if p.is_file():
                    candidates.append(p)
        except OSError:
            pass
    if not candidates:
        return None
    candidates.sort(key=lambda x: x.stat().st_mtime, reverse=True)
    return candidates[0]


def compute_premiere_recommendations(
    total_ram_gb: float,
    vram_total_mb: int,
    cuda_capable: bool,
    disk_free_gb: float,
    cache_total_gb: float,
) -> dict[str, Any]:
    """Calculate optimal Premiere Pro settings tailored to this PC's specs."""
    if total_ram_gb >= 60:
        ram_reserved = 8
    elif total_ram_gb >= 28:
        ram_reserved = 6
    elif total_ram_gb >= 15:
        ram_reserved = 4
    else:
        ram_reserved = 3
    premiere_ram = max(4, int(round(total_ram_gb)) - ram_reserved)

    if cuda_capable and vram_total_mb >= 10000:
        playback_res = "1/2 (ลื่นสุดสำหรับ 2K/4K + FX)"
        tier = "High-End RTX"
    elif cuda_capable and vram_total_mb >= 6000:
        playback_res = "1/2 (หรือ 1/4 เมื่อใส่ FX เยอะ)"
        tier = "Mid-High GPU"
    else:
        playback_res = "1/4 (แนะนำเปิด Proxy 720p)"
        tier = "Standard"

    renderer = (
        "Mercury Playback Engine GPU Acceleration (CUDA)"
        if cuda_capable
        else "Mercury Playback Engine Software Only"
    )

    tips: list[str] = []
    if cache_total_gb >= 5.0:
        tips.append(f"Media Cache ใหญ่ถึง {cache_total_gb:.1f} GB — แนะนำกดล้างแคชในแท็บ '2. ล้างแคช & Proxy'")
    if disk_free_gb < 25.0:
        tips.append(f"พื้นที่ว่างไดรฟ์ระบบเหลือน้อย ({disk_free_gb:.1f} GB) — ควรย้าย Scratch Disk / Media Cache ไป SSD ลูกอื่น")
    if total_ram_gb <= 16.5:
        tips.append("RAM 16GB: ปิดเบราว์เซอร์ตอนตัดต่อ และตั้ง Optimize Rendering for: Performance")
    if cuda_capable:
        tips.append("เปิด Hardware Accelerated Decoding (H.264/HEVC) ใน Preferences > Media เพื่อให้ Timeline ลื่นขึ้น")

    return {
        "tier": tier,
        "ram_reserved_gb": ram_reserved,
        "premiere_ram_gb": premiere_ram,
        "renderer": renderer,
        "playback_resolution": playback_res,
        "hw_decoding": bool(cuda_capable),
        "media_cache_limit_gb": 15 if disk_free_gb >= 80 else 8,
        "tips": tips,
    }


def inspect_system_and_premiere(
    appdata_dir: Path | None = None,
    documents_dir: Path | None = None,
) -> dict[str, Any]:
    """Collect live CPU/RAM/GPU/Disk specs, cache sizes, Prefs path, and tailored Premiere settings."""
    total_ram, free_ram = _get_windows_memory_gb()
    gpu = _detect_gpu_info()
    cpu_name = _detect_cpu_name()
    cpu_cores = os.cpu_count() or 4

    sys_drive = Path(os.environ.get("SystemDrive", "C:") + os.sep)
    try:
        du = shutil.disk_usage(sys_drive)
        disk_total_gb = round(du.total / (1024.0 ** 3), 1)
        disk_free_gb = round(du.free / (1024.0 ** 3), 1)
    except OSError:
        disk_total_gb, disk_free_gb = 0.0, 0.0

    caches = scan_cache_summary(appdata_dir)
    prefs_path = find_latest_premiere_prefs(documents_dir)
    rec = compute_premiere_recommendations(
        total_ram,
        int(gpu.get("vram_total_mb") or 0),
        bool(gpu.get("cuda_capable")),
        disk_free_gb,
        float(caches.get("total_gb") or 0.0),
    )

    return {
        "cpu": {"name": cpu_name, "threads": cpu_cores},
        "ram": {"total_gb": total_ram, "free_gb": free_ram},
        "gpu": gpu,
        "disk": {"drive": str(sys_drive), "total_gb": disk_total_gb, "free_gb": disk_free_gb},
        "caches": caches,
        "prefs_path": str(prefs_path) if prefs_path else "",
        "recommendations": rec,
    }


def _clean_directory_safe(folder: Path, *, only_json: bool = False) -> dict[str, Any]:
    deleted = 0
    skipped = 0
    freed_bytes = 0
    if not folder or not folder.exists() or not folder.is_dir():
        return {"deleted": 0, "skipped": 0, "freed_mb": 0.0}

    for root, dirs, files in os.walk(folder, topdown=False):
        for fname in files:
            if only_json and not fname.lower().endswith(".json"):
                continue
            fpath = Path(root) / fname
            try:
                sz = fpath.stat().st_size
                fpath.unlink()
                deleted += 1
                freed_bytes += sz
            except OSError:
                skipped += 1
        if not only_json:
            for dname in dirs:
                dpath = Path(root) / dname
                try:
                    dpath.rmdir()
                except OSError:
                    pass

    return {
        "deleted": deleted,
        "skipped": skipped,
        "freed_mb": round(freed_bytes / (1024.0 * 1024.0), 1),
    }


def clean_premiere_caches(
    *,
    clean_media_cache: bool = True,
    clean_peak_files: bool = True,
    clean_qorex_cache: bool = True,
    appdata_dir: Path | None = None,
) -> dict[str, Any]:
    """Safely delete selected Premiere Pro & QoreX caches, skipping files locked by Premiere."""
    dirs = get_adobe_cache_dirs(appdata_dir)
    details: dict[str, Any] = {}
    total_deleted = 0
    total_skipped = 0
    total_freed_mb = 0.0

    if clean_media_cache:
        r1 = _clean_directory_safe(dirs["media_cache_files"])
        r2 = _clean_directory_safe(dirs["media_cache_db"])
        details["media_cache"] = {
            "deleted": r1["deleted"] + r2["deleted"],
            "skipped": r1["skipped"] + r2["skipped"],
            "freed_mb": round(r1["freed_mb"] + r2["freed_mb"], 1),
        }
        total_deleted += details["media_cache"]["deleted"]
        total_skipped += details["media_cache"]["skipped"]
        total_freed_mb += details["media_cache"]["freed_mb"]

    if clean_peak_files:
        rp = _clean_directory_safe(dirs["peak_files"])
        details["peak_files"] = rp
        total_deleted += rp["deleted"]
        total_skipped += rp["skipped"]
        total_freed_mb += rp["freed_mb"]

    if clean_qorex_cache:
        rq = _clean_directory_safe(dirs["qorex_cache"], only_json=True)
        details["qorex_cache"] = rq
        total_deleted += rq["deleted"]
        total_skipped += rq["skipped"]
        total_freed_mb += rq["freed_mb"]

    after = scan_cache_summary(appdata_dir)
    return {
        "deleted_files": total_deleted,
        "skipped_locked": total_skipped,
        "freed_mb": round(total_freed_mb, 1),
        "details": details,
        "caches_after": after,
    }


def backup_and_tune_premiere_prefs(
    prefs_path: str | Path | None = None,
    *,
    ram_reserved_gb: int = 6,
    hw_decoding: bool = True,
) -> dict[str, Any]:
    """Backup Adobe Premiere Pro Prefs and patch safe performance keys when present."""
    p = Path(prefs_path) if prefs_path else find_latest_premiere_prefs()
    if not p or not p.exists():
        raise FileNotFoundError("ไม่พบไฟล์ Adobe Premiere Pro Prefs ใน Documents/Adobe/Premiere Pro")

    ts = time.strftime("%Y%m%d_%H%M%S")
    backup_path = p.with_name(f"{p.name}.qorex_backup_{ts}")
    shutil.copy2(p, backup_path)

    text = p.read_text(encoding="utf-8", errors="replace")
    updated_keys: list[str] = []

    # Patch RAM reserved (stored in MB in Premiere Prefs XML)
    ram_mb = max(2048, int(ram_reserved_gb) * 1024)
    new_text, n_ram = re.subn(
        r"(<MZ\.Memory\.ReservedForOtherApplicationsMB>)\s*\d+\s*(</MZ\.Memory\.ReservedForOtherApplicationsMB>)",
        rf"\g<1>{ram_mb}\g<2>",
        text,
    )
    if n_ram > 0:
        text = new_text
        updated_keys.append(f"RAM Reserved = {ram_reserved_gb} GB")

    # Patch Hardware Accelerated Decoding flag if present
    hw_val = "true" if hw_decoding else "false"
    new_text, n_hw = re.subn(
        r"(<BE\.Prefs\.EnableHardwareAcceleratedDecoding>)\s*(?:true|false|0|1)\s*(</BE\.Prefs\.EnableHardwareAcceleratedDecoding>)",
        rf"\g<1>{hw_val}\g<2>",
        text,
        flags=re.IGNORECASE,
    )
    if n_hw > 0:
        text = new_text
        updated_keys.append(f"HW Decoding = {hw_val}")

    if updated_keys:
        p.write_text(text, encoding="utf-8")

    return {
        "prefs_path": str(p),
        "backup_path": str(backup_path),
        "updated_keys": updated_keys,
        "restart_required": bool(updated_keys),
    }


def _parse_fps(rate_str: str) -> float:
    if not rate_str or rate_str == "0/0":
        return 0.0
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        d = float(den)
        return float(num) / d if d else 0.0
    return float(rate_str)


def analyze_media_health(media_path: str | Path) -> dict[str, Any]:
    """Inspect media via ffprobe to detect VFR (OBS/Phone) & heavy codecs that cause Premiere lag."""
    src = Path(media_path)
    if not src.exists():
        raise FileNotFoundError(f"ไม่พบไฟล์วิดีโอ: {src}")

    ffprobe = find_binary("ffprobe")
    out = subprocess.check_output(
        [
            ffprobe,
            "-v", "error",
            "-show_streams",
            "-show_format",
            "-of", "json",
            str(src),
        ],
        stderr=subprocess.DEVNULL,
        timeout=15,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    meta = json.loads(out)
    v_stream = next((s for s in meta.get("streams", []) if s.get("codec_type") == "video"), None)
    if not v_stream:
        raise ValueError("ไม่พบ Video Stream ในไฟล์นี้")

    codec = str(v_stream.get("codec_name") or "unknown").lower()
    width = int(v_stream.get("width") or 0)
    height = int(v_stream.get("height") or 0)
    r_fps = _parse_fps(str(v_stream.get("r_frame_rate") or "0"))
    avg_fps = _parse_fps(str(v_stream.get("avg_frame_rate") or "0"))
    dur = float((meta.get("format") or {}).get("duration") or v_stream.get("duration") or 0.0)
    bitrate_mbps = round(float((meta.get("format") or {}).get("bit_rate") or 0.0) / 1_000_000.0, 1)

    is_vfr = (r_fps > 0 and avg_fps > 0 and abs(r_fps - avg_fps) > 0.75)
    is_heavy = (width >= 2560 or height >= 1440 or codec in ("hevc", "h265", "av1", "vp9"))

    issues: list[str] = []
    if is_vfr:
        issues.append(f"พบ Variable Frame Rate (VFR: avg {avg_fps:.2f} vs nominal {r_fps:.2f} fps) — สาเหตุหลักของเสียงดีเลย์และ Timeline กระตุก")
    if codec in ("hevc", "h265", "av1", "vp9"):
        issues.append(f"Codec {codec.upper()} กิน CPU/GPU สูงตอนเลื่อน Timeline")
    if width >= 2560 or height >= 1440:
        issues.append(f"ความละเอียดสูง ({width}×{height}) — แนะนำสร้าง Proxy 720p เพื่อให้ตัดต่อลื่น 60fps")

    return {
        "file_name": src.name,
        "codec": codec,
        "width": width,
        "height": height,
        "avg_fps": round(avg_fps, 2),
        "nominal_fps": round(r_fps, 2),
        "duration_sec": round(dur, 2),
        "bitrate_mbps": bitrate_mbps,
        "is_vfr": is_vfr,
        "is_heavy": is_heavy,
        "recommend_proxy": bool(is_vfr or is_heavy),
        "issues": issues,
    }


def generate_fast_proxy(
    media_path: str | Path,
    *,
    out_dir: str | Path | None = None,
    height: int = 720,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Transcode a fast edit-friendly 720p Proxy using GPU NVENC (fallback CPU ultrafast)."""
    src = Path(media_path)
    if not src.exists():
        raise FileNotFoundError(f"ไม่พบไฟล์ต้นฉบับสำหรับสร้าง Proxy: {src}")

    target_dir = Path(out_dir) if out_dir else (src.parent / "QoreX_Proxies")
    target_dir.mkdir(parents=True, exist_ok=True)
    out_mp4 = target_dir / f"{src.stem}_Proxy_{height}p.mp4"

    ffmpeg = find_binary("ffmpeg")
    health = analyze_media_health(src)
    total_dur = max(0.5, float(health.get("duration_sec") or 0.0))

    def _run_encode(use_nvenc: bool) -> None:
        encoder_label = "GPU NVENC" if use_nvenc else "CPU Ultrafast"
        if progress_cb:
            progress_cb(8, "proxy", f"กำลังสร้าง Proxy {height}p ({encoder_label})...")
        cmd = [
            ffmpeg,
            "-y",
            "-i", str(src),
            "-vf", f"scale=-2:{height}",
            "-vsync", "cfr",
        ]
        if use_nvenc:
            cmd.extend(["-c:v", "h264_nvenc", "-preset", "p1", "-rc", "constqp", "-qp", "23", "-g", "15"])
        else:
            cmd.extend(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-g", "15"])
        cmd.extend([
            "-c:a", "aac",
            "-b:a", "192k",
            "-movflags", "+faststart",
            "-progress", "pipe:1",
            "-nostats",
            str(out_mp4),
        ])

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            if line.startswith("out_time_us="):
                try:
                    us = int(line.split("=", 1)[1].strip())
                    pct = min(96, max(10, int((us / 1_000_000.0) / total_dur * 90) + 8))
                    if progress_cb:
                        progress_cb(pct, "proxy", f"กำลังแปลง Proxy {height}p ({encoder_label})... {pct}%")
                except ValueError:
                    pass
        _, stderr = proc.communicate()
        if proc.returncode != 0:
            raise RuntimeError(stderr.strip()[-400:] or f"FFmpeg proxy failed ({proc.returncode})")

    used_encoder = "h264_nvenc"
    try:
        _run_encode(True)
    except Exception:
        used_encoder = "libx264"
        _run_encode(False)

    if progress_cb:
        progress_cb(98, "proxy", "สร้างไฟล์ Proxy สำเร็จ กำลังเชื่อมต่อเข้า Premiere...")

    return {
        "source_path": str(src),
        "proxy_path": str(out_mp4),
        "encoder": used_encoder,
        "height": height,
        "size_mb": round(out_mp4.stat().st_size / (1024.0 * 1024.0), 1),
    }
