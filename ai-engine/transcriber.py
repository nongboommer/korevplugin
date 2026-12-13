"""Thai Speech-to-Text with Whisper, PyThaiNLP word grouping, FiveM glossary & speaker colors."""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any, Callable

import numpy as np

from audio_utils import read_wav_mono


ProgressCallback = Callable[[int, str, str], None]

DEFAULT_GLOSSARY_PATH = Path(__file__).resolve().parent.parent / "presets" / "fivem_glossary.json"

SPEAKER_COLORS = [
    "#38BDF8",  # Speaker 1 (Sky Blue - Main Player)
    "#FACC15",  # Speaker 2 (Yellow - Friend/Gang)
    "#F472B6",  # Speaker 3 (Pink)
    "#4ADE80",  # Speaker 4 (Green)
    "#FB923C",  # Speaker 5 (Orange)
]


def load_glossary(
    custom_glossary_path: str | Path | None = None,
    profile: str = "fivem",
) -> dict[str, Any]:
    """Load context glossary ('general', 'fivem', 'freefire') and merge custom replacements."""
    base: dict[str, Any] = {
        "initial_prompt": "",
        "replacements": [],
        "highlight_keywords": {"combat": [], "funny": [], "quote": []},
    }
    norm_prof = str(profile or "fivem").lower().strip()
    presets_dir = DEFAULT_GLOSSARY_PATH.parent
    if norm_prof == "freefire":
        prof_path = presets_dir / "freefire_glossary.json"
        if prof_path.exists():
            base.update(json.loads(prof_path.read_text(encoding="utf-8-sig")))
    elif norm_prof == "general":
        base["initial_prompt"] = (
            "คลิปวิดีโอภาษาไทยทั่วไป การสนทนา เล่าเรื่อง คอนเทนต์ YouTube TikTok สะกดคำภาษาไทยและคำทับศัพท์ให้ถูกต้อง"
        )
    else:
        if DEFAULT_GLOSSARY_PATH.exists():
            base.update(json.loads(DEFAULT_GLOSSARY_PATH.read_text(encoding="utf-8-sig")))

    if custom_glossary_path and Path(custom_glossary_path).exists():
        custom = json.loads(Path(custom_glossary_path).read_text(encoding="utf-8-sig"))
        if custom.get("initial_prompt"):
            base["initial_prompt"] = (base["initial_prompt"] + " " + custom["initial_prompt"]).strip()
        base["replacements"].extend(custom.get("replacements", []))
        for cat, kws in custom.get("highlight_keywords", {}).items():
            base.setdefault("highlight_keywords", {}).setdefault(cat, []).extend(kws)
    return base


def thai_phonetic_skeleton(text: str) -> str:
    """Map Thai sound-alike consonant groups & strip tone marks for phonetic fuzzy matching."""
    # Remove Thai tone marks, thanthakhat, and whitespace
    s = re.sub(r"[\u0E47-\u0E4E\s]", "", text.strip().lower())
    mapping = {
        "ฉ": "ช", "ฌ": "ช",
        "ซ": "ส", "ศ": "ส", "ษ": "ส",
        "ภ": "พ", "ผ": "พ",
        "ข": "ค", "ฆ": "ค", "ฅ": "ค", "ฃ": "ค",
        "ท": "ต", "ธ": "ต", "ฑ": "ต", "ฒ": "ต", "ฐ": "ต", "ถ": "ต",
        "ณ": "น", "ญ": "ย",
        "ฬ": "ล", "ร": "ล",
        "ใ": "ไ",
    }
    return "".join(mapping.get(ch, ch) for ch in s)


