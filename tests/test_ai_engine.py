"""Unit and synthetic signal integration tests for the FiveM AI Engine."""

from __future__ import annotations

import json
import re
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch
import wave
from pathlib import Path

import numpy as np


ROOT = Path(__file__).resolve().parent.parent
AI_DIR = ROOT / "ai-engine"
if str(AI_DIR) not in sys.path:
    sys.path.insert(0, str(AI_DIR))

from beat_tracker import PREMIERE_TICKS_PER_SEC, analyze_beats, snap_time_to_premiere_frame
from cache_utils import (
    compute_fast_media_fingerprint,
    load_cached_result,
    make_cache_key,
    plan_audio_chunks,
    save_cached_result,
)
from censor_detector import detect_censor_hits, generate_censor_beep_wav
from content_generator import detect_meme_callout_hits, generate_creator_package
from highlight_detector import detect_highlights_fusion
from montage_planner import plan_beat_synced_montage
from music_fetcher import (
    _transcode_audio_with_ffmpeg,
    classify_music_query,
    resolve_spotify_metadata,
    sanitize_filename,
    scan_music_library,
    update_music_library_item,
)
from prfpset_parser import get_prfpset_detail, scan_prfpset_directory
from reframe_tracker import detect_impact_focus_point, smooth_center_path, track_subject_for_reframe
from symbol_scanner import load_symbol_template, scan_clips_for_symbols, score_frame_against_templates
from transcriber import (
    apply_fivem_glossary,
    assign_speakers_acoustic,
    build_popup_cues,
    build_vad_gated_wav,
    export_cues_to_srt,
    load_glossary,
    segment_thai_words,
    thai_phonetic_skeleton,
)
from vad_cutter import analyze_vad_cuts


def _write_mono_wav(path: Path, samples: np.ndarray, sr: int = 16000) -> Path:
    pcm = np.clip(samples, -1.0, 1.0)
    pcm16 = (pcm * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm16.tobytes())
    return path


class TestDependencySync(unittest.TestCase):
    """requirements.txt and pyproject.toml must list the same packages and versions."""

    @staticmethod
    def _package_name(spec: str) -> str:
        return re.split(r"[<>=!~\[ ]", spec.strip(), maxsplit=1)[0].lower()

    def test_requirements_match_pyproject(self) -> None:
        req_specs = []
        raw_req = (AI_DIR / "requirements.txt").read_text(encoding="utf-8")
        for line in raw_req.splitlines():
            spec = line.split("#", 1)[0].strip()
            if spec:
                req_specs.append(spec)

        py_specs = tomllib.loads((AI_DIR / "pyproject.toml").read_text(encoding="utf-8"))["project"]["dependencies"]

        req_map = {self._package_name(s): s for s in req_specs}
        py_map = {self._package_name(s): s for s in py_specs}

        self.assertEqual(
            sorted(set(py_map) - set(req_map)),
            [],
            "Packages listed in pyproject.toml but missing from requirements.txt",
        )
        self.assertEqual(
            sorted(set(req_map) - set(py_map)),
            [],
            "Packages listed in requirements.txt but missing from pyproject.toml",
        )
        version_diffs = [
            f"{name}: requirements='{req_map[name]}' vs pyproject='{py_map[name]}'"
            for name in sorted(set(req_map) & set(py_map))
            if req_map[name] != py_map[name]
        ]
        self.assertEqual(version_diffs, [], "Version specs differ between the two dependency files")


class TestCacheUtils(unittest.TestCase):
    def test_fingerprint_and_cache_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            media = tmp_path / "clip.wav"
            _write_mono_wav(media, np.zeros(16000, dtype=np.float32))
            fp = compute_fast_media_fingerprint(media)
            key = make_cache_key(fp, "vad-cut", {"threshold": 0.45})
            save_cached_result(key, {"ok": True, "segments": [1, 2]}, cache_dir=tmp_path)
            loaded = load_cached_result(key, cache_dir=tmp_path)
            self.assertEqual(loaded, {"ok": True, "segments": [1, 2]})

    def test_chunk_planner(self) -> None:
        chunks = plan_audio_chunks(1500.0, chunk_duration_sec=600.0, overlap_sec=2.0)
        self.assertEqual(len(chunks), 3)
        self.assertEqual(chunks[0]["start"], 0.0)
        self.assertEqual(chunks[-1]["end"], 1500.0)


class TestVadCutter(unittest.TestCase):
    def test_action_keep_guardrail_protects_silent_gunfire(self) -> None:
        sr = 16000
        dur = 8.0
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        speech = np.zeros_like(t)
        # Speech window at [0.5, 2.0]
        speech_mask = (t >= 0.5) & (t <= 2.0)
        speech[speech_mask] = 0.25 * np.sin(2 * np.pi * 220 * t[speech_mask])

        # Action track has sharp gunshot bursts at [4.8, 5.2] while mic is silent
        action = speech.copy()
        for burst_t in [4.85, 5.05, 5.25]:
            idx0 = int(burst_t * sr)
            idx1 = min(len(action), idx0 + int(0.03 * sr))
            action[idx0:idx1] = 0.92 * np.sin(2 * np.pi * 1100 * t[idx0:idx1])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            sp_wav = _write_mono_wav(tmp_dir / "speech.wav", speech, sr)
            act_wav = _write_mono_wav(tmp_dir / "action.wav", action, sr)

            res = analyze_vad_cuts(
                sp_wav,
                action_wav=act_wav,
                pre_pad_ms=100,
                post_pad_ms=250,
                min_cut_silence_ms=450,
                enable_action_guard=True,
            )

            keep = res["keep_segments"]
            # Must keep both speech (~0.5-2.0) AND combat burst (~4.3-6.0)
            self.assertTrue(any(s["start"] <= 0.6 and s["end"] >= 2.0 for s in keep))
            self.assertTrue(any(s["reason"] == "action_guard" and s["start"] <= 5.0 <= s["end"] for s in keep))
            # Dead air [2.3, 4.3] and [6.1, 8.0] should be cut
            self.assertGreaterEqual(len(res["cut_segments"]), 1)


