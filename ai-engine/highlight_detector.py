"""Combat-Focused Multi-Signal AI Fusion Highlight Detector (FiveM Melee, Story Gunfight & Filter)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

import numpy as np

from audio_utils import read_wav_mono
from transcriber import load_glossary
from video_fast_reader import configure_low_impact_runtime, iter_sampled_frames


ProgressCallback = Callable[[int, str, str], None]

# Premiere Pro marker color indices: 1=Red, 3=Orange, 4=Yellow, 0=Green
CATEGORY_META = {
    "melee_brawl": {"label": "ตีกัน / ไม้พูล-ปากฉลาม", "color_index": 3},
    "gunfight_story": {"label": "สตอรี่ปืน / ยิงกัน", "color_index": 1},
    "kill_combat": {"label": "Kill / Combat", "color_index": 1},
    "callout_fight": {"label": "เปิดฉาก / Callout ตีกัน", "color_index": 4},
}


def compute_audio_reaction_curve(
    samples: np.ndarray,
    sr: int,
    step_sec: float = 0.5,
    combat_mode: str = "all",
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute per-window combat audio score [0..1] and non-fight vehicle drone penalty [0..1]."""
    win_len = max(1, int(sr * step_sec))
    num_win = len(samples) // win_len
    if num_win == 0:
        empty = np.array([], dtype=np.float32)
        return empty, empty, empty

    blocks = samples[: num_win * win_len].reshape(num_win, win_len)
    rms = np.sqrt(np.mean(blocks ** 2, axis=1) + 1e-12)
    peak = np.max(np.abs(blocks), axis=1)
    crest = peak / (rms + 1e-9)
    db = 20.0 * np.log10(rms + 1e-12)

    median_db = float(np.median(db))
    iqr_db = max(3.0, float(np.percentile(db, 75) - np.percentile(db, 25)))
    loud_z = np.clip((db - median_db) / (iqr_db * 1.8), 0.0, 1.0)

    freqs = np.fft.rfftfreq(win_len, d=1.0 / sr)
    low_engine_mask = (freqs >= 35.0) & (freqs <= 190.0)
    melee_voice_mask = (freqs >= 280.0) & (freqs <= 3200.0)
    gun_snap_mask = (freqs >= 1400.0) & (freqs <= 6500.0)

    melee_scores = np.zeros(num_win, dtype=np.float32)
    gun_scores = np.zeros(num_win, dtype=np.float32)
    vehicle_penalty = np.zeros(num_win, dtype=np.float32)

    for i in range(num_win):
        spec = np.abs(np.fft.rfft(blocks[i] * np.hanning(win_len)))
        total_e = float(np.sum(spec) + 1e-9)
        low_ratio = float(np.sum(spec[low_engine_mask]) / total_e)
        mid_ratio = float(np.sum(spec[melee_voice_mask]) / total_e)
        high_ratio = float(np.sum(spec[gun_snap_mask]) / total_e)

        # Steady low-frequency engine rumble / car horn with low crest factor -> penalize!
        if low_ratio > 0.55 and crest[i] < 3.4:
            vehicle_penalty[i] = 1.0
        elif low_ratio > 0.45 and mid_ratio < 0.30 and crest[i] < 3.6:
            vehicle_penalty[i] = 0.6

        # Melee impact: sharp mid-band thuds + shouting vocal energy
        melee_scores[i] = float(np.clip(0.5 * loud_z[i] + 0.35 * mid_ratio + 0.15 * min(1.0, (crest[i] - 2.5) / 3.0), 0.0, 1.0))
        # Gunfight: very high crest bursts (>4.2) + upper transient energy
        crest_gun = float(np.clip((crest[i] - 3.6) / 3.2, 0.0, 1.0))
        gun_scores[i] = float(np.clip(0.45 * loud_z[i] + 0.35 * crest_gun + 0.20 * min(1.0, high_ratio * 2.2), 0.0, 1.0))

    if combat_mode == "melee":
        combat_curve = melee_scores
    elif combat_mode == "gunfight":
        combat_curve = gun_scores
    else:
        combat_curve = np.maximum(melee_scores, gun_scores)

    times = np.arange(num_win, dtype=np.float32) * step_sec
    return times, combat_curve.astype(np.float32), vehicle_penalty