def apply_fivem_glossary(text: str, glossary: dict[str, Any]) -> tuple[str, bool]:
    """Fix Thai Whisper misrecognitions via exact rules + Thai phonetic fuzzy matching."""
    cleaned = text.strip()
    changed = False
    for rule in glossary.get("replacements", []):
        correct = str(rule.get("correct", ""))
        wrongs = sorted([w for w in rule.get("wrong", []) if w], key=len, reverse=True)
        for wrong in wrongs:
            if wrong.lower() == correct.lower():
                continue
            if re.fullmatch(r"[A-Za-z0-9\s\-_]+", wrong):
                pat = re.compile(r"\b" + re.escape(wrong) + r"\b", re.IGNORECASE)
            else:
                pat = re.compile(re.escape(wrong), re.IGNORECASE)
            if pat.search(cleaned):
                def _guard_sub(m: re.Match[str], _tgt: str = correct, _src: str = cleaned) -> str:
                    seg = _src[m.start() : m.start() + len(_tgt)]
                    if _tgt and seg.lower() == _tgt.lower():
                        return m.group(0)
                    return _tgt
                updated = pat.sub(_guard_sub, cleaned)
                if updated != cleaned:
                    cleaned = updated
                    changed = True

    # Phonetic fuzzy pass catches novel misspellings like ปาดฉะหลาม -> ปากฉลาม
    try:
        from rapidfuzz import fuzz

        target_terms: list[str] = []
        for rule in glossary.get("replacements", []):
            c = str(rule.get("correct", "")).strip()
            if len(c) >= 4 and re.search(r"[\u0E00-\u0E7F]", c):
                target_terms.append(c)
        for cat_words in glossary.get("highlight_keywords", {}).values():
            for kw in cat_words:
                if len(kw) >= 4 and re.search(r"[\u0E00-\u0E7F]", kw):
                    target_terms.append(kw)
        target_terms = list(dict.fromkeys(target_terms))

        if target_terms and re.search(r"[\u0E00-\u0E7F]", cleaned):
            tokens = segment_thai_words(cleaned)
            # Check 1-token and 2-token merged phrases
            i = 0
            out_tokens: list[str] = []
            fuzzy_changed = False
            while i < len(tokens):
                replaced = False
                for span in (2, 1):
                    if i + span > len(tokens):
                        continue
                    phrase = "".join(tokens[i : i + span])
                    if len(phrase) < 4 or phrase in target_terms:
                        continue
                    p_skel = thai_phonetic_skeleton(phrase)
                    for term in target_terms:
                        t_skel = thai_phonetic_skeleton(term)
                        if abs(len(p_skel) - len(t_skel)) > 2:
                            continue
                        phon_sim = fuzz.ratio(p_skel, t_skel)
                        raw_sim = fuzz.ratio(phrase, term)
                        if phon_sim >= 86.0 and raw_sim >= 65.0:
                            out_tokens.append(term)
                            i += span
                            changed = True
                            fuzzy_changed = True
                            replaced = True
                            break
                    if replaced:
                        break
                if not replaced:
                    out_tokens.append(tokens[i])
                    i += 1
            if fuzzy_changed:
                rebuilt = ""
                for tok in out_tokens:
                    if re.match(r"[\u0E00-\u0E7F!?.,)]", tok) or not rebuilt:
                        rebuilt += tok
                    else:
                        rebuilt += f" {tok}"
                cleaned = rebuilt.strip()
    except Exception:
        pass

    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned, changed


def segment_thai_words(text: str) -> list[str]:
    """Tokenize Thai text cleanly without slicing syllables, using PyThaiNLP when available."""
    stripped = text.strip()
    if not stripped:
        return []
    try:
        from pythainlp.tokenize import word_tokenize

        tokens = word_tokenize(stripped, engine="newmm", keep_whitespace=False)
        return [t for t in tokens if t.strip()]
    except Exception:
        # Fallback: split spaces and keep Thai character clusters intact
        return [t for t in re.findall(r"[A-Za-z0-9_]+|[\u0E00-\u0E7F]+|[^\s]", stripped) if t.strip()]


def _join_cue_tokens(tokens: list[dict[str, Any]]) -> str:
    """Join Thai clusters seamlessly while keeping natural ASCII word & punctuation spacing."""
    out = ""
    for item in tokens:
        w = str(item.get("word", "")).strip()
        if not w:
            continue
        if not out:
            out = w
            continue
        if re.match(r"^[!?.,):\]…\-]+$", w) or out.endswith("-"):
            out += w
        elif re.search(r"[\u0E00-\u0E7F]$", out) and re.match(r"^[\u0E00-\u0E7F]", w):
            out += w
        elif re.search(r"[A-Za-z0-9]$", out) and re.match(r"^[A-Za-z0-9]", w):
            out += " " + w
        else:
            out += (" " + w) if not out.endswith(" ") else w
    return out.strip()


