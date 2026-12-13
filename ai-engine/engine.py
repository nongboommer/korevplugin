"""Unified CLI entrypoint for FiveM Edit Assistant GPU AI Engine (NDJSON streaming + cache)."""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

# Ensure local modules inside ai-engine/ resolve regardless of caller working directory
ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from audio_utils import compute_waveform_peaks, extract_audio_wav, probe_media, separate_stems_demucs
from beat_tracker import analyze_beats
from cache_utils import (
    DEFAULT_CACHE_DIR,
    compute_fast_media_fingerprint,
    load_cached_result,
    make_cache_key,
    save_cached_result,
)
from censor_detector import detect_censor_hits, generate_censor_beep_wav
from content_generator import generate_creator_package
from highlight_detector import detect_highlights_fusion
from model_cache import get_cache_status, has_vram_models_loaded, unload_vram_models
from montage_planner import plan_beat_synced_montage
from perf_optimizer import (
    analyze_media_health,
    backup_and_tune_premiere_prefs,
    clean_premiere_caches,
    generate_fast_proxy,
    inspect_system_and_premiere,
)
from music_fetcher import (
    create_instrumental_for_track,
    download_music_track,
    resolve_music_query,
    scan_music_library,
    update_music_library_item,
)
from prfpset_parser import get_prfpset_detail, scan_prfpset_directory
from reframe_tracker import detect_impact_focus_point, track_subject_for_reframe
from symbol_scanner import (
    grab_frame_ffmpeg,
    load_symbol_template,
    scan_clips_for_symbols,
    score_frame_against_templates,
)
from transcriber import export_cues_to_srt, transcribe_audio_thai, transcribe_timeline_clips
from vad_cutter import analyze_vad_cuts
from video_fast_reader import configure_low_impact_runtime


_EMIT_LOCK = threading.Lock()
_ACTIVE_REQ_ID: str | None = None
_WORKER_START_TS = time.monotonic()
_WORKER_IDLE_UNLOAD_SEC: float = 480.0


def _emit_raw(obj: dict[str, Any]) -> None:
    """Thread-safe NDJSON write + flush to stdout."""
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    with _EMIT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def emit(event_type: str, payload: dict[str, Any]) -> None:
    """Emit one NDJSON line and flush immediately for real-time CEP UI progress."""
    obj: dict[str, Any] = {"type": event_type, **payload}
    if _ACTIVE_REQ_ID is not None:
        obj["id"] = _ACTIVE_REQ_ID
    _emit_raw(obj)


def progress_cb(pct: int, stage: str, msg: str) -> None:
    emit("progress", {"pct": pct, "stage": stage, "msg": msg})


