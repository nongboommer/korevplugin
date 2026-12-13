"""Low-impact, GPU/NVDEC-accelerated sequential video frame reader & resource limiter."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Iterator

import cv2
import numpy as np

from audio_utils import find_binary

_BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
_CREATE_NO_WINDOW = 0x08000000
_FFMPEG_STREAM_EXTS = {".mp4", ".mov", ".mkv", ".m4v", ".ts", ".webm"}
_GPU_NVDEC_EXTS = {".mp4", ".mov", ".mkv", ".m4v", ".ts"}


def windows_low_impact_flags() -> int:
    """Return Win32 subprocess creation flags that hide consoles and keep Premiere responsive."""
    if sys.platform == "win32":
        return _CREATE_NO_WINDOW | _BELOW_NORMAL_PRIORITY_CLASS
    return 0


def lower_process_priority() -> None:
    """Lower current worker priority so Adobe Premiere Pro UI & playback never stutter."""
    try:
        if sys.platform == "win32":
            import ctypes

            kernel32 = ctypes.windll.kernel32
            handle = kernel32.GetCurrentProcess()
            kernel32.SetPriorityClass(handle, _BELOW_NORMAL_PRIORITY_CLASS)
        elif hasattr(os, "nice"):
            os.nice(10)
    except Exception:
        pass


def configure_low_impact_runtime(max_cv_threads: int = 2, *, lower_priority: bool = True) -> None:
    """Cap OpenCV worker threads and optionally lower process priority."""
    try:
        cv2.setNumThreads(max(1, int(max_cv_threads)))
    except Exception:
        pass
    if lower_priority:
        lower_process_priority()


def probe_video_geometry(media_path: str | Path) -> dict[str, float | int]:
    """Quickly inspect frame width, height, FPS, frame count, and duration via OpenCV header."""
    cap = cv2.VideoCapture(str(media_path))
    if not cap.isOpened():
        return {"width": 0, "height": 0, "fps": 0.0, "total_frames": 0, "duration": 0.0}
    try:
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        duration = (total_frames / fps) if (total_frames > 0 and fps > 0) else 0.0
        return {
            "width": width,
            "height": height,
            "fps": fps if fps > 0 else 30.0,
            "total_frames": total_frames,
            "duration": duration,
        }
    finally:
        cap.release()


def normalize_crop_box(
    crop_box: tuple[int, int, int, int],
    src_w: int,
    src_h: int,
) -> tuple[int, int, int, int]:
    """Clamp crop box to source bounds and round width/height to even pixel counts for FFmpeg."""
    cx, cy, cw, ch = crop_box
    cx = max(0, min(max(0, src_w - 4), int(cx) & ~1))
    cy = max(0, min(max(0, src_h - 4), int(cy) & ~1))
    cw = max(4, min(src_w - cx, (int(cw) + 1) & ~1))
    ch = max(4, min(src_h - cy, (int(ch) + 1) & ~1))
    return cx, cy, cw, ch


def _stream_ffmpeg_pipe(
    media_path: str | Path,
    *,
    start_sec: float,
    duration_sec: float,
    sample_fps: float,
    src_w: int,
    src_h: int,
    crop_box: tuple[int, int, int, int] | None,
    scale_width: int,
    hwaccel: str | None,
    threads: int,
) -> Iterator[tuple[float, np.ndarray, tuple[int, int], float, str]]:
    """Decode and filter frames sequentially via FFmpeg raw BGR24 stdout pipe."""
    ffmpeg = find_binary("ffmpeg")
    vf_parts = [f"fps={max(0.2, float(sample_fps)):.4f}"]
    origin_xy = (0, 0)
    scale_applied = 1.0
    out_w, out_h = src_w, src_h

    if crop_box is not None:
        cx, cy, cw, ch = normalize_crop_box(crop_box, src_w, src_h)
        vf_parts.append(f"crop={cw}:{ch}:{cx}:{cy}")
        origin_xy = (cx, cy)
        out_w, out_h = cw, ch
    elif scale_width > 0 and src_w > scale_width:
        out_w = max(16, int(scale_width) & ~1)
        out_h = max(16, int(round(src_h * (out_w / float(src_w)))) & ~1)
        scale_applied = out_w / float(src_w)
        vf_parts.append(f"scale={out_w}:{out_h}")

    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if hwaccel:
        cmd.extend(["-hwaccel", hwaccel])
    cmd.extend(["-threads", str(max(1, int(threads)))])
    if start_sec > 0.01:
        cmd.extend(["-ss", f"{start_sec:.3f}"])
    cmd.extend([
        "-t", f"{max(0.1, duration_sec):.3f}",
        "-i", str(media_path),
        "-an", "-sn", "-dn",
        "-vf", ",".join(vf_parts),
        "-f", "rawvideo",
        "-pix_fmt", "bgr24",
        "-",
    ])

    frame_bytes = out_w * out_h * 3
    if frame_bytes <= 0:
        return

    tag = f"ffmpeg_{hwaccel}" if hwaccel else "ffmpeg_sw"
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=frame_bytes * 2,
        creationflags=windows_low_impact_flags(),
    )
    step_sec = 1.0 / max(0.2, float(sample_fps))
    idx = 0
    try:
        assert proc.stdout is not None
        while True:
            raw = proc.stdout.read(frame_bytes)
            if not raw or len(raw) < frame_bytes:
                break
            arr = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3)).copy()
            t = start_sec + idx * step_sec
            idx += 1
            yield t, arr, origin_xy, scale_applied, tag
    finally:
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except Exception:
                pass
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


def _stream_opencv_sequential(
    media_path: str | Path,
    *,
    start_sec: float,
    end_sec: float,
    sample_fps: float,
    geom: dict[str, float | int],
    crop_box: tuple[int, int, int, int] | None,
    scale_width: int,
) -> Iterator[tuple[float, np.ndarray, tuple[int, int], float, str]]:
    """Read frames sequentially with cap.grab() (zero backward GOP seeking)."""
    cap = cv2.VideoCapture(str(media_path))
    if not cap.isOpened():
        return

    try:
        media_fps = float(geom["fps"] or cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total_frames = int(geom["total_frames"] or cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        src_w = int(geom["width"] or cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        src_h = int(geom["height"] or cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        if src_w <= 0 or src_h <= 0:
            return

        step_sec = 1.0 / max(0.2, float(sample_fps))
        sample_times = np.arange(max(0.0, start_sec), end_sec, step_sec)
        if sample_times.size == 0:
            return

        origin_xy = (0, 0)
        norm_crop: tuple[int, int, int, int] | None = None
        if crop_box is not None:
            cx, cy, cw, ch = normalize_crop_box(crop_box, src_w, src_h)
            norm_crop = (cx, cy, cw, ch)
            origin_xy = (cx, cy)

        target_pairs: list[tuple[int, float]] = []
        for t in sample_times:
            f_idx = int(round(float(t) * media_fps))
            if total_frames > 0:
                f_idx = min(total_frames - 1, max(0, f_idx))
            if not target_pairs or f_idx != target_pairs[-1][0]:
                target_pairs.append((f_idx, float(t)))

        cur_idx = 0
        first_idx = target_pairs[0][0]
        if first_idx > 12:
            # Single forward seek at start of clip/window; never seek inside the loop
            cap.set(cv2.CAP_PROP_POS_FRAMES, first_idx)
            cur_idx = int(cap.get(cv2.CAP_PROP_POS_FRAMES) or first_idx)

        target_pos = 0
        while target_pos < len(target_pairs):
            want_idx, want_t = target_pairs[target_pos]
            while cur_idx < want_idx:
                if not cap.grab():
                    return
                cur_idx += 1

            if not cap.grab():
                return
            ok, frame = cap.retrieve()
            cur_idx += 1
            target_pos += 1
            if not ok or frame is None:
                continue

            scale_applied = 1.0
            if norm_crop is not None:
                cx, cy, cw, ch = norm_crop
                frame_out = frame[cy : cy + ch, cx : cx + cw]
            elif scale_width > 0 and frame.shape[1] > scale_width:
                out_w = max(16, int(scale_width) & ~1)
                out_h = max(16, int(round(frame.shape[0] * (out_w / float(frame.shape[1])))) & ~1)
                scale_applied = out_w / float(frame.shape[1])
                frame_out = cv2.resize(frame, (out_w, out_h), interpolation=cv2.INTER_AREA)
            else:
                frame_out = frame

            yield want_t, frame_out, origin_xy, scale_applied, "opencv_seq"
    finally:
        cap.release()


def iter_sampled_frames(
    media_path: str | Path,
    *,
    start_sec: float = 0.0,
    end_sec: float | None = None,
    sample_fps: float = 3.0,
    crop_box: tuple[int, int, int, int] | None = None,
    scale_width: int = 0,
    prefer_gpu: bool = True,
    max_threads: int = 2,
) -> Iterator[tuple[float, np.ndarray, tuple[int, int], tuple[int, int], float, str]]:
    """Stream sampled frames via RTX NVDEC/FFmpeg pipe (when beneficial) with sequential OpenCV fallback.

    Yields:
        (timestamp_sec, frame_bgr, frame_origin_xy, source_wh, scale_applied, backend_tag)
    """
    p = Path(media_path)
    geom = probe_video_geometry(p)
    src_w = int(geom["width"])
    src_h = int(geom["height"])
    media_dur = float(geom["duration"])
    if src_w <= 0 or src_h <= 0:
        return

    t0 = max(0.0, float(start_sec))
    t1 = float(end_sec) if (end_sec is not None and end_sec > t0) else media_dur
    if media_dur > 0:
        t1 = min(media_dur, t1)
    dur = t1 - t0
    if dur <= 0.0:
        return

    ext = p.suffix.lower()
    use_ffmpeg = ext in _FFMPEG_STREAM_EXTS and dur >= 1.5
    if use_ffmpeg:
        try:
            find_binary("ffmpeg")
        except FileNotFoundError:
            use_ffmpeg = False

    if use_ffmpeg:
        hw_candidates: list[str | None] = []
        if prefer_gpu and ext in _GPU_NVDEC_EXTS:
            hw_candidates.extend(["cuda", "d3d11va"])
        hw_candidates.append(None)

        for hw in hw_candidates:
            yielded = False
            try:
                for t, arr, origin_xy, sc, tag in _stream_ffmpeg_pipe(
                    p,
                    start_sec=t0,
                    duration_sec=dur,
                    sample_fps=sample_fps,
                    src_w=src_w,
                    src_h=src_h,
                    crop_box=crop_box,
                    scale_width=scale_width,
                    hwaccel=hw,
                    threads=max_threads,
                ):
                    yielded = True
                    yield t, arr, origin_xy, (src_w, src_h), sc, tag
            except Exception:
                yielded = False
            if yielded:
                return

    for t, arr, origin_xy, sc, tag in _stream_opencv_sequential(
        p,
        start_sec=t0,
        end_sec=t1,
        sample_fps=sample_fps,
        geom=geom,
        crop_box=crop_box,
        scale_width=scale_width,
    ):
        yield t, arr, origin_xy, (src_w, src_h), sc, tag