def score_transcript_keywords(
    cues: list[dict[str, Any]],
    num_bins: int,
    step_sec: float,
    glossary: dict[str, Any],
    combat_mode: str = "all",
) -> tuple[np.ndarray, list[str | None], list[list[str]]]:
    """Map Thai FiveM Melee (ไม้พูล/ปากฉลาม), Story Gunfight & Callout keywords to timeline bins."""
    scores = np.zeros(num_bins, dtype=np.float32)
    top_cat: list[str | None] = [None] * num_bins
    matched_words: list[list[str]] = [[] for _ in range(num_bins)]
    kw_map = glossary.get("highlight_keywords", {})

    if combat_mode == "melee":
        cat_priority = [
            ("melee", "melee_brawl", 1.0),
            ("callout", "callout_fight", 0.85),
            ("combat", "melee_brawl", 0.8),
        ]
    elif combat_mode == "gunfight":
        cat_priority = [
            ("gunfight", "gunfight_story", 1.0),
            ("callout", "callout_fight", 0.85),
            ("combat", "gunfight_story", 0.8),
        ]
    else:
        cat_priority = [
            ("melee", "melee_brawl", 1.0),
            ("gunfight", "gunfight_story", 1.0),
            ("callout", "callout_fight", 0.82),
            ("combat", "kill_combat", 0.85),
        ]

    for cue in cues:
        text = str(cue.get("text", ""))
        if not text:
            continue
        t_mid = (float(cue["start"]) + float(cue["end"])) * 0.5
        b = min(num_bins - 1, max(0, int(t_mid / step_sec)))

        for dict_key, marker_cat, weight in cat_priority:
            hits = [kw for kw in kw_map.get(dict_key, []) if kw and kw in text]
            if hits:
                boost = min(1.0, 0.58 + 0.18 * len(hits)) * weight
                if boost > scores[b]:
                    scores[b] = boost
                    top_cat[b] = marker_cat
                matched_words[b].extend(hits)
    return scores, top_cat, matched_words