def _prepare_audio_wav(
    media_path: str,
    track_index: int,
    work_dir: Path,
    *,
    sample_rate: int = 16000,
    isolate_vocals: bool = False,
    speech_bandpass: bool = False,
    speech_denoise: bool = False,
    start_sec: float | None = None,
    duration_sec: float | None = None,
) -> tuple[Path, Path | None]:
    """Extract speech track (+ optional Demucs vocal isolation) and raw mix track."""
    progress_cb(8, "extract", f"Extracting audio stream A{track_index + 1} via FFmpeg...")
    raw_wav = work_dir / f"track_{track_index}_{sample_rate}.wav"
    extract_audio_wav(
        media_path,
        raw_wav,
        audio_stream_index=track_index,
        sample_rate=sample_rate,
        mono=True,
        start_sec=start_sec,
        duration_sec=duration_sec,
        speech_bandpass=speech_bandpass,
        speech_denoise=speech_denoise,
    )

    if isolate_vocals:
        stereo_wav = work_dir / "demucs_input.wav"
        extract_audio_wav(
            media_path,
            stereo_wav,
            audio_stream_index=track_index,
            sample_rate=44100,
            mono=False,
            start_sec=start_sec,
            duration_sec=duration_sec,
        )
        vocals = separate_stems_demucs(stereo_wav, work_dir / "stems", target_stem="vocals", progress_cb=progress_cb)
        return vocals, raw_wav
    return raw_wav, raw_wav


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="FiveM Edit Assistant AI Engine")
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve")
    p_serve.add_argument("--idle-unload-sec", type=float, default=480.0)

    sub.add_parser("worker-status")

    p_unload = sub.add_parser("unload-vram")
    p_unload.add_argument("--all", action="store_true")

    p_probe = sub.add_parser("probe")
    p_probe.add_argument("--input", required=True)

    p_vad = sub.add_parser("vad-cut")
    p_vad.add_argument("--input", required=True)
    p_vad.add_argument("--track", type=int, default=0)
    p_vad.add_argument("--action-track", type=int, default=-1)
    p_vad.add_argument("--threshold", type=float, default=0.45)
    p_vad.add_argument("--pre-pad", type=int, default=150)
    p_vad.add_argument("--post-pad", type=int, default=300)
    p_vad.add_argument("--min-silence", type=int, default=450)
    p_vad.add_argument("--action-guard", action="store_true")
    p_vad.add_argument("--isolate-vocals", action="store_true")
    p_vad.add_argument("--no-cache", action="store_true")

    p_sub = sub.add_parser("transcribe")
    p_sub.add_argument("--input", required=True)
    p_sub.add_argument("--track", type=int, default=0)
    p_sub.add_argument("--model", default="Systran/faster-whisper-large-v3-turbo")
    p_sub.add_argument("--language", default="th")
    p_sub.add_argument("--max-words", type=int, default=4)
    p_sub.add_argument("--max-chars", type=int, default=24)
    p_sub.add_argument("--speakers", type=int, default=2)
    p_sub.add_argument("--glossary", default=None)
    p_sub.add_argument("--glossary-profile", default="fivem", choices=["general", "fivem", "freefire"])
    p_sub.add_argument("--out-srt", default=None)
    p_sub.add_argument("--isolate-vocals", action="store_true")
    p_sub.add_argument("--start-sec", type=float, default=None)
    p_sub.add_argument("--duration-sec", type=float, default=None)
    p_sub.add_argument("--no-vad-gate", action="store_true")
    p_sub.add_argument("--no-cache", action="store_true")

    p_tsub = sub.add_parser("transcribe-timeline")
    p_tsub.add_argument("--config-json", required=True)
    p_tsub.add_argument("--no-cache", action="store_true")

    p_hl = sub.add_parser("highlight")
    p_hl.add_argument("--input", required=True)
    p_hl.add_argument("--track", type=int, default=0)
    p_hl.add_argument("--combat-mode", default="all", choices=["melee", "gunfight", "all"])
    p_hl.add_argument("--verify-whisper", action="store_true")
    p_hl.add_argument("--whisper-model", default="Systran/faster-whisper-large-v3-turbo")
    p_hl.add_argument("--min-score", type=float, default=52.0)
    p_hl.add_argument("--cooldown", type=float, default=8.0)
    p_hl.add_argument("--roi", default=None, help="x,y,w,h normalized kill-feed ROI")
    p_hl.add_argument("--step-sec", type=float, default=0.5, help="Visual sampling interval seconds")
    p_hl.add_argument("--cues-json", default=None)
    p_hl.add_argument("--glossary", default=None)
    p_hl.add_argument("--no-video", action="store_true")
    p_hl.add_argument("--no-cache", action="store_true")

    p_cen = sub.add_parser("censor-scan")
    p_cen.add_argument("--cues-json", required=True)
    p_cen.add_argument("--custom-words-json", default=None)
    p_cen.add_argument("--beep-out", required=True)

    p_imp = sub.add_parser("impact-point")
    p_imp.add_argument("--input", required=True)
    p_imp.add_argument("--time", type=float, default=0.0)

    p_beat = sub.add_parser("beat")
    p_beat.add_argument("--input", required=True)
    p_beat.add_argument("--track", type=int, default=0)
    p_beat.add_argument("--fps", type=float, default=60.0)
    p_beat.add_argument("--subdivision", default="1/1")
    p_beat.add_argument("--offset-ms", type=float, default=0.0)
    p_beat.add_argument("--mode", default="all", choices=["all", "kick", "snare"])
    p_beat.add_argument("--no-cache", action="store_true")

    p_ref = sub.add_parser("reframe-track")
    p_ref.add_argument("--input", required=True)
    p_ref.add_argument("--smoothing", type=float, default=0.14)
    p_ref.add_argument("--no-cache", action="store_true")

    p_grab = sub.add_parser("grab-frame")
    p_grab.add_argument("--input", required=True)
    p_grab.add_argument("--time", type=float, default=0.0)
    p_grab.add_argument("--out", required=True)

    p_tsym = sub.add_parser("test-symbol")
    p_tsym.add_argument("--frame", required=True)
    p_tsym.add_argument("--config-json", required=True)

    p_scan = sub.add_parser("scan-symbols")
    p_scan.add_argument("--config-json", required=True)
    p_scan.add_argument("--no-cache", action="store_true")

    p_pset_cat = sub.add_parser("prfpset-catalog")
    p_pset_cat.add_argument("--presets-dir", required=True)

    p_pset_det = sub.add_parser("prfpset-detail")
    p_pset_det.add_argument("--file", required=True)
    p_pset_det.add_argument("--id", required=True)

    p_mres = sub.add_parser("music-resolve")
    p_mres.add_argument("--query", required=True)
    p_mres.add_argument("--max-results", type=int, default=8)

    p_mdl = sub.add_parser("music-download")
    p_mdl.add_argument("--target", required=True)
    p_mdl.add_argument("--out-dir", default="")
    p_mdl.add_argument("--format", default="wav", choices=["wav", "mp3"])
    p_mdl.add_argument("--start-sec", type=float, default=None)
    p_mdl.add_argument("--end-sec", type=float, default=None)
    p_mdl.add_argument("--title", default=None)
    p_mdl.add_argument("--artist", default=None)
    p_mdl.add_argument("--vibe", default="")
    p_mdl.add_argument("--platform", default="youtube")
    p_mdl.add_argument("--instrumental", action="store_true")

    p_minst = sub.add_parser("music-instrumental")
    p_minst.add_argument("--input", required=True)
    p_minst.add_argument("--out-dir", default="")
    p_minst.add_argument("--item-id", default=None)

    p_mlib = sub.add_parser("music-library")
    p_mlib.add_argument("--dir", default="")
    p_mlib.add_argument("--toggle-fav", default=None)
    p_mlib.add_argument("--vibe-id", default=None)
    p_mlib.add_argument("--vibe-tag", default=None)
    p_mlib.add_argument("--delete-id", default=None)

    p_mplan = sub.add_parser("montage-plan")
    p_mplan.add_argument("--config-json", required=True)

    p_cmeta = sub.add_parser("creator-meta")
    p_cmeta.add_argument("--cues-json", default=None)
    p_cmeta.add_argument("--highlights-json", default=None)
    p_cmeta.add_argument("--combat-mode", default="all")
    p_cmeta.add_argument("--title-hint", default="")
    p_cmeta.add_argument("--glossary", default=None)

    sub.add_parser("clear-cache")

    sub.add_parser("perf-inspect")

    p_pclean = sub.add_parser("perf-clean-cache")
    p_pclean.add_argument("--media-cache", action="store_true")
    p_pclean.add_argument("--peak-files", action="store_true")
    p_pclean.add_argument("--qorex-cache", action="store_true")

    p_pprefs = sub.add_parser("perf-tune-prefs")
    p_pprefs.add_argument("--prefs-path", default=None)
    p_pprefs.add_argument("--ram-reserved", type=int, default=6)
    p_pprefs.add_argument("--no-hw-decode", action="store_true")

    p_phealth = sub.add_parser("perf-media-health")
    p_phealth.add_argument("--input", required=True)

    p_pproxy = sub.add_parser("perf-make-proxy")
    p_pproxy.add_argument("--input", required=True)
    p_pproxy.add_argument("--out-dir", default="")
    p_pproxy.add_argument("--height", type=int, default=720)

    return parser