def build_popup_cues(
    segments: list[dict[str, Any]],
    glossary: dict[str, Any],
    max_words_per_cue: int = 4,
    max_chars_per_cue: int = 24,
) -> list[dict[str, Any]]:
    """Group word timestamps into natural non-overlapping 1-4 word subtitle cues."""
    cues: list[dict[str, Any]] = []
    cue_idx = 1

    for seg in segments:
        words = seg.get("words") or []
        seg_conf = float(seg.get("confidence", 0.85))
        speaker_idx = int(seg.get("speaker_index", 0))

        if not words:
            text, _ = apply_fivem_glossary(seg.get("text", ""), glossary)
            if not text:
                continue
            tokens = segment_thai_words(text)
            start = float(seg["start"])
            end = float(seg["end"])
            total_chars = max(1, sum(len(t) for t in tokens))
            cursor_t = start
            words = []
            for tok in tokens:
                frac = len(tok) / total_chars
                w_end = min(end, cursor_t + (end - start) * frac)
                words.append({"word": tok, "start": cursor_t, "end": w_end, "probability": seg_conf})
                cursor_t = w_end

        # Tokenize Thai sub-words cleanly WITHOUT running phrase-breaking single-word glossary yet
        normalized_tokens: list[dict[str, Any]] = []
        for w in words:
            w_raw = str(w.get("word", "")).strip()
            if not w_raw:
                continue
            sub_toks = segment_thai_words(w_raw)
            w_start = float(w.get("start", seg["start"]))
            w_end = float(w.get("end", w_start + 0.18))
            w_prob = float(w.get("probability", seg_conf))
            if len(sub_toks) <= 1:
                normalized_tokens.append(
                    {"word": w_raw, "start": w_start, "end": w_end, "probability": w_prob}
                )
            else:
                total_len = max(1, sum(len(st) for st in sub_toks))
                cur = w_start
                dur = max(0.05, w_end - w_start)
                for st in sub_toks:
                    st_dur = dur * (len(st) / total_len)
                    normalized_tokens.append(
                        {"word": st, "start": cur, "end": cur + st_dur, "probability": w_prob}
                    )
                    cur += st_dur

        # Pack into natural pop-up cues
        bucket: list[dict[str, Any]] = []
        char_count = 0
        for tok in normalized_tokens:
            tok_str = tok["word"]
            should_flush = bucket and (
                len(bucket) >= max_words_per_cue or (char_count + len(tok_str) > max_chars_per_cue)
            )
            if should_flush:
                _new_cue = _finalize_cue(cue_idx, bucket, glossary, speaker_idx)
                if _new_cue is not None:
                    cues.append(_new_cue)
                cue_idx += 1
                bucket = []
                char_count = 0
            bucket.append(tok)
            char_count += len(tok_str)

        if bucket:
            _new_cue = _finalize_cue(cue_idx, bucket, glossary, speaker_idx)
            if _new_cue is not None:
                cues.append(_new_cue)
            cue_idx += 1

    # Drop empty cues so downstream SRT/MOGRT placement never receives blank lines
    cues = [c for c in cues if str(c.get("text", "")).strip()]
    # Drop consecutive duplicate cues (common Whisper hallucination)
    deduped = []
    last_text = ""
    for c in cues:
        txt = str(c.get("text", "")).strip().lower()
        if txt and txt == last_text and deduped:
            prev = deduped[-1]
            if abs(float(prev.get("end", 0)) - float(c.get("start", 0))) < 0.05:
                continue
        deduped.append(c)
        last_text = txt
    cues = deduped

    # Guarantee zero overlap between consecutive cues for clean MOGRT / SRT placement
    for i in range(len(cues) - 1):
        nxt_start = float(cues[i + 1]["start"])
        if float(cues[i]["end"]) > nxt_start - 0.015:
            cues[i]["end"] = round(max(float(cues[i]["start"]) + 0.12, nxt_start - 0.02), 3)

    return cues