def compute_visual_activity_curve(
    video_path: str | Path,
    num_bins: int,
    step_sec: float = 0.5,
    killfeed_roi: tuple[float, float, float, float] | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Stream video frames via GPU/NVDEC (or sequential OpenCV) for brawl motion & Kill-Feed ROI activity."""
    visual_scores = np.zeros(num_bins, dtype=np.float32)
    roi_scores = np.zeros(num_bins, dtype=np.float32)
    try:
        import cv2
    except ImportError:
        return visual_scores, roi_scores

    configure_low_impact_runtime(2, lower_priority=False)
    sample_fps = 1.0 / max(0.1, float(step_sec))
    max_dur = float(num_bins) * float(step_sec) + 0.1
    scale_w = 960 if killfeed_roi is not None else 160

    prev_small = None
    prev_luma = None
    prev_roi = None

    for t, frame, _origin, _src_wh, _sc, _tag in iter_sampled_frames(
        video_path,
        start_sec=0.0,
        end_sec=max_dur,
        sample_fps=sample_fps,
        crop_box=None,
        scale_width=scale_w,
        prefer_gpu=True,
        max_threads=2,
    ):
        b = min(num_bins - 1, max(0, int(round(t / step_sec))))
        h, w = frame.shape[:2]
        small = frame if (w == 160 and h <= 120) else cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        luma = float(np.mean(gray))

        if prev_small is not None and prev_luma is not None:
            center_diff = float(np.mean(cv2.absdiff(gray[18:80, 32:128], prev_small[18:80, 32:128]))) / 255.0
            flash_jump = abs(luma - prev_luma) / 255.0
            val = float(np.clip(center_diff * 3.4 + flash_jump * 2.4, 0.0, 1.0))
            if val > visual_scores[b]:
                visual_scores[b] = val

        if killfeed_roi is not None:
            rx, ry, rw, rh = killfeed_roi
            x0 = max(0, min(w - 1, int(rx * w)))
            y0 = max(0, min(h - 1, int(ry * h)))
            x1 = max(x0 + 2, min(w, int((rx + rw) * w)))
            y1 = max(y0 + 2, min(h, int((ry + rh) * h)))
            roi_crop = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
            if prev_roi is not None and prev_roi.shape == roi_crop.shape:
                roi_diff = float(np.mean(cv2.absdiff(roi_crop, prev_roi))) / 255.0
                rval = float(np.clip(roi_diff * 5.0, 0.0, 1.0))
                if rval > roi_scores[b]:
                    roi_scores[b] = rval
            prev_roi = roi_crop

        prev_small = gray
        prev_luma = luma

    return visual_scores, roi_scores


def detect_highlights_fusion(
    wav_path: str | Path,
    *,
    video_path: str | Path | None = None,
    cues: list[dict[str, Any]] | None = None,
    killfeed_roi: tuple[float, float, float, float] | None = None,
    custom_glossary_path: str | Path | None = None,
    combat_mode: str = "all",  # "melee" | "gunfight" | "all"
    verify_with_whisper: bool = False,
    whisper_model: str = "Systran/faster-whisper-large-v3-turbo",
    min_score: float = 52.0,
    cooldown_sec: float = 8.0,
    max_highlights: int = 40,
    step_sec: float = 0.5,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Fuse Combat Audio, Two-Pass Peak Whisper Keywords, and Visual/Kill-Feed while rejecting car drones."""
    step_sec = max(0.25, min(1.5, float(step_sec)))
    if progress_cb:
        progress_cb(20, "highlight", f"Analyzing combat audio ({combat_mode}) & filtering non-fight noise...")

    samples, sr = read_wav_mono(wav_path)
    times, audio_curve, vehicle_penalty = compute_audio_reaction_curve(
        samples, sr, step_sec=step_sec, combat_mode=combat_mode
    )
    num_bins = len(times)
    if num_bins == 0:
        return {"combat_mode": combat_mode, "highlights": [], "signal_weights": {}}

    has_video = bool(video_path and Path(video_path).exists())
    if has_video:
        if progress_cb:
            progress_cb(45, "highlight", "Scanning brawl motion & Kill-Feed ROI activity...")
        vis_curve, roi_curve = compute_visual_activity_curve(
            video_path, num_bins, step_sec=step_sec, killfeed_roi=killfeed_roi
        )
    else:
        vis_curve = np.zeros(num_bins, dtype=np.float32)
        roi_curve = np.zeros(num_bins, dtype=np.float32)

    # Pass 2: Two-Pass Peak-Only Whisper Verification when full cues aren't supplied
    used_two_pass_whisper = False
    if not cues and verify_with_whisper:
        try:
            from transcriber import transcribe_candidate_windows

            pre_score = (0.65 * audio_curve + 0.35 * np.maximum(vis_curve, roi_curve)) * 100.0 - 25.0 * vehicle_penalty
            cand_order = np.argsort(-pre_score)
            cand_windows: list[tuple[float, float]] = []
            seen_bins = np.zeros(num_bins, dtype=bool)
            for b in cand_order:
                if pre_score[b] < max(22.0, min_score * 0.45) or len(cand_windows) >= 15:
                    break
                if seen_bins[b]:
                    continue
                lo = max(0, b - 8)
                hi = min(num_bins, b + 9)
                seen_bins[lo:hi] = True
                t_p = float(times[b])
                cand_windows.append((max(0.0, t_p - 3.0), t_p + 3.0))

            if cand_windows:
                if progress_cb:
                    progress_cb(68, "whisper", f"Pass 2: Verifying {len(cand_windows)} combat peak(s) via GPU Whisper...")
                cues = transcribe_candidate_windows(
                    wav_path,
                    cand_windows,
                    model_name=whisper_model,
                    language="th",
                    custom_glossary_path=custom_glossary_path,
                )
                used_two_pass_whisper = True
        except Exception:
            cues = None

    glossary = load_glossary(custom_glossary_path)
    if cues:
        kw_curve, kw_cats, kw_words = score_transcript_keywords(
            cues, num_bins, step_sec, glossary, combat_mode=combat_mode
        )
    else:
        kw_curve = np.zeros(num_bins, dtype=np.float32)
        kw_cats = [None] * num_bins
        kw_words = [[] for _ in range(num_bins)]

    w_audio = 0.45 if (cues or has_video) else 1.0
    w_kw = 0.35 if cues else 0.0
    w_vis = 0.15 if has_video else 0.0
    w_roi = 0.25 if (has_video and killfeed_roi is not None) else 0.0
    weight_sum = w_audio + w_kw + w_vis + w_roi

    fused = (
        w_audio * audio_curve
        + w_kw * kw_curve
        + w_vis * vis_curve
        + w_roi * roi_curve
    ) / max(1e-6, weight_sum)

    # Multi-signal agreement boost
    agreement = (
        (audio_curve > 0.45).astype(np.int32)
        + (kw_curve > 0.35).astype(np.int32)
        + ((vis_curve > 0.42) | (roi_curve > 0.38)).astype(np.int32)
    )
    # Suppress non-fight car engine/horn drone unless confirmed by fighting keywords or kill-feed
    non_fight_mask = (vehicle_penalty > 0.5) & (kw_curve < 0.25) & (roi_curve < 0.35)
    penalty_pts = np.where(non_fight_mask, 32.0 * vehicle_penalty, 0.0)

    score_0_100 = np.clip(
        fused * 100.0 + np.where(agreement >= 2, 18.0, 0.0) - penalty_pts,
        0.0,
        100.0,
    )

    max_score_seen = round(float(np.max(score_0_100)), 1) if score_0_100.size else 0.0
    max_score_time = round(float(times[int(np.argmax(score_0_100))]), 2) if score_0_100.size else 0.0

    candidates = np.argsort(-score_0_100)
    selected: list[dict[str, Any]] = []
    cooldown_bins = max(1, int(cooldown_sec / step_sec))
    blocked = np.zeros(num_bins, dtype=bool)

    for b in candidates:
        sc = float(score_0_100[b])
        if sc < min_score or len(selected) >= max_highlights:
            break
        if blocked[b]:
            continue

        lo = max(0, b - cooldown_bins)
        hi = min(num_bins, b + cooldown_bins + 1)
        blocked[lo:hi] = True

        reasons = []
        if audio_curve[b] >= 0.45:
            reasons.append("Combat Impact/Voice" if combat_mode != "gunfight" else "Gunshot/Story Spike")
        if kw_words[b]:
            reasons.append("คำสำคัญ: " + ", ".join(sorted(set(kw_words[b]))[:3]))
        if roi_curve[b] >= 0.35:
            reasons.append("Kill-Feed ROI")
        elif vis_curve[b] >= 0.42:
            reasons.append("Brawl Motion/Flash")

        cat = kw_cats[b]
        if cat is None:
            if combat_mode == "melee":
                cat = "melee_brawl"
            elif combat_mode == "gunfight":
                cat = "gunfight_story"
            else:
                cat = "gunfight_story" if roi_curve[b] >= 0.35 else "melee_brawl"

        meta = CATEGORY_META.get(cat, CATEGORY_META["kill_combat"])
        t_center = round(float(times[b]), 2)
        selected.append(
            {
                "id": len(selected) + 1,
                "start": round(max(0.0, t_center - 2.0), 2),
                "peak_time": t_center,
                "end": round(t_center + 3.0, 2),
                "score": round(sc, 1),
                "confidence": round(min(0.99, sc / 100.0), 2),
                "category": cat,
                "label": meta["label"],
                "color_index": meta["color_index"],
                "reasons": reasons or ["Combat Signal"],
            }
        )

    selected.sort(key=lambda x: x["peak_time"])
    if progress_cb:
        progress_cb(95, "highlight", f"Detected {len(selected)} {combat_mode} combat highlight(s)")

    return {
        "combat_mode": combat_mode,
        "two_pass_whisper_verified": used_two_pass_whisper,
        "highlight_count": len(selected),
        "min_score": min_score,
        "max_score_seen": max_score_seen,
        "max_score_time": max_score_time,
        "signal_weights": {
            "audio": w_audio,
            "keywords": w_kw,
            "visual": w_vis,
            "killfeed_roi": w_roi,
        },
        "highlights": selected,
    }