def _worker_status_payload() -> dict[str, Any]:
    st = get_cache_status()
    st["pid"] = os.getpid()
    st["uptime_sec"] = round(max(0.0, time.monotonic() - _WORKER_START_TS), 1)
    st["idle_unload_sec"] = _WORKER_IDLE_UNLOAD_SEC
    return st


def dispatch_args(args: argparse.Namespace) -> int:
    try:
        if args.command == "worker-status":
            emit("result", {"data": _worker_status_payload()})
            return 0

        if args.command == "unload-vram":
            res = unload_vram_models(include_cpu=bool(getattr(args, "all", False)))
            res["pid"] = os.getpid()
            res["idle_unload_sec"] = _WORKER_IDLE_UNLOAD_SEC
            emit("result", {"data": res})
            return 0

        if args.command == "clear-cache":
            removed = 0
            if DEFAULT_CACHE_DIR.exists():
                for f in DEFAULT_CACHE_DIR.glob("*.json"):
                    f.unlink(missing_ok=True)
                    removed += 1
            emit("result", {"data": {"cleared_files": removed}})
            return 0

        if args.command == "perf-inspect":
            emit("result", {"data": inspect_system_and_premiere()})
            return 0

        if args.command == "perf-clean-cache":
            res = clean_premiere_caches(
                clean_media_cache=bool(args.media_cache),
                clean_peak_files=bool(args.peak_files),
                clean_qorex_cache=bool(args.qorex_cache),
            )
            emit("result", {"data": res})
            return 0

        if args.command == "perf-tune-prefs":
            res = backup_and_tune_premiere_prefs(
                args.prefs_path or None,
                ram_reserved_gb=args.ram_reserved,
                hw_decoding=not bool(args.no_hw_decode),
            )
            emit("result", {"data": res})
            return 0

        if args.command == "perf-media-health":
            emit("result", {"data": analyze_media_health(args.input)})
            return 0

        if args.command == "perf-make-proxy":
            res = generate_fast_proxy(
                args.input,
                out_dir=args.out_dir or None,
                height=args.height,
                progress_cb=progress_cb,
            )
            emit("result", {"data": res})
            return 0

        if args.command == "probe":
            info = probe_media(args.input)
            emit("result", {"data": info})
            return 0

        if args.command == "grab-frame":
            out_png = grab_frame_ffmpeg(args.input, args.time, args.out)
            emit("result", {"data": {"png_path": str(out_png)}})
            return 0

        if args.command == "impact-point":
            pt = detect_impact_focus_point(args.input, time_sec=args.time)
            emit("result", {"data": pt})
            return 0

        if args.command == "prfpset-catalog":
            cat = scan_prfpset_directory(args.presets_dir)
            emit("result", {"data": cat})
            return 0

        if args.command == "prfpset-detail":
            detail = get_prfpset_detail(args.file, args.id)
            emit("result", {"data": detail})
            return 0

        if args.command == "music-resolve":
            mres = resolve_music_query(args.query, max_results=args.max_results, progress_cb=progress_cb)
            emit("result", {"data": mres})
            return 0

        if args.command == "music-download":
            dl_res = download_music_track(
                args.target,
                music_dir=args.out_dir or None,
                fmt=args.format,
                start_sec=args.start_sec,
                end_sec=args.end_sec,
                title=args.title,
                artist=args.artist,
                vibe_tag=args.vibe,
                source_platform=args.platform,
                instrumental=bool(args.instrumental),
                progress_cb=progress_cb,
            )
            emit("result", {"data": dl_res})
            return 0

        if args.command == "music-instrumental":
            inst_res = create_instrumental_for_track(
                args.input,
                music_dir=args.out_dir or None,
                item_id=args.item_id,
                progress_cb=progress_cb,
            )
            emit("result", {"data": inst_res})
            return 0

        if args.command == "music-library":
            m_dir = args.dir or None
            if args.delete_id:
                lib_res = update_music_library_item(m_dir, args.delete_id, delete_item=True)
            elif args.toggle_fav:
                lib_res = update_music_library_item(m_dir, args.toggle_fav, toggle_favorite=True)
            elif args.vibe_id and args.vibe_tag is not None:
                lib_res = update_music_library_item(m_dir, args.vibe_id, vibe_tag=args.vibe_tag)
            else:
                lib_res = scan_music_library(m_dir)
            emit("result", {"data": lib_res})
            return 0

        if args.command == "montage-plan":
            cfg = json.loads(Path(args.config_json).read_text(encoding="utf-8-sig"))
            plan = plan_beat_synced_montage(
                cfg.get("highlights", []),
                beats_data=cfg.get("beats_data"),
                music_path=cfg.get("music_path", ""),
                mode=cfg.get("mode", "drops_and_kicks"),
                beats_per_clip=int(cfg.get("beats_per_clip", 4)),
                intro_buildup_sec=float(cfg.get("intro_buildup_sec", 2.8)),
                fps=float(cfg.get("fps", 60.0)),
            )
            emit("result", {"data": plan})
            return 0

        if args.command == "creator-meta":
            cues_data = json.loads(Path(args.cues_json).read_text(encoding="utf-8-sig")) if args.cues_json and Path(args.cues_json).exists() else None
            hl_data = json.loads(Path(args.highlights_json).read_text(encoding="utf-8-sig")) if args.highlights_json and Path(args.highlights_json).exists() else None
            pkg = generate_creator_package(
                cues=cues_data,
                highlights=hl_data,
                combat_mode=args.combat_mode,
                video_title_hint=args.title_hint,
                custom_glossary_path=args.glossary,
            )
            emit("result", {"data": pkg})
            return 0

        if args.command == "censor-scan":
            cues_data = json.loads(Path(args.cues_json).read_text(encoding="utf-8-sig"))
            extra_words = None
            if args.custom_words_json and Path(args.custom_words_json).exists():
                extra_words = json.loads(Path(args.custom_words_json).read_text(encoding="utf-8-sig"))
            cen_res = detect_censor_hits(cues_data, custom_words=extra_words)
            beep_path = generate_censor_beep_wav(args.beep_out, duration_sec=1.2)
            cen_res["beep_wav_path"] = str(beep_path)
            emit("result", {"data": cen_res})
            return 0

        if args.command == "test-symbol":
            import cv2

            cfg = json.loads(Path(args.config_json).read_text(encoding="utf-8-sig"))
            frame = cv2.imread(args.frame)
            if frame is None:
                raise FileNotFoundError(f"Cannot open frame image: {args.frame}")
            tpls = [load_symbol_template(t) for t in cfg.get("templates", []) if t.get("enabled", True)]
            negs = [load_symbol_template(n) for n in cfg.get("negatives", []) if Path(n["path"]).exists()]
            if not tpls:
                raise ValueError("No enabled symbol templates provided.")
            res = score_frame_against_templates(
                frame,
                tpls,
                negs,
                region_lock=bool(cfg.get("region_lock", True)),
            )
            emit("result", {"data": res})
            return 0

        if args.command == "transcribe-timeline":
            configure_low_impact_runtime(2, lower_priority=True)
            cfg = json.loads(Path(args.config_json).read_text(encoding="utf-8-sig"))
            tl_clips = []
            for cl in cfg.get("clips", []):
                mp = str(cl.get("mediaPath", ""))
                fp_cl = compute_fast_media_fingerprint(mp) if mp and Path(mp).exists() else mp
                tl_clips.append({
                    "fp": fp_cl,
                    "in": round(float(cl.get("inPoint", 0)), 3),
                    "out": round(float(cl.get("outPoint", 0)), 3),
                    "start": round(float(cl.get("start", 0)), 3),
                    "end": round(float(cl.get("end", 0)), 3),
                    "track": int(cl.get("trackIndex", 0)),
                })
            gloss_p = str(cfg.get("glossary") or "")
            gloss_mtime = Path(gloss_p).stat().st_mtime_ns if gloss_p and Path(gloss_p).exists() else 0
            tl_params = {
                "clips": tl_clips,
                "model": cfg.get("model", "Systran/faster-whisper-large-v3-turbo"),
                "language": cfg.get("language", "th"),
                "track": int(cfg.get("track", 0)),
                "max_words": int(cfg.get("max_words", 4)),
                "max_chars": int(cfg.get("max_chars", 24)),
                "speakers": int(cfg.get("speakers", 2)),
                "glossary_profile": cfg.get("glossary_profile", "general"),
                "gloss_mtime": gloss_mtime,
                "vad_pre_gate": bool(cfg.get("vad_pre_gate", True)),
                "isolate_vocals": bool(cfg.get("isolate_vocals", False)),
            }
            tl_cache_key = make_cache_key("tlsub", "transcribe-timeline", tl_params)
            if not getattr(args, "no_cache", False):
                cached_tl = load_cached_result(tl_cache_key)
                if cached_tl is not None:
                    if cfg.get("out_srt") and cached_tl.get("cues"):
                        cached_tl["srt_path"] = str(export_cues_to_srt(cached_tl["cues"], cfg["out_srt"]))
                    progress_cb(100, "cache", "Loaded verified timeline subtitles from cache")
                    emit("result", {"data": cached_tl, "cached": True})
                    return 0

            with tempfile.TemporaryDirectory(prefix="qx_tlsub_") as tl_tmp:
                result = transcribe_timeline_clips(
                    cfg.get("clips", []),
                    work_dir=Path(tl_tmp),
                    model_name=tl_params["model"],
                    language=tl_params["language"],
                    track_index=tl_params["track"],
                    max_words_per_cue=tl_params["max_words"],
                    max_chars_per_cue=tl_params["max_chars"],
                    num_speakers=tl_params["speakers"],
                    custom_glossary_path=gloss_p or None,
                    glossary_profile=tl_params["glossary_profile"],
                    out_srt_path=cfg.get("out_srt"),
                    vad_pre_gate=tl_params["vad_pre_gate"],
                    isolate_vocals=tl_params["isolate_vocals"],
                    progress_cb=progress_cb,
                )
            save_cached_result(tl_cache_key, result)
            emit("result", {"data": result, "cached": False})
            return 0

        if args.command == "scan-symbols":
            configure_low_impact_runtime(2, lower_priority=True)
            cfg = json.loads(Path(args.config_json).read_text(encoding="utf-8-sig"))
            clip_sigs = []
            for cl in cfg.get("clips", []):
                mp = str(cl.get("mediaPath", ""))
                fp_cl = compute_fast_media_fingerprint(mp) if mp and Path(mp).exists() else mp
                clip_sigs.append({
                    "fp": fp_cl,
                    "in": cl.get("inPoint", 0),
                    "out": cl.get("outPoint", 0),
                    "start": cl.get("start", 0),
                    "track": cl.get("trackIndex", 0),
                })
            tpl_sigs = []
            for kname in ("templates", "negatives"):
                for item in cfg.get(kname, []):
                    if not item.get("enabled", True):
                        continue
                    tp = Path(str(item.get("path", "")))
                    tpl_sigs.append({
                        "kind": kname,
                        "id": item.get("id"),
                        "mtime": tp.stat().st_mtime_ns if tp.exists() else 0,
                        "roi": item.get("roi_norm"),
                        "sw": item.get("source_width", 0),
                        "sh": item.get("source_height", 0),
                    })
            sym_params = {
                "clips": clip_sigs,
                "tpls": tpl_sigs,
                "strictness": float(cfg.get("strictness", 70.0)),
                "pre_sec": float(cfg.get("pre_sec", 3.0)),
                "post_sec": float(cfg.get("post_sec", 0.2)),
                "merge_gap_sec": float(cfg.get("merge_gap_sec", 3.0)),
                "region_lock": bool(cfg.get("region_lock", True)),
                "audio_boost": bool(cfg.get("audio_boost", True)),
                "coarse_fps": float(cfg.get("coarse_fps", 3.0)),
                "fine_fps": float(cfg.get("fine_fps", 10.0)),
            }
            sym_cache_key = make_cache_key("symbatch", "scan-symbols", sym_params)
            if not getattr(args, "no_cache", False):
                cached_sym = load_cached_result(sym_cache_key)
                if cached_sym is not None:
                    progress_cb(100, "cache", "Loaded verified kill scan result from cache")
                    emit("result", {"data": cached_sym, "cached": True})
                    return 0

            with tempfile.TemporaryDirectory(prefix="fivem_sym_") as sym_tmp:
                result = scan_clips_for_symbols(
                    cfg.get("clips", []),
                    cfg.get("templates", []),
                    negative_items=cfg.get("negatives", []),
                    strictness_pct=sym_params["strictness"],
                    pre_sec=sym_params["pre_sec"],
                    post_sec=sym_params["post_sec"],
                    merge_gap_sec=sym_params["merge_gap_sec"],
                    region_lock=sym_params["region_lock"],
                    audio_boost=sym_params["audio_boost"],
                    coarse_fps=sym_params["coarse_fps"],
                    fine_fps=sym_params["fine_fps"],
                    work_dir=Path(sym_tmp),
                    progress_cb=progress_cb,
                )
            save_cached_result(sym_cache_key, result)
            emit("result", {"data": result, "cached": False})
            return 0

        configure_low_impact_runtime(2, lower_priority=True)
        fp = compute_fast_media_fingerprint(args.input)
        params_dict = {k: v for k, v in vars(args).items() if k not in ("command", "no_cache", "out_srt")}
        cache_key = make_cache_key(fp, args.command, params_dict)

        if not getattr(args, "no_cache", False):
            cached = load_cached_result(cache_key)
            if cached is not None:
                progress_cb(100, "cache", "Loaded verified result from local media cache")
                if args.command == "transcribe" and args.out_srt and cached.get("cues"):
                    from transcriber import export_cues_to_srt

                    cached["srt_path"] = str(export_cues_to_srt(cached["cues"], args.out_srt))
                emit("result", {"data": cached, "cached": True})
                return 0

        with tempfile.TemporaryDirectory(prefix="fivem_ai_") as tmp:
            work_dir = Path(tmp)

            if args.command == "vad-cut":
                speech_wav, raw_wav = _prepare_audio_wav(
                    args.input,
                    args.track,
                    work_dir,
                    sample_rate=16000,
                    isolate_vocals=args.isolate_vocals,
                    speech_bandpass=True,
                )
                action_wav = raw_wav
                if args.action_track >= 0 and args.action_track != args.track:
                    action_wav = work_dir / f"action_{args.action_track}.wav"
                    extract_audio_wav(args.input, action_wav, audio_stream_index=args.action_track, sample_rate=16000)

                result = analyze_vad_cuts(
                    speech_wav,
                    action_wav=action_wav,
                    vad_threshold=args.threshold,
                    pre_pad_ms=args.pre_pad,
                    post_pad_ms=args.post_pad,
                    min_cut_silence_ms=args.min_silence,
                    enable_action_guard=args.action_guard,
                    progress_cb=progress_cb,
                )
                result["waveform_peaks"] = compute_waveform_peaks(raw_wav or speech_wav, num_bins=360)

            elif args.command == "transcribe":
                speech_wav, raw_wav = _prepare_audio_wav(
                    args.input,
                    args.track,
                    work_dir,
                    sample_rate=16000,
                    isolate_vocals=args.isolate_vocals,
                    speech_denoise=True,
                    start_sec=args.start_sec,
                    duration_sec=args.duration_sec,
                )
                result = transcribe_audio_thai(
                    speech_wav,
                    model_name=args.model,
                    language=args.language,
                    max_words_per_cue=args.max_words,
                    max_chars_per_cue=args.max_chars,
                    num_speakers=args.speakers,
                    custom_glossary_path=args.glossary,
                    glossary_profile=args.glossary_profile,
                    out_srt_path=args.out_srt,
                    vad_pre_gate=not args.no_vad_gate,
                    progress_cb=progress_cb,
                )
                result["waveform_peaks"] = compute_waveform_peaks(raw_wav or speech_wav, num_bins=360)

            elif args.command == "highlight":
                raw_wav = work_dir / "highlight.wav"
                extract_audio_wav(args.input, raw_wav, audio_stream_index=args.track, sample_rate=16000)
                roi = None
                if args.roi:
                    parts = [float(p.strip()) for p in args.roi.split(",")]
                    if len(parts) == 4:
                        roi = (parts[0], parts[1], parts[2], parts[3])
                cues = None
                if args.cues_json and Path(args.cues_json).exists():
                    cues = json.loads(Path(args.cues_json).read_text(encoding="utf-8-sig"))
                result = detect_highlights_fusion(
                    raw_wav,
                    video_path=None if args.no_video else args.input,
                    cues=cues,
                    killfeed_roi=roi,
                    custom_glossary_path=args.glossary,
                    combat_mode=args.combat_mode,
                    verify_with_whisper=args.verify_whisper,
                    whisper_model=args.whisper_model,
                    min_score=args.min_score,
                    cooldown_sec=args.cooldown,
                    step_sec=args.step_sec,
                    progress_cb=progress_cb,
                )
                result["waveform_peaks"] = compute_waveform_peaks(raw_wav, num_bins=360)

            elif args.command == "beat":
                raw_wav = work_dir / "beat.wav"
                extract_audio_wav(args.input, raw_wav, audio_stream_index=args.track, sample_rate=22050)
                result = analyze_beats(
                    raw_wav,
                    fps=args.fps,
                    subdivision=args.subdivision,
                    offset_ms=args.offset_ms,
                    mode=args.mode,
                    progress_cb=progress_cb,
                )
                result["waveform_peaks"] = compute_waveform_peaks(raw_wav, num_bins=400)

            elif args.command == "reframe-track":
                result = track_subject_for_reframe(
                    args.input,
                    smoothing=args.smoothing,
                    progress_cb=progress_cb,
                )
            else:
                raise ValueError(f"Unsupported command: {args.command}")

        save_cached_result(cache_key, result)
        emit("result", {"data": result, "cached": False})
        return 0
    except Exception as exc:
        emit("error", {"message": str(exc), "error_type": type(exc).__name__})
        return 1


