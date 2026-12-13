"""Auto-Censor Beep Scanner & Built-in 1kHz Broadcast Beep WAV Generator."""

from __future__ import annotations

import json
import re
import wave
from pathlib import Path
from typing import Any

import numpy as np


DEFAULT_CENSOR_PATH = Path(__file__).resolve().parent.parent / "presets" / "censor_words.json"


def load_censor_config(custom_words: list[str] | None = None) -> dict[str, Any]:
    cfg: dict[str, Any] = {"beep_freq_hz": 1000, "beep_padding_sec": 0.05, "words": []}
    if DEFAULT_CENSOR_PATH.exists():
        cfg.update(json.loads(DEFAULT_CENSOR_PATH.read_text(encoding="utf-8-sig")))
    if custom_words:
        merged = list(dict.fromkeys([w.strip() for w in (cfg.get("words", []) + custom_words) if w and w.strip()]))
        cfg["words"] = merged
    return cfg


def generate_censor_beep_wav(
    out_path: str | Path,
    *,
    freq_hz: float = 1000.0,
    duration_sec: float = 1.0,
    sample_rate: int = 48000,
    amplitude: float = 0.35,
) -> Path:
    """Synthesize a clean 1kHz censor beep WAV with smooth fade edges."""
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    n_samples = max(1, int(round(duration_sec * sample_rate)))
    t = np.linspace(0.0, duration_sec, n_samples, endpoint=False)
    tone = amplitude * np.sin(2.0 * np.pi * freq_hz * t)

    fade_len = min(n_samples // 4, int(0.012 * sample_rate))
    if fade_len > 1:
        tone[:fade_len] *= np.linspace(0.0, 1.0, fade_len)
        tone[-fade_len:] *= np.linspace(1.0, 0.0, fade_len)

    pcm16 = (np.clip(tone, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(str(out), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return out


def detect_censor_hits(
    cues: list[dict[str, Any]],
    *,
    custom_words: list[str] | None = None,
    padding_sec: float | None = None,
) -> dict[str, Any]:
    """Locate profanity/demonetization words inside Thai subtitle cues with sub-cue timing."""
    cfg = load_censor_config(custom_words)
    words = [w for w in cfg.get("words", []) if w]
    pad = float(cfg.get("beep_padding_sec", 0.05) if padding_sec is None else padding_sec)

    # Sort longest first so multi-word phrases match before short fragments
    words_sorted = sorted(words, key=len, reverse=True)
    hits: list[dict[str, Any]] = []

    for cue in cues:
        text = str(cue.get("text", ""))
        if not text:
            continue
        c_start = float(cue.get("start", 0.0))
        c_end = float(cue.get("end", c_start + 0.5))
        c_dur = max(0.15, c_end - c_start)
        total_chars = max(1, len(text))

        raw_matches: list[dict[str, Any]] = []
        for bad_word in words_sorted:
            pattern = re.compile(re.escape(bad_word), re.IGNORECASE)
            for match in pattern.finditer(text):
                frac0 = match.start() / total_chars
                frac1 = match.end() / total_chars
                w_start = max(0.0, c_start + c_dur * frac0 - pad)
                w_end = max(w_start + 0.22, c_start + c_dur * frac1 + pad)
                raw_matches.append(
                    {
                        "cue_id": cue.get("id"),
                        "start": round(w_start, 3),
                        "end": round(w_end, 3),
                        "word": bad_word,
                        "context_text": text,
                    }
                )

        # Sort chronologically before merging overlapping hits in the same cue
        raw_matches.sort(key=lambda m: m["start"])
        cue_merged: list[dict[str, Any]] = []
        for rm in raw_matches:
            if cue_merged and rm["start"] <= cue_merged[-1]["end"]:
                cue_merged[-1]["end"] = round(max(cue_merged[-1]["end"], rm["end"]), 3)
                cue_merged[-1]["duration"] = round(cue_merged[-1]["end"] - cue_merged[-1]["start"], 3)
                if rm["word"] not in cue_merged[-1]["matched_words"]:
                    cue_merged[-1]["matched_words"].append(rm["word"])
            else:
                cue_merged.append(
                    {
                        "id": len(hits) + len(cue_merged) + 1,
                        "cue_id": rm["cue_id"],
                        "start": rm["start"],
                        "end": rm["end"],
                        "duration": round(rm["end"] - rm["start"], 3),
                        "matched_words": [rm["word"]],
                        "context_text": rm["context_text"],
                    }
                )
        hits.extend(cue_merged)

    return {
        "censor_count": len(hits),
        "hits": hits,
    }
