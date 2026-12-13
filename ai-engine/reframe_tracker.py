"""AI Subject/Action Reframe Tracker for 16:9 FiveM gameplay to 9:16 Vertical Shorts."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

import numpy as np


from audio_utils import find_binary
from video_fast_reader import configure_low_impact_runtime, iter_sampled_frames, probe_video_geometry

ProgressCallback = Callable[[int, str, str], None]


def smooth_center_path(
    raw_xs: list[float],
    smoothing: float = 0.14,
    deadzone: float = 0.04,
) -> list[float]:
    """Apply deadzone hysteresis + bidirectional EMA so vertical camera pan stays smooth."""
    if not raw_xs:
        return []
    smoothed: list[float] = [float(np.clip(raw_xs[0], 0.20, 0.80))]
    for x in raw_xs[1:]:
        prev = smoothed[-1]
        clamped = float(np.clip(x, 0.20, 0.80))
        if abs(clamped - prev) < deadzone:
            smoothed.append(prev)
        else:
            smoothed.append(prev + smoothing * (clamped - prev))
    return [round(v, 4) for v in smoothed]


def _try_load_face_cascade(cv2_mod: Any) -> Any | None:
    """Safely load Haar face cascade across OpenCV 4.x and 5.x builds."""
    cls = getattr(cv2_mod, "CascadeClassifier", None)
    if cls is None:
        objdet = getattr(cv2_mod, "objdetect", None)
        cls = getattr(objdet, "CascadeClassifier", None) if objdet is not None else None
    if cls is None:
        return None
    data_mod = getattr(cv2_mod, "data", None)
    cascades_dir = getattr(data_mod, "haarcascades", None) if data_mod is not None else None
    if not cascades_dir:
        return None
    xml_path = Path(cascades_dir) / "haarcascade_frontalface_default.xml"
    if not xml_path.exists():
        return None
    try:
        cascade = cls(str(xml_path))
        return None if cascade.empty() else cascade
    except Exception:
        return None


def track_subject_for_reframe(
    video_path: str | Path,
    *,
    sample_interval_sec: float = 0.4,
    smoothing: float = 0.14,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Analyze video motion/face saliency via fast sequential/NVDEC reader for 9:16 Reframe."""
    import cv2

    p = Path(video_path)
    if not p.exists():
        raise FileNotFoundError(f"Cannot open video for reframe tracking: {video_path}")

    configure_low_impact_runtime(2, lower_priority=False)
    geom = probe_video_geometry(p)
    duration = float(geom.get("duration") or 0.0)
    if int(geom.get("width") or 0) <= 0:
        raise FileNotFoundError(f"Cannot open video for reframe tracking: {video_path}")

    face_cascade = _try_load_face_cascade(cv2)
    raw_times: list[float] = []
    raw_xs: list[float] = []
    prev_gray = None
    sample_fps = 1.0 / max(0.05, float(sample_interval_sec))

    for idx, (t, frame, _origin, _src_wh, _sc, _tag) in enumerate(
        iter_sampled_frames(
            p,
            start_sec=0.0,
            end_sec=duration if duration > 0 else None,
            sample_fps=sample_fps,
            crop_box=None,
            scale_width=320,
            prefer_gpu=True,
            max_threads=2,
        )
    ):
        small = frame if frame.shape[1] == 320 else cv2.resize(frame, (320, 180), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)

        center_x = 0.5
        faces = ()
        if face_cascade is not None:
            faces = face_cascade.detectMultiScale(
                gray, scaleFactor=1.2, minNeighbors=4, minSize=(20, 20)
            )
        if len(faces) > 0:
            largest = max(faces, key=lambda f: f[2] * f[3])
            center_x = (largest[0] + largest[2] * 0.5) / 320.0
        elif prev_gray is not None:
            diff = cv2.absdiff(gray, prev_gray)
            _, mask = cv2.threshold(diff, 22, 255, cv2.THRESH_BINARY)
            ys, xs = np.where(mask > 0)
            if len(xs) > 40:
                center_x = float(np.mean(xs)) / 320.0
            else:
                edges = cv2.Canny(gray, 70, 180)
                _eys, exs = np.where(edges > 0)
                if len(exs) > 80:
                    center_x = float(np.mean(exs)) / 320.0

        raw_times.append(round(float(t), 3))
        raw_xs.append(float(center_x))
        prev_gray = gray

        if progress_cb and duration > 0 and idx % 3 == 0:
            pct = min(90, int(10 + 80 * (float(t) / max(0.1, duration))))
            progress_cb(pct, "reframe", f"Tracking subject at {t:.1f}s...")

    smoothed_xs = smooth_center_path(raw_xs, smoothing=smoothing)
    keyframes = [
        {"time": t, "x_norm": x, "y_norm": 0.5}
        for t, x in zip(raw_times, smoothed_xs)
    ]

    if progress_cb:
        progress_cb(96, "reframe", f"Generated {len(keyframes)} smooth reframe keyframes")

    return {
        "duration": round(duration, 3),
        "keyframe_count": len(keyframes),
        "keyframes": keyframes,
    }