def run_worker_loop(parser: argparse.ArgumentParser, idle_unload_sec: float = 480.0) -> int:
    """Persistent NDJSON STDIO worker loop with automatic idle VRAM unload."""
    global _ACTIVE_REQ_ID, _WORKER_IDLE_UNLOAD_SEC
    _WORKER_IDLE_UNLOAD_SEC = max(0.0, float(idle_unload_sec))
    state_lock = threading.Lock()
    state = {"busy": False, "last_done": time.monotonic()}
    stop_event = threading.Event()

    def _idle_watchdog() -> None:
        while not stop_event.wait(10.0):
            if _WORKER_IDLE_UNLOAD_SEC <= 0:
                continue
            with state_lock:
                if state["busy"]:
                    continue
                idle_for = time.monotonic() - state["last_done"]
            if idle_for >= _WORKER_IDLE_UNLOAD_SEC and has_vram_models_loaded():
                st = unload_vram_models(include_cpu=False)
                st["pid"] = os.getpid()
                st["idle_unload_sec"] = _WORKER_IDLE_UNLOAD_SEC
                _emit_raw({"type": "worker_event", "event": "auto_unloaded", "status": st})

    watchdog = threading.Thread(target=_idle_watchdog, daemon=True, name="qx_vram_watchdog")
    watchdog.start()

    _emit_raw({"type": "worker_ready", "status": _worker_status_payload()})

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id: str | None = None
            try:
                req = json.loads(line)
                req_id = str(req.get("id", "")) or None
                cmd = str(req.get("command", "")).strip()
                cmd_args = [str(a) for a in (req.get("args") or [])]

                if cmd == "shutdown":
                    _ACTIVE_REQ_ID = req_id
                    emit("result", {"data": {"shutdown": True}})
                    _ACTIVE_REQ_ID = None
                    break

                if not cmd or cmd == "serve":
                    _ACTIVE_REQ_ID = req_id
                    emit("error", {"message": f"Invalid worker command: {cmd!r}", "error_type": "ValueError"})
                    _ACTIVE_REQ_ID = None
                    continue

                with state_lock:
                    state["busy"] = True
                _ACTIVE_REQ_ID = req_id
                try:
                    parsed = parser.parse_args([cmd, *cmd_args])
                    dispatch_args(parsed)
                except SystemExit as sysex:
                    emit("error", {"message": f"Invalid arguments for '{cmd}' (code {sysex.code})", "error_type": "ArgumentError"})
                finally:
                    _ACTIVE_REQ_ID = None
                    with state_lock:
                        state["busy"] = False
                        state["last_done"] = time.monotonic()
                    if cmd not in ("worker-status",):
                        _emit_raw({"type": "worker_event", "event": "status_update", "status": _worker_status_payload()})
            except Exception as exc:
                _ACTIVE_REQ_ID = req_id
                emit("error", {"message": str(exc), "error_type": type(exc).__name__})
                _ACTIVE_REQ_ID = None
                with state_lock:
                    state["busy"] = False
                    state["last_done"] = time.monotonic()
    finally:
        stop_event.set()
        try:
            unload_vram_models(include_cpu=True)
        except Exception:
            pass
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "serve":
        return run_worker_loop(parser, idle_unload_sec=args.idle_unload_sec)
    return dispatch_args(args)


if __name__ == "__main__":
    raise SystemExit(main())