def _finalize_cue(
    cue_idx: int,
    tokens: list[dict[str, Any]],
    glossary: dict[str, Any],
    speaker_index: int,
) -> dict[str, Any]:
    if not tokens:
        return None
    raw_text = _join_cue_tokens(tokens)
    fixed_text, glossary_applied = apply_fivem_glossary(raw_text, glossary)
    fixed_text = str(fixed_text or "").replace("\r", " ").replace("\n", " ").strip()
    if not fixed_text:
        return None
    probs = []
    for t in tokens:
        try:
            probs.append(float(t.get("probability", 0.85)))
        except (TypeError, ValueError):
            probs.append(0.85)
    conf = round(sum(probs) / max(1, len(probs)), 3)
    if conf < 0:
        conf = 0.0
    if conf > 1:
        conf = 1.0
    try:
        start = round(max(0.0, float(tokens[0]["start"])), 3)
    except (TypeError, ValueError):
        start = 0.0
    try:
        end = round(max(start + 0.18, float(tokens[-1]["end"])), 3)
    except (TypeError, ValueError):
        end = round(start + 0.18, 3)
    if end <= start:
        end = round(start + 0.18, 3)
    return {
        "id": cue_idx,
        "start": start,
        "end": end,
        "text": fixed_text,
        "confidence": conf,
        "low_confidence": conf < 0.70,
        "glossary_fixed": glossary_applied,
        "speaker_index": speaker_index,
        "speaker_label": f"Speaker {speaker_index + 1}",
        "color": SPEAKER_COLORS[speaker_index % len(SPEAKER_COLORS)],
    }


def assign_speakers_acoustic(
    cues: list[dict[str, Any]],
    wav_path: str | Path,
    num_speakers: int = 2,
    fixed_speaker_index: int | None = None,
) -> list[dict[str, Any]]:
    """Assign speaker index per cue via fixed track index or acoustic pitch/centroid clustering."""
    if not cues:
        return cues
    if fixed_speaker_index is not None:
        for c in cues:
            c["speaker_index"] = fixed_speaker_index
            c["speaker_label"] = f"Track A{fixed_speaker_index + 1}"
            c["color"] = SPEAKER_COLORS[fixed_speaker_index % len(SPEAKER_COLORS)]
        return cues

    if num_speakers <= 1:
        return cues

    samples, sr = read_wav_mono(wav_path)
    features: list[float] = []
    valid_indices: list[int] = []

    for idx, c in enumerate(cues):
        i0 = max(0, int(c["start"] * sr))
        i1 = min(len(samples), int(c["end"] * sr))
        seg = samples[i0:i1]
        if len(seg) < 256:
            continue
        spectrum = np.abs(np.fft.rfft(seg * np.hanning(len(seg))))
        freqs = np.fft.rfftfreq(len(seg), d=1.0 / sr)
        centroid = float(np.sum(freqs * spectrum) / (np.sum(spectrum) + 1e-9))
        features.append(centroid)
        valid_indices.append(idx)

    if len(features) < 2:
        return cues

    median_centroid = float(np.median(features))
    for feat, cue_i in zip(features, valid_indices):
        spk = 0 if feat <= median_centroid else 1
        cues[cue_i]["speaker_index"] = spk
        cues[cue_i]["speaker_label"] = f"Speaker {spk + 1}"
        cues[cue_i]["color"] = SPEAKER_COLORS[spk % len(SPEAKER_COLORS)]
    return cues


def format_srt_time(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hrs = ms_total // 3_600_000
    mins = (ms_total % 3_600_000) // 60_000
    secs = (ms_total % 60_000) // 1000
    ms = ms_total % 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"


def export_cues_to_srt(cues: list[dict[str, Any]], srt_path: str | Path) -> Path:
    """Write subtitle cues to UTF-8 SRT file ready for Premiere Pro Caption Track import."""
    out = Path(srt_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    out_idx = 1
    for cue in cues or []:
        if not isinstance(cue, dict):
            continue
        try:
            start = max(0.0, float(cue.get("start", 0.0)))
        except (TypeError, ValueError):
            start = 0.0
        try:
            end = float(cue.get("end", start + 0.18))
        except (TypeError, ValueError):
            end = start + 0.18
        if end <= start:
            end = start + 0.18
        text = str(cue.get("text", "") or "").replace("\r", " ").replace("\n", " ").strip()
        if not text:
            continue
        lines.append(str(out_idx))
        lines.append(f"{format_srt_time(start)} --> {format_srt_time(end)}")
        lines.append(text)
        lines.append("")
        out_idx += 1
    out.write_text("\n".join(lines), encoding="utf-8")
    return out


def _load_whisper_with_fallback(model_name: str, progress_cb: ProgressCallback | None):
    from model_cache import get_whisper_model

    return get_whisper_model(model_name, progress_cb=progress_cb)


def build_vad_gated_wav(
    wav_path: str | Path,
    out_wav: str | Path,
    vad_threshold: float = 0.42,
) -> tuple[Path, list[tuple[float, float]]]:
    """Zero-out non-speech regions using Silero VAD while keeping exact timeline alignment.

    Prevents Whisper hallucinations during gunshots, car driving, or BGM breaks.
    """
    import soundfile as sf
    from vad_cutter import _detect_silero_vad

    samples, sr = read_wav_mono(wav_path)
    speech_segs, _ = _detect_silero_vad(
        samples, sr, threshold=vad_threshold, min_speech_ms=200, min_silence_ms=350
    )
    if not speech_segs:
        return Path(wav_path), []

    gated = np.zeros_like(samples)
    intervals: list[tuple[float, float]] = []
    for seg in speech_segs:
        t0 = max(0.0, seg.start - 0.10)
        t1 = min(len(samples) / float(sr), seg.end + 0.20)
        i0 = max(0, int(round(t0 * sr)))
        i1 = min(len(samples), int(round(t1 * sr)))
        gated[i0:i1] = samples[i0:i1]
        intervals.append((t0, t1))

    out_p = Path(out_wav)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_p), gated, sr, subtype="PCM_16")
    return out_p, intervals


