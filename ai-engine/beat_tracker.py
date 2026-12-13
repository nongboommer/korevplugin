"""Multi-band Beat & Drop AI Tracker with frame-exact Premiere Pro tick alignment."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

import numpy as np
from scipy.ndimage import maximum_filter1d
from scipy.signal import butter, sosfilt

from audio_utils import read_wav_mono


ProgressCallback = Callable[[int, str, str], None]

PREMIERE_TICKS_PER_SEC = 254016000000


def _bandpass(samples: np.ndarray, sr: int, low_hz: float, high_hz: float) -> np.ndarray:
    nyq = 0.5 * sr
    lo = max(0.001, min(0.99, low_hz / nyq))
    hi = max(lo + 0.001, min(0.99, high_hz / nyq))
    sos = butter(4, [lo, hi], btype="bandpass", output="sos")
    return sosfilt(sos, samples).astype(np.float32)


def _onset_envelope(samples: np.ndarray, sr: int, hop_length: int = 512) -> tuple[np.ndarray, np.ndarray]:
    """Compute positive half-wave rectified energy flux envelope without hard external deps."""
    frame_len = hop_length * 2
    if len(samples) < frame_len:
        return np.array([0.0]), np.array([0.0])

    num_frames = (len(samples) - frame_len) // hop_length + 1
    win = np.hanning(frame_len).astype(np.float32)
    mags = []
    for i in range(num_frames):
        chunk = samples[i * hop_length : i * hop_length + frame_len] * win
        mags.append(np.abs(np.fft.rfft(chunk)))
    spec = np.stack(mags, axis=0)
    diff = np.maximum(0.0, np.diff(spec, axis=0, prepend=spec[:1]))
    flux = np.sum(diff, axis=1)
    if float(np.max(flux)) > 1e-9:
        flux = flux / float(np.max(flux))
    times = np.arange(len(flux), dtype=np.float64) * (hop_length / float(sr))
    return times, flux.astype(np.float32)


def snap_time_to_premiere_frame(time_sec: float, fps: float = 60.0) -> dict[str, Any]:
    """Snap an exact beat timestamp to nearest sequence frame & Premiere tick (zero drift)."""
    safe_fps = max(1.0, float(fps))
    frame_idx = int(round(max(0.0, time_sec) * safe_fps))
    snapped_sec = frame_idx / safe_fps
    ticks = int(round(snapped_sec * PREMIERE_TICKS_PER_SEC))
    return {
        "time": round(snapped_sec, 6),
        "raw_time": round(time_sec, 6),
        "frame": frame_idx,
        "ticks": str(ticks),
    }


def _pick_band_peaks(
    times: np.ndarray,
    env: np.ndarray,
    threshold: float = 0.35,
    min_interval_sec: float = 0.18,
) -> list[float]:
    if len(env) < 3:
        return []
    dt = float(times[1] - times[0]) if len(times) > 1 else 0.0116
    win = max(1, int(round(min_interval_sec / max(1e-4, dt))))
    local_max = maximum_filter1d(env, size=win * 2 + 1)
    peaks = np.where((env == local_max) & (env >= threshold))[0]
    return [round(float(times[p]), 4) for p in peaks]


def analyze_beats(
    wav_path: str | Path,
    *,
    fps: float = 60.0,
    subdivision: str = "1/1",
    offset_ms: float = 0.0,
    mode: str = "all",  # "all" | "kick" | "snare"
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Detect BPM, Kick/808 drops, Snare hits, and generate tick-exact Premiere markers."""
    if progress_cb:
        progress_cb(20, "beat", "Separating Kick/808 sub-bass and Snare frequency bands...")

    samples, sr = read_wav_mono(wav_path)
    duration = len(samples) / float(sr)

    kick_sig = _bandpass(samples, sr, 25.0, 150.0)
    snare_sig = _bandpass(samples, sr, 180.0, 4800.0)

    times, kick_env = _onset_envelope(kick_sig, sr)
    _, snare_env = _onset_envelope(snare_sig, sr)

    if progress_cb:
        progress_cb(55, "beat", "Tracking BPM & Beat Grid phase...")

    bpm = 120.0
    beat_times_raw: list[float] = []
    try:
        import librosa

        tempo, beat_frames = librosa.beat.beat_track(y=samples, sr=sr, units="time")
        bpm_val = float(np.atleast_1d(tempo)[0])
        if 40.0 <= bpm_val <= 240.0:
            bpm = round(bpm_val, 2)
        beat_times_raw = [float(t) for t in beat_frames]
    except Exception:
        # Autocorrelation tempo fallback on kick+snare onset flux
        combined_env = 0.65 * kick_env + 0.35 * snare_env
        dt = float(times[1] - times[0]) if len(times) > 1 else 0.0116
        ac = np.correlate(combined_env - np.mean(combined_env), combined_env - np.mean(combined_env), mode="full")
        ac = ac[len(ac) // 2 :]
        min_lag = max(1, int((60.0 / 200.0) / dt))
        max_lag = min(len(ac) - 1, int((60.0 / 60.0) / dt))
        if max_lag > min_lag:
            best_lag = min_lag + int(np.argmax(ac[min_lag:max_lag]))
            bpm = round(60.0 / (best_lag * dt), 2)
        beat_times_raw = _pick_band_peaks(times, combined_env, threshold=0.35, min_interval_sec=60.0 / max(60.0, bpm) * 0.75)

    # Generate subdivided beat grid
    sub_factor = {"1/1": 1, "1/2": 2, "1/4": 4}.get(subdivision, 1)
    offset_sec = offset_ms / 1000.0

    grid_times: list[float] = []
    if len(beat_times_raw) >= 2:
        for i in range(len(beat_times_raw) - 1):
            t0 = beat_times_raw[i]
            t1 = beat_times_raw[i + 1]
            for s in range(sub_factor):
                t = t0 + (t1 - t0) * (s / sub_factor) + offset_sec
                if 0.0 <= t <= duration:
                    grid_times.append(t)
        last_t = beat_times_raw[-1] + offset_sec
        if 0.0 <= last_t <= duration:
            grid_times.append(last_t)
    else:
        interval = 60.0 / max(40.0, bpm) / sub_factor
        t = max(0.0, offset_sec)
        while t <= duration:
            grid_times.append(t)
            t += interval

    kick_peaks = _pick_band_peaks(times, kick_env, threshold=0.42, min_interval_sec=0.22)
    snare_peaks = _pick_band_peaks(times, snare_env, threshold=0.42, min_interval_sec=0.22)

    # Detect Energy Drops (where kick energy jumps > 1.8x local rolling baseline)
    drop_times: list[float] = []
    if len(kick_env) > 20:
        dt = float(times[1] - times[0]) if len(times) > 1 else 0.0116
        smooth_win = max(10, int(3.0 / dt))
        kernel = np.ones(smooth_win) / smooth_win
        baseline = np.convolve(kick_env, kernel, mode="same") + 0.05
        ratio = kick_env / baseline
        drop_idxs = np.where(ratio > 2.4)[0]
        last_drop = -10.0
        for idx in drop_idxs:
            t_d = float(times[idx]) + offset_sec
            if t_d - last_drop >= 6.0 and 0.0 <= t_d <= duration:
                drop_times.append(round(t_d, 3))
                last_drop = t_d

    if mode == "kick":
        chosen = [(t + offset_sec, "Kick") for t in kick_peaks if 0.0 <= t + offset_sec <= duration]
    elif mode == "snare":
        chosen = [(t + offset_sec, "Snare") for t in snare_peaks if 0.0 <= t + offset_sec <= duration]
    else:
        chosen = [(t, "Beat") for t in grid_times]

    beats_out = []
    drop_set = set(round(d, 1) for d in drop_times)
    for idx, (raw_t, kind) in enumerate(chosen):
        snapped = snap_time_to_premiere_frame(raw_t, fps=fps)
        is_drop = any(abs(raw_t - d) < 0.25 for d in drop_times)
        beats_out.append(
            {
                "index": idx + 1,
                "kind": "Drop" if is_drop else kind,
                "is_drop": is_drop,
                "color_index": 1 if is_drop else (6 if kind == "Kick" else 7),
                **snapped,
            }
        )

    if progress_cb:
        progress_cb(95, "beat", f"Detected ~{bpm} BPM, {len(beats_out)} snapped beats, {len(drop_times)} drops")

    return {
        "bpm": bpm,
        "fps": fps,
        "subdivision": subdivision,
        "offset_ms": offset_ms,
        "mode": mode,
        "beat_count": len(beats_out),
        "drop_count": len(drop_times),
        "drops": drop_times,
        "beats": beats_out,
    }
