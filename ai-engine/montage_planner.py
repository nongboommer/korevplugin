"""Beat-Synced Auto-Montage Planner aligning FiveM Kill impacts to BPM Drops/Kicks."""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

from audio_utils import extract_audio_wav
from beat_tracker import analyze_beats, snap_time_to_premiere_frame


def _pick_anchor_beats(
    beats_data: dict[str, Any],
    needed_count: int,
    *,
    mode: str = "drops_and_kicks",
    beats_per_clip: int = 4,
    min_clip_sec: float = 1.2,
) -> list[float]:
    """Select well-spaced target impact timestamps (in music seconds) from beat/drop analysis."""
    if needed_count <= 0:
        return []

    bpm = max(50.0, float(beats_data.get("bpm") or 120.0))
    beats = beats_data.get("beats") or []
    drops = sorted(float(d) for d in (beats_data.get("drops") or []) if float(d) >= 0.4)
    step_sec = max(min_clip_sec, (60.0 / bpm) * max(1, int(beats_per_clip)))

    candidates: list[float] = []
    if mode == "drops_and_kicks":
        for d in drops:
            if not candidates or (d - candidates[-1] >= min_clip_sec):
                candidates.append(d)
        # Supplement with Beat/Kick grid peaks spaced by step_sec if drops are fewer than needed clips
        last_t = candidates[-1] if candidates else 0.0
        for b in beats:
            t = float(b.get("time") or 0.0)
            if t < 1.0:
                continue
            if any(abs(t - c) < min_clip_sec for c in candidates):
                continue
            if not candidates or (t - last_t >= step_sec):
                candidates.append(t)
                last_t = t
        candidates.sort()
    else:
        grid = [float(b.get("time") or 0.0) for b in beats if float(b.get("time") or 0.0) >= 0.8]
        if not grid:
            t = 1.5
            while len(candidates) < needed_count:
                candidates.append(t)
                t += step_sec
        else:
            stride = max(1, int(beats_per_clip))
            for idx in range(0, len(grid), stride):
                t = grid[idx]
                if not candidates or (t - candidates[-1] >= min_clip_sec):
                    candidates.append(t)

    # Synthesize extra grid anchors at song tempo if track is shorter than clip count
    anchor_step = step_sec
    if not candidates:
        candidates = [2.0]
    while len(candidates) < needed_count:
        candidates.append(candidates[-1] + anchor_step)

    return candidates[:needed_count]


def plan_beat_synced_montage(
    highlights: list[dict[str, Any]],
    beats_data: dict[str, Any] | None = None,
    *,
    music_path: str = "",
    mode: str = "drops_and_kicks",
    beats_per_clip: int = 4,
    intro_buildup_sec: float = 2.8,
    min_clip_sec: float = 1.2,
    fps: float = 60.0,
) -> dict[str, Any]:
    """Build frame-exact sequence edit list syncing every Kill trigger frame onto a Beat/Drop."""
    if not highlights:
        raise ValueError("ไม่มีคลิปไฮไลท์สำหรับประกอบ Beat-Sync Montage")

    if beats_data is None:
        if not music_path or not Path(music_path).exists():
            raise ValueError("กรุณาวิเคราะห์ Beat ในแท็บ Beat หรือเลือกเพลงจากแท็บ Music ก่อนครับ")
        with tempfile.TemporaryDirectory(prefix="qorex_montage_") as tmp:
            wav = Path(tmp) / "montage_music.wav"
            extract_audio_wav(music_path, wav, audio_stream_index=0, sample_rate=22050)
            beats_data = analyze_beats(wav, fps=fps, subdivision="1/1", mode="all")

    anchors = _pick_anchor_beats(
        beats_data,
        len(highlights),
        mode=mode,
        beats_per_clip=beats_per_clip,
        min_clip_sec=min_clip_sec,
    )

    bpm = round(float(beats_data.get("bpm") or 120.0), 2)
    safe_buildup = max(0.8, min(5.0, float(intro_buildup_sec)))
    first_anchor = anchors[0]
    # Trim dead music intro so Clip #1's kill impact hits right on Drop/Beat #1
    music_in_sec = max(0.0, round(first_anchor - safe_buildup, 4))
    seq_anchors = [max(0.4, a - music_in_sec) for a in anchors]

    planned_clips: list[dict[str, Any]] = []
    fx_triggers: list[float] = []
    cursor_seq = 0.0

    for idx, hl in enumerate(highlights):
        media_path = str(hl.get("media_path") or hl.get("path") or "")
        trig_list = hl.get("trigger_media_times") or []
        raw_in = float(hl.get("media_in") if hl.get("media_in") is not None else hl.get("start") or 0.0)
        raw_out = float(hl.get("media_out") if hl.get("media_out") is not None else hl.get("end") or (raw_in + 3.0))
        trigger_media = float(trig_list[0]) if trig_list else float(hl.get("peak_time") or ((raw_in + raw_out) * 0.5))

        t_impact_seq = snap_time_to_premiere_frame(seq_anchors[idx], fps=fps)["time"]
        if t_impact_seq <= cursor_seq + 0.25:
            t_impact_seq = snap_time_to_premiere_frame(cursor_seq + 0.5, fps=fps)["time"]

        # Allocate natural post-kill tail between this impact and the next beat buildup
        if idx + 1 < len(seq_anchors):
            gap_to_next = max(0.8, seq_anchors[idx + 1] - t_impact_seq)
            post_tail = min(1.1, max(0.3, gap_to_next * 0.38))
        else:
            post_tail = 1.6

        seq_start = snap_time_to_premiere_frame(cursor_seq, fps=fps)["time"]
        lead_in = max(0.25, t_impact_seq - seq_start)

        if trigger_media < lead_in:
            # Clamp lead-in if highlight starts very close to beginning of raw source file
            use_media_in = 0.0
            seq_start = snap_time_to_premiere_frame(max(0.0, t_impact_seq - trigger_media), fps=fps)["time"]
        else:
            use_media_in = snap_time_to_premiere_frame(trigger_media - lead_in, fps=fps)["time"]

        use_media_out = snap_time_to_premiere_frame(trigger_media + post_tail, fps=fps)["time"]
        clip_dur = max(0.4, use_media_out - use_media_in)
        seq_end = snap_time_to_premiere_frame(seq_start + clip_dur, fps=fps)["time"]

        # Exact sequence timestamp where impact frame lands
        actual_impact_seq = snap_time_to_premiere_frame(seq_start + (trigger_media - use_media_in), fps=fps)["time"]
        fx_triggers.append(actual_impact_seq)

        planned_clips.append(
            {
                "index": idx + 1,
                "media_path": media_path,
                "media_in": use_media_in,
                "media_out": use_media_out,
                "seq_start": seq_start,
                "seq_end": seq_end,
                "impact_seq_time": actual_impact_seq,
                "kill_count": int(hl.get("kill_count") or 1),
                "label": str(hl.get("label") or hl.get("template_name") or f"Clip #{idx + 1}"),
            }
        )
        cursor_seq = seq_end

    total_dur = planned_clips[-1]["seq_end"] if planned_clips else 0.0
    return {
        "bpm": bpm,
        "mode": mode,
        "fps": fps,
        "music_path": music_path,
        "music_in_sec": music_in_sec,
        "total_duration_sec": round(total_dur, 4),
        "clip_count": len(planned_clips),
        "fx_trigger_times": fx_triggers,
        "clips": planned_clips,
    }