def transcribe_candidate_windows(
    wav_path: str | Path,
    windows: list[tuple[float, float]],
    *,
    model_name: str = "Systran/faster-whisper-large-v3-turbo",
    language: str = "th",
    custom_glossary_path: str | Path | None = None,
) -> list[dict[str, Any]]:
    """Run fast GPU Whisper ONLY on short candidate windows for Two-Pass Highlight verification."""
    import tempfile
    import soundfile as sf

    if not windows:
        return []
    glossary = load_glossary(custom_glossary_path)
    samples, sr = read_wav_mono(wav_path)
    model, _dev, _ct = _load_whisper_with_fallback(model_name, None)

    cues: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="qx_win_") as tmp:
        tmp_dir = Path(tmp)
        for idx, (w0, w1) in enumerate(windows):
            i0 = max(0, int(round(w0 * sr)))
            i1 = min(len(samples), int(round(w1 * sr)))
            if i1 - i0 < int(sr * 0.4):
                continue
            slice_wav = tmp_dir / f"win_{idx}.wav"
            sf.write(str(slice_wav), samples[i0:i1], sr, subtype="PCM_16")
            segs_iter, _ = model.transcribe(
                str(slice_wav),
                language=language if language != "auto" else None,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400, "speech_pad_ms": 120},
                initial_prompt=glossary.get("initial_prompt") or None,
                beam_size=3,
                best_of=3,
                temperature=(0.0,),
                compression_ratio_threshold=2.0,
                no_speech_threshold=0.62,
                log_prob_threshold=-0.8,
                hallucination_silence_threshold=1.0,
            )
            for seg in segs_iter:
                fixed, _ = apply_fivem_glossary(seg.text, glossary)
                if fixed:
                    cues.append(
                        {
                            "start": round(w0 + float(seg.start), 3),
                            "end": round(w0 + float(seg.end), 3),
                            "text": fixed,
                        }
                    )
    return cues