class TestThaiTranscriberAndGlossary(unittest.TestCase):
    def test_glossary_and_popup_cues(self) -> None:
        glossary = load_glossary()
        fixed, changed = apply_fivem_glossary("ชุปหน่อย หมอ มา หัว แตก ไฟเอ็ม", glossary)
        self.assertTrue(changed)
        self.assertIn("ชุบหน่อย", fixed)
        self.assertIn("หมอมา", fixed)
        self.assertIn("หัวแตก", fixed)
        self.assertIn("FiveM", fixed)

        # Phonetic fuzzy correction handles novel Whisper sound-alike misspellings
        self.assertEqual(thai_phonetic_skeleton("ปากฉลาม"), thai_phonetic_skeleton("ปากชลาม"))
        fuzzy_fixed, fuzzy_changed = apply_fivem_glossary("เอา ปาดฉลาม กับ ไม่พูล มา", glossary)
        self.assertTrue(fuzzy_changed)
        self.assertIn("ปากฉลาม", fuzzy_fixed)
        self.assertIn("ไม้พูล", fuzzy_fixed)

        ff_glossary = load_glossary(ROOT / "presets" / "freefire_glossary.json")
        ff_fixed, ff_changed = apply_fivem_glossary("วันแทป ตั้งไอซ์วอร์ แล้ว บูญ่า เลย", ff_glossary)
        self.assertTrue(ff_changed)
        self.assertIn("One-Tap", ff_fixed)
        self.assertIn("ไอซ์วอ", ff_fixed)
        self.assertIn("BOOYAH!", ff_fixed)

        # General profile preserves neutral Thai without injecting FiveM slang
        gen_glossary = load_glossary(profile="general")
        gen_fixed, _ = apply_fivem_glossary("อยู่ตึก 5m กินข้าว", gen_glossary)
        self.assertNotIn("FiveM", gen_fixed)

        # Multi-clip trimmed timeline transcription maps cues accurately to sequence timestamps without overlap
        from transcriber import transcribe_timeline_clips
        from types import SimpleNamespace

        sr_t = 16000
        sig_full = np.zeros(sr_t * 6, dtype=np.float32)
        with tempfile.TemporaryDirectory() as tl_tmp:
            tl_dir = Path(tl_tmp)
            tl_wav = _write_mono_wav(tl_dir / "timeline_src.wav", sig_full, sr_t)
            fake_segs = [
                SimpleNamespace(
                    start=0.2,
                    end=1.8,
                    text="วันแทปเลย",
                    avg_logprob=-0.25,
                    words=[
                        SimpleNamespace(word="วันแทป", start=0.2, end=0.9, probability=0.92),
                        SimpleNamespace(word="เลย", start=1.0, end=1.6, probability=0.91),
                    ],
                )
            ]
            fake_model = SimpleNamespace(transcribe=lambda *a, **kw: (iter(fake_segs), SimpleNamespace(language="th")))
            with patch("transcriber._load_whisper_with_fallback", return_value=(fake_model, "cuda", "float16")):
                tl_res = transcribe_timeline_clips(
                    [
                        {"name": "clipA", "mediaPath": str(tl_wav), "inPoint": 1.0, "outPoint": 3.0, "start": 10.0, "end": 12.0, "trackIndex": 0},
                        {"name": "clipB", "mediaPath": str(tl_wav), "inPoint": 3.5, "outPoint": 5.5, "start": 12.0, "end": 14.0, "trackIndex": 0},
                    ],
                    work_dir=tl_dir / "work",
                    glossary_profile="freefire",
                    vad_pre_gate=False,
                    out_srt_path=tl_dir / "out_tl.srt",
                )
            self.assertEqual(tl_res["cue_count"], 2)
            self.assertGreaterEqual(tl_res["cues"][0]["start"], 10.0)
            self.assertLessEqual(tl_res["cues"][0]["end"], 12.0)
            self.assertGreaterEqual(tl_res["cues"][1]["start"], 12.0)
            self.assertLess(tl_res["cues"][0]["end"], tl_res["cues"][1]["start"])
            self.assertIn("One-Tap", tl_res["cues"][0]["text"])
            self.assertTrue((tl_dir / "out_tl.srt").exists())

        # Test Silero VAD Pre-Gating zeros out dead air while preserving speech-like formants
        sr = 16000
        t = np.linspace(0, 4.0, sr * 4, endpoint=False)
        sig = np.zeros_like(t)
        mask = (t >= 1.0) & (t <= 2.4)
        tm = t[mask]
        # Speech-like multi-harmonic + syllabic amplitude envelope
        env = 0.5 + 0.5 * np.sin(2 * np.pi * 4.5 * tm)
        sig[mask] = 0.30 * env * (
            0.55 * np.sin(2 * np.pi * 190 * tm)
            + 0.30 * np.sin(2 * np.pi * 570 * tm)
            + 0.15 * np.sin(2 * np.pi * 1350 * tm)
        )
        with tempfile.TemporaryDirectory() as g_tmp:
            in_w = _write_mono_wav(Path(g_tmp) / "raw.wav", sig, sr)
            gated_w, intervals = build_vad_gated_wav(in_w, Path(g_tmp) / "gated.wav", vad_threshold=0.25)
            self.assertTrue(gated_w.exists())
            # Either neural VAD finds the speech region or falls back safely preserving raw audio
            self.assertTrue(len(intervals) >= 1 or gated_w == in_w)

        tokens = segment_thai_words("ชุบหน่อยเพื่อนหมอมาแล้ว")
        self.assertGreaterEqual(len(tokens), 2)

        raw_segments = [
            {
                "start": 1.0,
                "end": 3.2,
                "text": "ชุปหน่อยเพื่อนหมอมาแล้วรีบว้าบมา",
                "confidence": 0.62,
                "words": [
                    {"word": "ชุปหน่อย", "start": 1.0, "end": 1.6, "probability": 0.61},
                    {"word": "เพื่อน", "start": 1.6, "end": 2.0, "probability": 0.88},
                    {"word": "หมอ มา", "start": 2.0, "end": 2.6, "probability": 0.64},
                    {"word": "แล้ว", "start": 2.6, "end": 2.8, "probability": 0.90},
                    {"word": "ว้าบ", "start": 2.8, "end": 3.2, "probability": 0.55},
                ],
            }
        ]
        cues = build_popup_cues(raw_segments, glossary, max_words_per_cue=3, max_chars_per_cue=20)
        self.assertGreaterEqual(len(cues), 2)
        self.assertTrue(any(c["low_confidence"] for c in cues))
        self.assertTrue(any("ชุบหน่อย" in c["text"] for c in cues))

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            wav_p = _write_mono_wav(tmp_dir / "spk.wav", np.random.default_rng(42).normal(0, 0.1, 16000 * 4))
            cues_spk = assign_speakers_acoustic(cues, wav_p, num_speakers=2)
            self.assertIn("color", cues_spk[0])

            srt_p = export_cues_to_srt(cues_spk, tmp_dir / "out.srt")
            srt_txt = srt_p.read_text(encoding="utf-8")
            self.assertIn("00:00:01,000 -->", srt_txt)


