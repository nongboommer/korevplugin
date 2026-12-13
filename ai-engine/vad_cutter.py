"""Silero VAD speech segmentation with FiveM Action-Keep Guardrail & Asymmetric Padding."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable

import numpy as np

from audio_utils import read_wav_mono


ProgressCallback = Callable[[int, str, str], None]


@dataclass
class SpeechSegment:
    start: float
    end: float
    confidence: float
    reason: str = "speech"  # "speech" | "action_guard"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _merge_intervals(
    intervals: list[SpeechSegment],
    min_gap_sec: float,
) -> list[SpeechSegment]:
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda x: x.start)
    merged: list[SpeechSegment] = [
        SpeechSegment(
            start=ordered[0].start,
            end=ordered[0].end,
            confidence=ordered[0].confidence,
            reason=ordered[0].reason,
        )
    ]
    for cur in ordered[1:]:
        prev = merged[-1]
        if cur.start <= prev.end + min_gap_sec:
            prev.end = max(prev.end, cur.end)
            prev.confidence = max(prev.confidence, cur.confidence)
            if prev.reason != cur.reason and "speech" in (prev.reason, cur.reason):
                prev.reason = "speech"
        else:
            merged.append(
                SpeechSegment(
                    start=cur.start,
                    end=cur.end,
                    confidence=cur.confidence,
                    reason=cur.reason,
                )
            )
    return merged


def _detect_silero_vad(
    samples: np.ndarray,
    sr: int,
    threshold: float = 0.45,
    min_speech_ms: int = 180,
    min_silence_ms: int = 350,
) -> tuple[list[SpeechSegment], str]:
    """Run Silero VAD if available, otherwise fall back to spectral+RMS voice detector."""
    try:
        import torch
        from silero_vad import get_speech_timestamps
        from model_cache import get_silero_vad_model

        model = get_silero_vad_model()
        wav_tensor = torch.from_numpy(samples)
        raw_ts = get_speech_timestamps(
            wav_tensor,
            model,
            sampling_rate=sr,
            threshold=threshold,
            min_speech_duration_ms=min_speech_ms,
            min_silence_duration_ms=min_silence_ms,
            return_seconds=True,
        )
        segs = [
            SpeechSegment(
                start=float(item["start"]),
                end=float(item["end"]),
                confidence=round(min(0.99, max(threshold, 0.78)), 3),
                reason="speech",
            )
            for item in raw_ts
        ]
        return segs, "silero_vad"
    except Exception:
        return _detect_energy_fallback(
            samples,
            sr,
            min_speech_ms=min_speech_ms,
            min_silence_ms=min_silence_ms,
        ), "energy_fallback"


def _detect_energy_fallback(
    samples: np.ndarray,
    sr: int,
    min_speech_ms: int = 180,
    min_silence_ms: int = 350,
    db_threshold: float = -34.0,
) -> list[SpeechSegment]:
    """Lightweight frame-RMS + zero-crossing fallback for environments without Silero weights."""
    frame_len = max(1, int(sr * 0.02))  # 20ms frames
    hop = frame_len
    if len(samples) < frame_len:
        return []

    num_frames = len(samples) // hop
    frames = samples[: num_frames * hop].reshape(num_frames, hop)
    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)
    db = 20.0 * np.log10(rms + 1e-12)

    # Adaptive floor protects against steady ambient noise
    noise_floor = float(np.percentile(db, 15))
    effective_thresh = max(db_threshold, noise_floor + 8.0)

    is_active = db >= effective_thresh
    segs: list[SpeechSegment] = []
    in_seg = False
    seg_start = 0

    for i, active in enumerate(is_active):
        if active and not in_seg:
            in_seg = True
            seg_start = i
        elif not active and in_seg:
            t0 = seg_start * 0.02
            t1 = i * 0.02
            if (t1 - t0) * 1000.0 >= min_speech_ms:
                peak_db = float(np.max(db[seg_start:i]))
                conf = min(0.95, max(0.50, (peak_db - effective_thresh + 10.0) / 25.0))
                segs.append(SpeechSegment(start=t0, end=t1, confidence=round(conf, 3)))
            in_seg = False

    if in_seg:
        t0 = seg_start * 0.02
        t1 = num_frames * 0.02
        if (t1 - t0) * 1000.0 >= min_speech_ms:
            segs.append(SpeechSegment(start=t0, end=t1, confidence=0.75))

    return _merge_intervals(segs, min_gap_sec=min_silence_ms / 1000.0)


def detect_action_combat_windows(
    samples: np.ndarray,
    sr: int,
    window_sec: float = 0.25,
    spike_db_above_median: float = 13.0,
) -> list[SpeechSegment]:
    """Detect gunfire/explosion/combat bursts so silent PvP clutches are never cut out."""
    win_len = max(1, int(sr * window_sec))
    num_win = len(samples) // win_len
    if num_win == 0:
        return []

    blocks = samples[: num_win * win_len].reshape(num_win, win_len)
    rms = np.sqrt(np.mean(blocks ** 2, axis=1) + 1e-12)
    peak = np.max(np.abs(blocks), axis=1)
    crest = peak / (rms + 1e-9)  # Gunshots/impacts have sharp crest factor > 4.0
    db = 20.0 * np.log10(rms + 1e-12)

    median_db = float(np.median(db))
    is_combat = (db >= median_db + spike_db_above_median) | ((db >= median_db + 7.0) & (crest >= 4.2))

    guards: list[SpeechSegment] = []
    for i, flag in enumerate(is_combat):
        if flag:
            t0 = max(0.0, i * window_sec - 0.5)
            t1 = min(len(samples) / sr, (i + 1) * window_sec + 0.8)
            guards.append(
                SpeechSegment(
                    start=round(t0, 3),
                    end=round(t1, 3),
                    confidence=0.82,
                    reason="action_guard",
                )
            )
    return _merge_intervals(guards, min_gap_sec=1.2)


def analyze_vad_cuts(
    speech_wav: str | Path,
    action_wav: str | Path | None = None,
    *,
    vad_threshold: float = 0.45,
    pre_pad_ms: int = 150,
    post_pad_ms: int = 300,
    min_speech_ms: int = 180,
    min_cut_silence_ms: int = 450,
    enable_action_guard: bool = True,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Analyze audio for speech + combat guardrails and produce keep/cut edit plan."""
    if progress_cb:
        progress_cb(25, "vad", "Loading audio waveform for Silero VAD...")

    speech_samples, sr = read_wav_mono(speech_wav)
    total_duration = len(speech_samples) / float(sr)

    if progress_cb:
        progress_cb(45, "vad", "Running Neural Voice Activity Detection...")

    speech_segs, vad_method = _detect_silero_vad(
        speech_samples,
        sr,
        threshold=vad_threshold,
        min_speech_ms=min_speech_ms,
        min_silence_ms=min_cut_silence_ms,
    )

    action_segs: list[SpeechSegment] = []
    if enable_action_guard:
        if progress_cb:
            progress_cb(68, "vad", "Scanning game audio for PvP gunfire/action guardrails...")
        if action_wav and Path(action_wav).exists():
            act_samples, act_sr = read_wav_mono(action_wav)
        else:
            act_samples, act_sr = speech_samples, sr
        action_segs = detect_action_combat_windows(act_samples, act_sr)

    # Apply asymmetric padding (longer post-pad protects soft Thai trailing particles)
    pre_pad = pre_pad_ms / 1000.0
    post_pad = post_pad_ms / 1000.0
    padded: list[SpeechSegment] = []
    for seg in speech_segs:
        padded.append(
            SpeechSegment(
                start=round(max(0.0, seg.start - pre_pad), 3),
                end=round(min(total_duration, seg.end + post_pad), 3),
                confidence=seg.confidence,
                reason="speech",
            )
        )

    keep_segments = _merge_intervals(padded + action_segs, min_gap_sec=min_cut_silence_ms / 1000.0)

    # Derive explicit cut intervals (dead air gaps between keep segments)
    cut_segments: list[dict[str, Any]] = []
    cursor = 0.0
    for seg in keep_segments:
        if seg.start - cursor >= (min_cut_silence_ms / 1000.0):
            cut_segments.append(
                {
                    "start": round(cursor, 3),
                    "end": round(seg.start, 3),
                    "duration": round(seg.start - cursor, 3),
                    "reason": "silence",
                    "confidence": 0.9,
                }
            )
        cursor = max(cursor, seg.end)

    if total_duration - cursor >= (min_cut_silence_ms / 1000.0):
        cut_segments.append(
            {
                "start": round(cursor, 3),
                "end": round(total_duration, 3),
                "duration": round(total_duration - cursor, 3),
                "reason": "silence",
                "confidence": 0.9,
            }
        )

    kept_sec = sum(s.end - s.start for s in keep_segments)
    cut_sec = sum(c["duration"] for c in cut_segments)

    if progress_cb:
        progress_cb(95, "vad", f"Found {len(keep_segments)} keep / {len(cut_segments)} cut segments")

    return {
        "method": vad_method,
        "total_duration": round(total_duration, 3),
        "kept_duration": round(kept_sec, 3),
        "cut_duration": round(cut_sec, 3),
        "time_saved_pct": round((cut_sec / total_duration * 100.0) if total_duration > 0 else 0.0, 1),
        "keep_segments": [s.to_dict() for s in keep_segments],
        "cut_segments": cut_segments,
    }