def _run_whisper_on_wav(
    model: Any,
    wav_path: str | Path,
    glossary: dict[str, Any],
    *,
    language: str = "th",
    max_words_per_cue: int = 4,
    max_chars_per_cue: int = 24,
    num_speakers: int = 2,
    fixed_speaker_index: int | None = None,
    vad_pre_gate: bool = True,
    progress_cb: ProgressCallback | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Run Silero VAD gating + high-accuracy anti-hallucination Whisper pass on a single WAV slice."""
    import tempfile

    transcribe_target = Path(wav_path)
    gated_tmp = None
    if vad_pre_gate:
        if progress_cb:
            progress_cb(35, "vad_gate", "Running Silero VAD Pre-Gating to eliminate non-speech hallucinations...")
        gated_tmp = tempfile.TemporaryDirectory(prefix="qx_vad_")
        transcribe_target, _ = build_vad_gated_wav(
            wav_path, Path(gated_tmp.name) / "gated.wav"
        )

    try:
        if progress_cb:
            progress_cb(48, "whisper", "Transcribing speech with word-level timestamps...")

        tx_kwargs: dict[str, Any] = {
            "language": language if language != "auto" else None,
            "task": "transcribe",
                            "vad_filter": True,
                "vad_parameters": {"min_silence_duration_ms": 400, "speech_pad_ms": 120},
                "word_timestamps": True,
                "initial_prompt": glossary.get("initial_prompt") or None,
                "beam_size": 5,
                "best_of": 5,
                "temperature": (0.0, 0.2),
                "compression_ratio_threshold": 2.0,
                "no_speech_threshold": 0.62,
                "log_prob_threshold": -0.8,
                "repetition_penalty": 1.08,
                "hallucination_silence_threshold": 1.0,
                "condition_on_previous_text": True,
        }
        try:
            segments_iter, info = model.transcribe(str(transcribe_target), **tx_kwargs)
        except TypeError:
            # Compatible fallback for stripped mock or older faster-whisper builds
            for extra_key in ("best_of", "temperature", "compression_ratio_threshold", "no_speech_threshold", "log_prob_threshold", "repetition_penalty", "hallucination_silence_threshold"):
                tx_kwargs.pop(extra_key, None)
            segments_iter, info = model.transcribe(str(transcribe_target), **tx_kwargs)

        raw_segments: list[dict[str, Any]] = []
        for seg in segments_iter:
            approx_conf = math.exp(max(-3.0, min(0.0, float(seg.avg_logprob))))
            words_list = []
            if seg.words:
                for w in seg.words:
                    words_list.append(
                        {
                            "word": w.word,
                            "start": float(w.start),
                            "end": float(w.end),
                            "probability": float(w.probability),
                        }
                    )
            raw_segments.append(
                {
                    "start": float(seg.start),
                    "end": float(seg.end),
                    "text": seg.text,
                    "confidence": round(approx_conf, 3),
                    "words": words_list,
                }
            )
    finally:
        if gated_tmp is not None:
            gated_tmp.cleanup()

    cues = build_popup_cues(
        raw_segments,
        glossary,
        max_words_per_cue=max_words_per_cue,
        max_chars_per_cue=max_chars_per_cue,
    )
    cues = assign_speakers_acoustic(
        cues,
        wav_path,
        num_speakers=num_speakers,
        fixed_speaker_index=fixed_speaker_index,
    )
    det_lang = str(getattr(info, "language", language) or language)
    return cues, det_lang


def transcribe_audio_thai(
    wav_path: str | Path,
    *,
    model_name: str = "Systran/faster-whisper-large-v3-turbo",
    language: str = "th",
    max_words_per_cue: int = 4,
    max_chars_per_cue: int = 24,
    num_speakers: int = 2,
    fixed_speaker_index: int | None = None,
    custom_glossary_path: str | Path | None = None,
    glossary_profile: str = "fivem",
    out_srt_path: str | Path | None = None,
    vad_pre_gate: bool = True,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Transcribe WAV speech into high-accuracy pop-up cues with Silero VAD pre-gating & glossary."""
    glossary = load_glossary(custom_glossary_path, profile=glossary_profile)
    model, device, compute_type = _load_whisper_with_fallback(model_name, progress_cb)

    cues, det_lang = _run_whisper_on_wav(
        model,
        wav_path,
        glossary,
        language=language,
        max_words_per_cue=max_words_per_cue,
        max_chars_per_cue=max_chars_per_cue,
        num_speakers=num_speakers,
        fixed_speaker_index=fixed_speaker_index,
        vad_pre_gate=vad_pre_gate,
        progress_cb=progress_cb,
    )

    if progress_cb:
        progress_cb(85, "nlp", "Segmenting Thai words via PyThaiNLP & context glossary...")

    srt_written = None
    if out_srt_path:
        srt_written = str(export_cues_to_srt(cues, out_srt_path))

    low_conf_count = sum(1 for c in cues if c["low_confidence"])
    if progress_cb:
        progress_cb(96, "whisper", f"Generated {len(cues)} cues ({low_conf_count} low-confidence)")

    return {
        "model": model_name,
        "device": device,
        "compute_type": compute_type,
        "detected_language": det_lang,
        "cue_count": len(cues),
        "low_confidence_count": low_conf_count,
        "srt_path": srt_written,
        "cues": cues,
    }


def transcribe_timeline_clips(
    clips: list[dict[str, Any]],
    *,
    work_dir: Path,
    model_name: str = "Systran/faster-whisper-large-v3-turbo",
    language: str = "th",
    track_index: int = 0,
    max_words_per_cue: int = 4,
    max_chars_per_cue: int = 24,
    num_speakers: int = 2,
    custom_glossary_path: str | Path | None = None,
    glossary_profile: str = "general",
    out_srt_path: str | Path | None = None,
    vad_pre_gate: bool = True,
    isolate_vocals: bool = False,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Load Whisper once and transcribe multiple trimmed Premiere timeline clips into exact Sequence time."""
    from audio_utils import extract_audio_wav, separate_stems_demucs

    valid_clips = [c for c in clips if c.get("mediaPath") and Path(str(c["mediaPath"])).exists()]
    if not valid_clips:
        raise ValueError("No valid readable audio clips found on timeline.")

    glossary = load_glossary(custom_glossary_path, profile=glossary_profile)
    model, device, compute_type = _load_whisper_with_fallback(model_name, progress_cb)

    all_cues: list[dict[str, Any]] = []
    det_lang = language
    total = len(valid_clips)

    for idx, cl in enumerate(valid_clips):
        m_path = str(cl["mediaPath"])
        in_sec = max(0.0, float(cl.get("inPoint", 0.0)))
        seq_start = max(0.0, float(cl.get("start", 0.0)))
        seq_end = float(cl.get("end", seq_start))
        out_sec = float(cl.get("outPoint", in_sec + max(0.0, seq_end - seq_start)))
        dur = max(0.0, min(out_sec - in_sec, seq_end - seq_start if seq_end > seq_start else out_sec - in_sec))
        if dur < 0.15:
            continue

        if progress_cb:
            pct = 30 + int((idx / max(1, total)) * 60)
            progress_cb(pct, "whisper", f"Transcribing clip {idx + 1}/{total}: {cl.get('name', Path(m_path).name)}...")

        raw_wav = work_dir / f"tl_clip_{idx}.wav"
        extract_audio_wav(
            m_path,
            raw_wav,
            audio_stream_index=int(cl.get("trackIndex", track_index)),
            sample_rate=16000,
            mono=True,
            start_sec=in_sec,
            duration_sec=dur,
            speech_denoise=True,
        )
        speech_target = raw_wav
        if isolate_vocals:
            st_wav = work_dir / f"tl_clip_{idx}_demucs.wav"
            extract_audio_wav(
                m_path,
                st_wav,
                audio_stream_index=int(cl.get("trackIndex", track_index)),
                sample_rate=44100,
                mono=False,
                start_sec=in_sec,
                duration_sec=dur,
            )
            speech_target = separate_stems_demucs(st_wav, work_dir / f"stems_{idx}", target_stem="vocals", progress_cb=None)

        slice_cues, det_lang = _run_whisper_on_wav(
            model,
            speech_target,
            glossary,
            language=language,
            max_words_per_cue=max_words_per_cue,
            max_chars_per_cue=max_chars_per_cue,
            num_speakers=num_speakers,
            vad_pre_gate=vad_pre_gate,
            progress_cb=None,
        )
        max_clip_end = seq_start + dur
        for sc in slice_cues:
            mapped_start = round(seq_start + float(sc["start"]), 3)
            mapped_end = round(min(max_clip_end, seq_start + float(sc["end"])), 3)
            if mapped_end <= mapped_start:
                continue
            sc["start"] = mapped_start
            sc["end"] = max(round(mapped_start + 0.14, 3), mapped_end)
            sc["clip_name"] = str(cl.get("name", ""))
            all_cues.append(sc)

    all_cues.sort(key=lambda c: float(c["start"]))
    for c_i, cue in enumerate(all_cues, start=1):
        cue["id"] = c_i
        if c_i < len(all_cues):
            nxt_s = float(all_cues[c_i]["start"])
            if float(cue["end"]) > nxt_s - 0.015:
                cue["end"] = round(max(float(cue["start"]) + 0.12, nxt_s - 0.02), 3)

    srt_written = None
    if out_srt_path:
        srt_written = str(export_cues_to_srt(all_cues, out_srt_path))

    low_conf_count = sum(1 for c in all_cues if c["low_confidence"])
    if progress_cb:
        progress_cb(96, "whisper", f"Generated {len(all_cues)} timeline subtitle cues ({low_conf_count} low-confidence)")

    return {
        "model": model_name,
        "device": device,
        "compute_type": compute_type,
        "detected_language": det_lang,
        "timeline_mode": True,
        "cue_count": len(all_cues),
        "low_confidence_count": low_conf_count,
        "srt_path": srt_written,
        "cues": all_cues,
    }