class TestHighlightFusion(unittest.TestCase):
    def test_audio_plus_keyword_fusion(self) -> None:
        sr = 16000
        dur = 10.0
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        audio = 0.02 * np.sin(2 * np.pi * 150 * t)
        # Loud reaction scream/laughter spike around 4.5s - 5.5s
        mask = (t >= 4.5) & (t <= 5.5)
        audio[mask] = 0.85 * np.sin(2 * np.pi * 2100 * t[mask])

        cues = [
            {"start": 4.4, "end": 5.6, "text": "เห้ย หัวแตก หมดตี้ 555"},
            {"start": 1.0, "end": 1.5, "text": "เดินเล่นเฉยๆ"},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            wav_p = _write_mono_wav(Path(tmp) / "hl.wav", audio, sr)
            res = detect_highlights_fusion(wav_p, cues=cues, combat_mode="gunfight", min_score=45.0, cooldown_sec=4.0)
            self.assertGreaterEqual(res["highlight_count"], 1)
            top = res["highlights"][0]
            self.assertAlmostEqual(top["peak_time"], 4.75, delta=1.0)
            self.assertEqual(top["category"], "gunfight_story")

    def test_melee_mode_and_car_engine_rejection(self) -> None:
        sr = 16000
        dur = 10.0
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        # Steady 80Hz car engine drone across 0..5s
        audio = 0.55 * np.sin(2 * np.pi * 80 * t)
        # Brawl melee impact + shouting at 7.0..8.0s
        b_mask = (t >= 7.0) & (t <= 8.0)
        audio[b_mask] = 0.85 * np.sin(2 * np.pi * 1100 * t[b_mask])

        cues = [
            {"start": 2.0, "end": 3.0, "text": "ขับรถไปซื้อข้าว"},
            {"start": 7.0, "end": 8.0, "text": "เอาไม้พูลกับปากฉลามมาสับเลย"},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            wav_p = _write_mono_wav(Path(tmp) / "melee.wav", audio, sr)
            res = detect_highlights_fusion(wav_p, cues=cues, combat_mode="melee", min_score=48.0, cooldown_sec=3.0)
            self.assertGreaterEqual(res["highlight_count"], 1)
            self.assertTrue(all(h["peak_time"] >= 6.5 for h in res["highlights"]))
            self.assertEqual(res["highlights"][0]["category"], "melee_brawl")

    def test_two_pass_peak_whisper_verification_loop(self) -> None:
        from unittest.mock import patch

        sr = 16000
        dur = 8.0
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        audio = 0.02 * np.sin(2 * np.pi * 120 * t)
        b_mask = (t >= 4.0) & (t <= 5.0)
        audio[b_mask] = 0.85 * np.sin(2 * np.pi * 1100 * t[b_mask])

        with tempfile.TemporaryDirectory() as tmp:
            wav_p = _write_mono_wav(Path(tmp) / "twopass.wav", audio, sr)
            fake_cues = [{"start": 4.1, "end": 4.9, "text": "เอาไม้พูลฟาดเลย"}]
            with patch("transcriber.transcribe_candidate_windows", return_value=fake_cues) as mock_tw:
                res = detect_highlights_fusion(
                    wav_p,
                    combat_mode="melee",
                    verify_with_whisper=True,
                    min_score=45.0,
                )
                self.assertTrue(mock_tw.called)
                self.assertTrue(res["two_pass_whisper_verified"])
                self.assertGreaterEqual(res["highlight_count"], 1)
                self.assertEqual(res["highlights"][0]["category"], "melee_brawl")


class TestCensorAndImpactPoint(unittest.TestCase):
    def test_censor_scan_and_beep_wav(self) -> None:
        cues = [
            {"id": 1, "start": 1.0, "end": 2.4, "text": "เหี้ยอะไรวะ เอาไม้พูลตีแม่ง"},
            {"id": 2, "start": 3.0, "end": 4.0, "text": "สวัสดีครับหมอ"},
        ]
        res = detect_censor_hits(cues, custom_words=["ตีแม่ง"])
        self.assertGreaterEqual(res["censor_count"], 2)
        self.assertTrue(all(h["cue_id"] == 1 for h in res["hits"]))

        with tempfile.TemporaryDirectory() as tmp:
            beep_p = generate_censor_beep_wav(Path(tmp) / "beep.wav", duration_sec=0.5)
            self.assertTrue(beep_p.exists())
            self.assertGreater(beep_p.stat().st_size, 1000)

    def test_impact_focus_point_tracking(self) -> None:
        import cv2

        with tempfile.TemporaryDirectory() as tmp:
            vid_path = Path(tmp) / "brawl.avi"
            writer = cv2.VideoWriter(str(vid_path), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (320, 180))
            self.assertTrue(writer.isOpened())
            try:
                for i in range(10):
                    frame = np.zeros((180, 320, 3), dtype=np.uint8)
                    # Linearly moving fighters on the right side (x ~ 200..254)
                    dx = 200 + i * 6
                    cv2.rectangle(frame, (dx - 16, 65), (dx + 16, 125), (255, 255, 255), -1)
                    writer.write(frame)
            finally:
                writer.release()

            pt = detect_impact_focus_point(vid_path, time_sec=0.4)
            self.assertEqual(pt["method"], "motion_focus")
            self.assertGreater(pt["x_norm"], 0.60)


class TestBeatTrackerAndReframe(unittest.TestCase):
    def test_zero_drift_premiere_tick_snapping_and_bpm(self) -> None:
        snap = snap_time_to_premiere_frame(1.0001, fps=60.0)
        self.assertEqual(snap["frame"], 60)
        self.assertEqual(snap["ticks"], str(PREMIERE_TICKS_PER_SEC))

        # Generate 120 BPM (0.5s interval) synthetic kick drum track
        sr = 22050
        dur = 6.0
        audio = np.zeros(int(sr * dur), dtype=np.float32)
        for beat_t in np.arange(0.5, 5.6, 0.5):
            idx = int(beat_t * sr)
            len_k = int(0.08 * sr)
            kt = np.linspace(0, 0.08, len_k, endpoint=False)
            kick = 0.9 * np.sin(2 * np.pi * 75.0 * kt) * np.exp(-35 * kt)
            audio[idx : idx + len_k] += kick

        with tempfile.TemporaryDirectory() as tmp:
            wav_p = _write_mono_wav(Path(tmp) / "beats.wav", audio, sr)
            res = analyze_beats(wav_p, fps=60.0, subdivision="1/1", mode="kick")
            self.assertGreaterEqual(res["beat_count"], 5)
            self.assertTrue(40.0 <= res["bpm"] <= 240.0)

    def test_reframe_smoothing(self) -> None:
        smoothed = smooth_center_path([0.5, 0.51, 0.85, 0.86, 0.10], smoothing=0.2, deadzone=0.04)
        self.assertEqual(len(smoothed), 5)
        self.assertEqual(smoothed[0], 0.5)
        # Deadzone holds small jitter [0.51] steady
        self.assertEqual(smoothed[1], 0.5)
        # Clamped max <= 0.80
        self.assertLessEqual(max(smoothed), 0.80)

    def test_reframe_tracker_video(self) -> None:
        import cv2

        with tempfile.TemporaryDirectory() as tmp:
            vid_path = Path(tmp) / "motion.avi"
            fourcc = cv2.VideoWriter_fourcc(*"MJPG")
            writer = cv2.VideoWriter(str(vid_path), fourcc, 10.0, (320, 180))
            self.assertTrue(writer.isOpened())
            try:
                for i in range(15):
                    frame = np.zeros((180, 320, 3), dtype=np.uint8)
                    cx = 60 + i * 14
                    cv2.rectangle(frame, (cx - 20, 50), (cx + 20, 130), (255, 255, 255), -1)
                    writer.write(frame)
            finally:
                writer.release()

            res = track_subject_for_reframe(vid_path, sample_interval_sec=0.2, smoothing=0.3)
            self.assertGreaterEqual(res["keyframe_count"], 4)
            xs = [kf["x_norm"] for kf in res["keyframes"]]
            self.assertGreater(xs[-1], xs[0])


class TestKillSymbolScanner(unittest.TestCase):
    @staticmethod
    def _draw_skull_icon(canvas: np.ndarray, cx: int, cy: int, r: int = 18) -> None:
        import cv2

        cv2.circle(canvas, (cx, cy), r, (245, 245, 245), 2)
        cv2.circle(canvas, (cx, cy - 2), r - 6, (255, 255, 255), -1)
        cv2.circle(canvas, (cx - 4, cy - 4), 2, (15, 15, 15), -1)
        cv2.circle(canvas, (cx + 4, cy - 4), 2, (15, 15, 15), -1)
        cv2.line(canvas, (cx - 4, cy + 5), (cx + 4, cy + 5), (20, 20, 20), 2)

    def test_hybrid_matching_negative_suppression_and_multikill_merge(self) -> None:
        import cv2

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            # Create clean symbol template on dark neutral background
            tpl_canvas = np.full((48, 48, 3), 35, dtype=np.uint8)
            self._draw_skull_icon(tpl_canvas, 24, 24, r=18)
            tpl_path = tmp_dir / "skull_tpl.png"
            cv2.imwrite(str(tpl_path), tpl_canvas)

            # Create a frame with green grass background & verify hybrid score > 65%
            test_frame = np.full((360, 640, 3), (38, 125, 45), dtype=np.uint8)
            self._draw_skull_icon(test_frame, 320, 220, r=18)

            roi_norm = [
                (320 - 24) / 640.0,
                (220 - 24) / 360.0,
                48.0 / 640.0,
                48.0 / 360.0,
            ]
            tpl_item = {"id": "skull1", "name": "WhiteSkull", "path": str(tpl_path), "roi_norm": roi_norm, "enabled": True}
            tpl = load_symbol_template(tpl_item)
            score_res = score_frame_against_templates(test_frame, [tpl], region_lock=True)
            self.assertGreaterEqual(score_res["best_score_pct"], 65.0)

            # Negative suppression should drop score sharply if false patch is marked negative
            neg_patch = test_frame[220 - 24 : 220 + 24, 320 - 24 : 320 + 24]
            neg_path = tmp_dir / "neg.png"
            cv2.imwrite(str(neg_path), neg_patch)
            neg_tpl = load_symbol_template({"id": "neg1", "name": "Neg", "path": str(neg_path)})
            suppressed_res = score_frame_against_templates(test_frame, [tpl], negative_templates=[neg_tpl], region_lock=True)
            self.assertLess(suppressed_res["best_score_pct"], 45.0)

            # Build 11-second synthetic gameplay clip at 10fps:
            # Kill 1 at [2.0..2.5s], Kill 2 at [4.2..4.6s] (gap 1.7s <= merge_gap=3.0s => merge!)
            # Single-frame flicker at t=6.8s (1 frame only => rejected by temporal persistence!)
            # Kill 3 at [9.2..9.7s] (gap 4.6s > merge_gap=3.0s => separate clip!)
            vid_path = tmp_dir / "kills.avi"
            writer = cv2.VideoWriter(str(vid_path), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (640, 360))
            self.assertTrue(writer.isOpened())
            try:
                for f_idx in range(110):
                    t = f_idx / 10.0
                    bg_color = (45, 95, 55) if int(t) % 2 == 0 else (70, 70, 80)
                    frame = np.full((360, 640, 3), bg_color, dtype=np.uint8)
                    if (2.0 <= t <= 2.5) or (4.2 <= t <= 4.6) or (9.2 <= t <= 9.7):
                        self._draw_skull_icon(frame, 320, 220, r=18)
                    elif f_idx == 68:
                        # Faint 1-frame flicker artifact
                        cv2.circle(frame, (320, 220), 18, (180, 180, 180), 1)
                    writer.write(frame)
            finally:
                writer.release()

            scan_res = scan_clips_for_symbols(
                [{"name": "test_clip", "mediaPath": str(vid_path), "inPoint": 0.0, "outPoint": 11.0, "start": 0.0, "trackIndex": 0}],
                [tpl_item],
                strictness_pct=60.0,
                pre_sec=1.5,
                post_sec=0.2,
                merge_gap_sec=3.0,
                region_lock=True,
                audio_boost=False,
                coarse_fps=5.0,
                fine_fps=10.0,
            )
            self.assertEqual(scan_res["highlight_count"], 2)
            self.assertGreaterEqual(scan_res["scanned_frames"], 50)
            self.assertGreaterEqual(scan_res["max_score_seen"], 60.0)
            self.assertEqual(scan_res["highlights"][0]["kill_count"], 2)
            self.assertEqual(len(scan_res["highlights"][0]["trigger_media_times"]), 2)
            self.assertEqual(scan_res["highlights"][1]["kill_count"], 1)

            # High strictness on dimmed clip -> 0 matches yet reports accurate max_score_seen for 0-match recovery UI
            dim_vid = tmp_dir / "dim_kills.avi"
            d_writer = cv2.VideoWriter(str(dim_vid), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (640, 360))
            self.assertTrue(d_writer.isOpened())
            try:
                for f_idx in range(30):
                    bg = np.full((360, 640, 3), (45, 75, 55), dtype=np.uint8)
                    if 10 <= f_idx <= 14:
                        cv2.circle(bg, (320, 220), 18, (140, 145, 140), 1)
                    d_writer.write(bg)
            finally:
                d_writer.release()

            zero_res = scan_clips_for_symbols(
                [{"name": "dim_clip", "mediaPath": str(dim_vid), "inPoint": 0.0, "outPoint": 3.0, "start": 0.0, "trackIndex": 0}],
                [tpl_item],
                strictness_pct=92.0,
                region_lock=True,
                audio_boost=False,
                coarse_fps=5.0,
            )
            self.assertEqual(zero_res["highlight_count"], 0)
            self.assertGreater(zero_res["scanned_frames"], 0)
            self.assertGreater(zero_res["max_score_seen"], 10.0)

            # Cross-resolution matching (template cropped at 640x360 matching 960x540 1.5x frame)
            scaled_tpl = load_symbol_template({
                **tpl_item,
                "source_width": 640,
                "source_height": 360,
            })
            upscaled_frame = cv2.resize(test_frame, (960, 540), interpolation=cv2.INTER_LINEAR)
            xres_score = score_frame_against_templates(upscaled_frame, [scaled_tpl], region_lock=True)
            self.assertGreaterEqual(xres_score["best_score_pct"], 65.0)

            # Fast NVDEC/FFmpeg ROI pipe scan on real H.264 MP4 + scan-symbols caching
            mp4_avi = tmp_dir / "mp4_src.avi"
            mw = cv2.VideoWriter(str(mp4_avi), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (640, 360))
            self.assertTrue(mw.isOpened())
            try:
                for f_idx in range(30):
                    fr = np.full((360, 640, 3), (45, 90, 50), dtype=np.uint8)
                    if 10 <= f_idx <= 18:
                        self._draw_skull_icon(fr, 320, 220, r=18)
                    mw.write(fr)
            finally:
                mw.release()

            import contextlib
            import io
            import subprocess
            import json as _json
            import engine as _engine
            from audio_utils import find_binary
            from cache_utils import DEFAULT_CACHE_DIR

            mp4_path = tmp_dir / "clip_fast.mp4"
            ff = find_binary("ffmpeg")
            subprocess.run([ff, "-y", "-hide_banner", "-loglevel", "error", "-i", str(mp4_avi), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mp4_path)], check=True)
            fast_res = scan_clips_for_symbols(
                [{"name": "clip_fast", "mediaPath": str(mp4_path), "inPoint": 0.0, "outPoint": 3.0, "start": 0.0, "trackIndex": 0}],
                [tpl_item],
                strictness_pct=60.0,
                region_lock=True,
                audio_boost=False,
                coarse_fps=3.0,
                fine_fps=10.0,
            )
            self.assertEqual(fast_res["highlight_count"], 1)
            self.assertIn("ffmpeg_", fast_res["decoder_backend"])

            cfg_p = tmp_dir / "scan_cfg.json"
            cfg_p.write_text(_json.dumps({
                "clips": [{"name": "clip_fast", "mediaPath": str(mp4_path), "inPoint": 0.0, "outPoint": 3.0, "start": 0.0, "trackIndex": 0}],
                "templates": [tpl_item],
                "strictness": 60.0,
                "region_lock": True,
                "audio_boost": False,
                "coarse_fps": 3.0,
            }), encoding="utf-8")
            before_cache = set(DEFAULT_CACHE_DIR.glob("scan-symbols_symbatch_*.json")) if DEFAULT_CACHE_DIR.exists() else set()
            try:
                buf1, buf2 = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(buf1):
                    self.assertEqual(_engine.main(["scan-symbols", "--config-json", str(cfg_p)]), 0)
                with contextlib.redirect_stdout(buf2):
                    self.assertEqual(_engine.main(["scan-symbols", "--config-json", str(cfg_p)]), 0)
                ev1 = [_json.loads(line) for line in buf1.getvalue().splitlines() if line.strip()][-1]
                ev2 = [_json.loads(line) for line in buf2.getvalue().splitlines() if line.strip()][-1]
                self.assertEqual(ev1["cached"], False)
                self.assertEqual(ev2["cached"], True)
                self.assertEqual(ev2["data"]["highlight_count"], 1)
            finally:
                if DEFAULT_CACHE_DIR.exists():
                    for cf in DEFAULT_CACHE_DIR.glob("scan-symbols_symbatch_*.json"):
                        if cf not in before_cache:
                            cf.unlink(missing_ok=True)


class TestPrfpsetParser(unittest.TestCase):
    def test_scan_jayz_studio_prfpset_catalog_and_detail(self) -> None:
        presets_dir = ROOT / "presets"
        jayz_file = presets_dir / "JayZ_Studio_2.0.prfpset"
        self.assertTrue(jayz_file.exists(), "JayZ_Studio_2.0.prfpset must exist in presets/")

        cat = scan_prfpset_directory(presets_dir)
        self.assertGreaterEqual(cat["pack_count"], 1)
        self.assertEqual(cat["total_presets"], 520)

        # Pick an IMPACTS preset and verify full component/keyframe detail extraction
        sample = next(p for p in cat["presets"] if p["category"] == "IMPACTS AND BUILDUPS")
        detail = get_prfpset_detail(sample["file"], sample["id"])
        self.assertGreaterEqual(len(detail["components"]), 1)
        self.assertIn("params", detail["components"][0])


class TestMusicFetcher(unittest.TestCase):
    def test_classify_music_query_and_sanitize(self) -> None:
        self.assertEqual(classify_music_query("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "youtube")
        self.assertEqual(classify_music_query("https://youtu.be/abc123"), "youtube")
        self.assertEqual(classify_music_query("https://www.tiktok.com/@user/video/123456"), "tiktok")
        self.assertEqual(classify_music_query("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"), "spotify")
        self.assertEqual(classify_music_query("spotify:track:4uLU6hMCjMI75M1A2tKUQC"), "spotify")
        self.assertEqual(classify_music_query("Phonk Drift FiveM Montage"), "search")
        self.assertEqual(sanitize_filename('A/B:C*?"<Test>'), "A B C Test")

    def test_spotify_metadata_resolution_single_and_playlist(self) -> None:
        from unittest.mock import MagicMock, patch

        def _fake_get(url, **kwargs):
            resp = MagicMock()
            resp.status_code = 200
            resp.ok = True
            resp.url = kwargs.get("params", {}).get("url") or url
            if "oembed" in url:
                target = kwargs.get("params", {}).get("url", "")
                if "/playlist/" in target:
                    resp.json.return_value = {"title": "FiveM Phonk Playlist", "thumbnail_url": "https://img/p.jpg"}
                else:
                    resp.json.return_value = {"title": "Murder In My Mind", "thumbnail_url": "https://img/t.jpg"}
            elif "/playlist/" in url:
                resp.text = (
                    '<a href="/track/111AAA">Track &amp; One</a>'
                    '<a href="/track/222BBB">Track Two</a>'
                )
            else:
                resp.text = '<meta name="music:musician_description" content="Kordhell">'
            return resp

        with patch("music_fetcher.requests.get", side_effect=_fake_get):
            single = resolve_spotify_metadata("https://open.spotify.com/track/xyz")
            self.assertFalse(single["is_playlist"])
            self.assertEqual(single["entries"][0]["artist"], "Kordhell")
            self.assertIn("Kordhell - Murder In My Mind", single["entries"][0]["download_target"])

            pl = resolve_spotify_metadata("https://open.spotify.com/playlist/pl1")
            self.assertTrue(pl["is_playlist"])
            self.assertEqual(len(pl["entries"]), 2)
            self.assertEqual(pl["entries"][0]["title"], "Track & One")

    def test_ffmpeg_trim_and_music_library_lifecycle(self) -> None:
        from audio_utils import probe_media

        with tempfile.TemporaryDirectory() as tmp:
            lib_dir = Path(tmp) / "music"
            raw_wav = Path(tmp) / "raw.wav"
            t = np.linspace(0, 3.0, int(44100 * 3.0), endpoint=False)
            sig = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
            stereo = np.stack([sig, sig], axis=1)
            with wave.open(str(raw_wav), "wb") as wf:
                wf.setnchannels(2)
                wf.setsampwidth(2)
                wf.setframerate(44100)
                wf.writeframes(stereo.tobytes())

            trimmed_wav = lib_dir / "Trimmed Hook.wav"
            lib_dir.mkdir(parents=True, exist_ok=True)
            _transcode_audio_with_ffmpeg(raw_wav, trimmed_wav, fmt="wav", start_sec=0.5, end_sec=2.0)
            info = probe_media(trimmed_wav)
            self.assertAlmostEqual(info["duration"], 1.5, delta=0.15)
            self.assertEqual(info["audio_streams"][0]["sample_rate"], 48000)

            lib = scan_music_library(lib_dir)
            self.assertEqual(lib["count"], 1)
            item_id = lib["items"][0]["id"]

            lib2 = update_music_library_item(lib_dir, item_id, toggle_favorite=True, vibe_tag="Phonk / Hype")
            self.assertTrue(lib2["items"][0]["favorite"])
            self.assertEqual(lib2["items"][0]["vibe_tag"], "Phonk / Hype")

            lib3 = update_music_library_item(lib_dir, item_id, delete_item=True)
            self.assertEqual(lib3["count"], 0)
            self.assertFalse(trimmed_wav.exists())


class TestMontagePlannerAndCreatorTools(unittest.TestCase):
    def test_beat_synced_montage_alignment(self) -> None:
        highlights = [
            {"media_path": "vod.mp4", "media_in": 10.0, "media_out": 15.0, "trigger_media_times": [13.5], "kill_count": 1},
            {"media_path": "vod.mp4", "media_in": 30.0, "media_out": 35.0, "trigger_media_times": [33.0], "kill_count": 2},
            {"media_path": "vod.mp4", "media_in": 50.0, "media_out": 55.0, "trigger_media_times": [53.2], "kill_count": 1},
        ]
        beats_data = {
            "bpm": 120.0,
            "drops": [12.0, 16.5, 21.0],
            "beats": [{"time": float(t)} for t in np.arange(0.5, 25.0, 0.5)],
        }
        plan = plan_beat_synced_montage(
            highlights,
            beats_data=beats_data,
            music_path="montage.wav",
            mode="drops_and_kicks",
            intro_buildup_sec=2.5,
            fps=60.0,
        )
        self.assertEqual(plan["clip_count"], 3)
        self.assertAlmostEqual(plan["music_in_sec"], 9.5, delta=0.05)
        self.assertEqual(len(plan["fx_trigger_times"]), 3)
        # Clip #1 impact should hit Drop #1 after ~2.5s buildup (12.0 - 9.5 = 2.5s)
        self.assertAlmostEqual(plan["fx_trigger_times"][0], 2.5, delta=0.05)
        # Sequential non-overlapping clips synced right to drop intervals
        self.assertLessEqual(plan["clips"][0]["seq_end"], plan["clips"][1]["seq_start"] + 0.02)
        self.assertAlmostEqual(plan["fx_trigger_times"][1], 7.0, delta=0.1)

    def test_creator_memes_chapters_and_titles(self) -> None:
        cues = [
            {"start": 2.0, "end": 3.5, "text": "เปิดก่อนเพื่อน"},
            {"start": 18.0, "end": 20.5, "text": "ไม้พูลสับหัวแตก ร่วงหมด!"},
            {"start": 42.0, "end": 44.0, "text": "555 ชุบหน่อยหมอมา"},
        ]
        hls = [
            {"peak_time": 18.5, "score": 92.0, "label": "ตีกัน / ไม้พูล"},
            {"peak_time": 42.2, "score": 85.0, "label": "เปิดฉาก / Callout"},
        ]
        memes = detect_meme_callout_hits(cues, highlights=hls, cooldown_sec=3.0)
        self.assertGreaterEqual(len(memes), 2)
        pkg = generate_creator_package(cues=cues, highlights=hls, combat_mode="melee", video_title_hint="GangWar EP1")
        self.assertTrue(pkg["chapters_text"].startswith("00:00"))
        self.assertGreaterEqual(len(pkg["chapters"]), 2)
        self.assertTrue(any("ไม้พูล" in t for t in pkg["titles"]))
        self.assertIn("#FiveM", pkg["tiktok_caption"])
        self.assertIn("YouTube Chapters", pkg["bundle_text"])


class TestPersistentWorkerAndModelCache(unittest.TestCase):
    def test_model_cache_unload_and_status(self) -> None:
        import model_cache

        model_cache.unload_vram_models(include_cpu=True)
        st0 = model_cache.get_cache_status()
        self.assertFalse(st0["has_vram_models"])
        self.assertFalse(st0["has_silero_vad"])

        # Simulate cached Whisper model & Silero VAD
        model_cache._WHISPER_CACHE["Systran/faster-whisper-large-v3-turbo"] = (object(), "cpu", "int8")
        model_cache._SILERO_VAD_MODEL = object()
        st1 = model_cache.get_cache_status()
        self.assertTrue(st1["has_vram_models"])
        self.assertTrue(st1["has_silero_vad"])
        self.assertEqual(len(st1["loaded_models"]), 2)

        # Unload VRAM only -> keeps Silero VAD in RAM
        un = model_cache.unload_vram_models(include_cpu=False)
        self.assertFalse(un["has_vram_models"])
        self.assertTrue(un["has_silero_vad"])
        self.assertTrue(any("whisper:" in x for x in un["unloaded"]))

        # Unload all -> clears Silero VAD too
        un2 = model_cache.unload_vram_models(include_cpu=True)
        self.assertFalse(un2["has_silero_vad"])
        self.assertIn("silero_vad", un2["unloaded"])

    def test_persistent_worker_stdio_roundtrip(self) -> None:
        import subprocess

        engine_py = AI_DIR / "engine.py"
        proc = subprocess.Popen(
            [sys.executable, "-u", str(engine_py), "serve", "--idle-unload-sec", "60"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        try:
            assert proc.stdin is not None and proc.stdout is not None
            ready_line = proc.stdout.readline().strip()
            ready_msg = json.loads(ready_line)
            self.assertEqual(ready_msg["type"], "worker_ready")
            self.assertIn("pid", ready_msg["status"])

            # 1. worker-status
            proc.stdin.write(json.dumps({"id": "r1", "command": "worker-status", "args": []}) + "\n")
            proc.stdin.flush()
            r1 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(r1["id"], "r1")
            self.assertEqual(r1["type"], "result")
            self.assertIn("loaded_models", r1["data"])

            # 2. invalid command must return error without killing daemon
            proc.stdin.write(json.dumps({"id": "r2", "command": "nonexistent-cmd", "args": []}) + "\n")
            proc.stdin.flush()
            r2 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(r2["id"], "r2")
            self.assertEqual(r2["type"], "error")
            # Consume status_update event emitted after request
            ev2 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(ev2["type"], "worker_event")

            # 3. unload-vram
            proc.stdin.write(json.dumps({"id": "r3", "command": "unload-vram", "args": []}) + "\n")
            proc.stdin.flush()
            r3 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(r3["id"], "r3")
            self.assertEqual(r3["type"], "result")
            ev3 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(ev3["type"], "worker_event")

            # 4. clean shutdown
            proc.stdin.write(json.dumps({"id": "r4", "command": "shutdown", "args": []}) + "\n")
            proc.stdin.flush()
            r4 = json.loads(proc.stdout.readline().strip())
            self.assertEqual(r4["id"], "r4")
            self.assertEqual(r4["type"], "result")
            self.assertTrue(r4["data"]["shutdown"])

            ret = proc.wait(timeout=10)
            self.assertEqual(ret, 0)
        finally:
            if proc.poll() is None:
                proc.kill()


class TestPerfOptimizer(unittest.TestCase):
    def test_recommendations_and_safe_cache_clean(self) -> None:
        from perf_optimizer import (
            backup_and_tune_premiere_prefs,
            clean_premiere_caches,
            compute_premiere_recommendations,
            scan_cache_summary,
        )

        rec = compute_premiere_recommendations(
            total_ram_gb=32.0,
            vram_total_mb=12288,
            cuda_capable=True,
            disk_free_gb=120.0,
            cache_total_gb=7.5,
        )
        self.assertEqual(rec["ram_reserved_gb"], 6)
        self.assertEqual(rec["premiere_ram_gb"], 26)
        self.assertIn("CUDA", rec["renderer"])
        self.assertTrue(any("Media Cache" in t for t in rec["tips"]))

        with tempfile.TemporaryDirectory() as tmp:
            fake_appdata = Path(tmp)
            mcf = fake_appdata / "Adobe" / "Common" / "Media Cache Files"
            pk = fake_appdata / "Adobe" / "Common" / "Peak Files"
            mcf.mkdir(parents=True)
            pk.mkdir(parents=True)
            (mcf / "sample1.cfa").write_bytes(b"0" * 10240)
            (pk / "sample1.pek").write_bytes(b"1" * 4096)

            s0 = scan_cache_summary(fake_appdata)
            self.assertEqual(s0["media_cache"]["file_count"], 1)
            self.assertEqual(s0["peak_files"]["file_count"], 1)

            res = clean_premiere_caches(
                clean_media_cache=True,
                clean_peak_files=True,
                clean_qorex_cache=False,
                appdata_dir=fake_appdata,
            )
            self.assertEqual(res["deleted_files"], 2)
            self.assertEqual(res["caches_after"]["media_cache"]["file_count"], 0)

            # Test Prefs backup & patch
            fake_prefs = Path(tmp) / "Adobe Premiere Pro Prefs"
            fake_prefs.write_text(
                "<Prefs><MZ.Memory.ReservedForOtherApplicationsMB>3072</MZ.Memory.ReservedForOtherApplicationsMB>"
                "<BE.Prefs.EnableHardwareAcceleratedDecoding>false</BE.Prefs.EnableHardwareAcceleratedDecoding></Prefs>",
                encoding="utf-8",
            )
            tuned = backup_and_tune_premiere_prefs(fake_prefs, ram_reserved_gb=6, hw_decoding=True)
            self.assertTrue(Path(tuned["backup_path"]).exists())
            self.assertEqual(len(tuned["updated_keys"]), 2)
            patched_text = fake_prefs.read_text(encoding="utf-8")
            self.assertIn(">6144<", patched_text)
            self.assertIn(">true<", patched_text)


if __name__ == "__main__":
    unittest.main()