def detect_impact_focus_point(
    video_path: str | Path,
    time_sec: float = 0.0,
) -> dict[str, Any]:
    """Locate the dominant fighter/action center [x_norm, y_norm] around Playhead for Smart Zoom."""
    import cv2

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise FileNotFoundError(f"Cannot open video for impact focus: {video_path}")

    try:
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        idx_a = max(0, min(max(0, total_frames - 1), int(round(max(0.0, time_sec - 0.15) * fps))))
        idx_b = max(0, min(max(0, total_frames - 1), int(round((time_sec + 0.15) * fps))))

        cap.set(cv2.CAP_PROP_POS_FRAMES, idx_a)
        ok_a, frame_a = cap.read()
        cap.set(cv2.CAP_PROP_POS_FRAMES, idx_b)
        ok_b, frame_b = cap.read()

        if not ok_b or frame_b is None:
            return {"x_norm": 0.5, "y_norm": 0.5, "confidence": 0.2, "method": "center_default"}

        small_b = cv2.resize(frame_b, (320, 180))
        gray_b = cv2.cvtColor(small_b, cv2.COLOR_BGR2GRAY)

        # Ignore outer 10% HUD margins (mini-map, kill-feed, chat)
        roi_slice_y0, roi_slice_y1 = 18, 162
        roi_slice_x0, roi_slice_x1 = 32, 288

        if ok_a and frame_a is not None and idx_a != idx_b:
            small_a = cv2.resize(frame_a, (320, 180))
            gray_a = cv2.cvtColor(small_a, cv2.COLOR_BGR2GRAY)
            diff = cv2.absdiff(gray_b[roi_slice_y0:roi_slice_y1, roi_slice_x0:roi_slice_x1],
                               gray_a[roi_slice_y0:roi_slice_y1, roi_slice_x0:roi_slice_x1])
            _, mask = cv2.threshold(diff, 24, 255, cv2.THRESH_BINARY)
            ys, xs = np.where(mask > 0)
            if len(xs) >= 35:
                cx = float(np.clip((np.mean(xs) + roi_slice_x0) / 320.0, 0.25, 0.75))
                cy = float(np.clip((np.mean(ys) + roi_slice_y0) / 180.0, 0.25, 0.75))
                return {"x_norm": round(cx, 4), "y_norm": round(cy, 4), "confidence": 0.85, "method": "motion_focus"}

        # Fallback: edge density centroid inside central area
        edges = cv2.Canny(gray_b[roi_slice_y0:roi_slice_y1, roi_slice_x0:roi_slice_x1], 70, 180)
        eys, exs = np.where(edges > 0)
        if len(exs) >= 60:
            cx = float(np.clip((np.mean(exs) + roi_slice_x0) / 320.0, 0.25, 0.75))
            cy = float(np.clip((np.mean(eys) + roi_slice_y0) / 180.0, 0.25, 0.75))
            return {"x_norm": round(cx, 4), "y_norm": round(cy, 4), "confidence": 0.65, "method": "edge_focus"}

        return {"x_norm": 0.5, "y_norm": 0.5, "confidence": 0.4, "method": "center_default"}
    finally:
        cap.release()
