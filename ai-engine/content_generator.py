"""Creator Tools: Auto Thai Meme/Callout Pop-up Detector, YouTube Chapters & Titles."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from transcriber import load_glossary


MEME_CATEGORY_RULES: list[tuple[str, str, str, list[str]]] = [
    (
        "kill_brag",
        "zoom_punch",
        "Kill / Hype",
        [
            "หัวแตก", "แตกหนึ่ง", "แตกสอง", "แตก", "ร่วงหมด", "ร่วง", "หมดตี้",
            "น็อค", "ล้ม", "เรียบร้อย", "สวยพี่", "จัดไป", "เอาดิ", "เปิดก่อน",
        ],
    ),
    (
        "panic_laugh",
        "crt_glitch",
        "ฮา / ช็อตพีก",
        [
            "555", "กรี๊ด", "เชี่ย", "เหี้ย", "เห้ย", "วิ๊ง", "หนีเร็ว",
            "ชุบหน่อย", "หมอมา", "ช่วยด้วย", "โดนแล้ว", "บัค",
        ],
    ),
    (
        "combat_shout",
        "combat_impact",
        "เปิดวอร์ / Callout",
        [
            "ไม้พูล", "ปากฉลาม", "ชักปืน", "ปืน", "ลูกซอง", "โถม", "ล็อกเป้า",
            "เข้าวง", "ระวัง", "ข้างหลัง", "สภา", "เรียกสภา", "สตอรี่",
        ],
    ),
]


def _fmt_chapter_ts(sec: float) -> str:
    total = max(0, int(round(sec)))
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    if h > 0:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def _compact_callout_text(raw: str, matched_kws: list[str], fallback_label: str) -> str:
    clean = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not clean:
        return matched_kws[0] if matched_kws else fallback_label
    if len(clean) <= 22:
        return clean
    for kw in matched_kws:
        if kw in clean:
            return f"{kw}!"
    return clean[:20].rstrip() + "…"


def detect_meme_callout_hits(
    cues: list[dict[str, Any]],
    *,
    highlights: list[dict[str, Any]] | None = None,
    custom_glossary_path: str | Path | None = None,
    cooldown_sec: float = 4.0,
    max_hits: int = 16,
) -> list[dict[str, Any]]:
    """Scan Thai subtitle cues & FiveM slang glossary for punchline Meme/Zoom/MOGRT triggers."""
    glossary = load_glossary(custom_glossary_path)
    extra_kws = []
    for kgroup in (glossary.get("highlight_keywords") or {}).values():
        extra_kws.extend(kgroup)

    candidates: list[dict[str, Any]] = []
    for cue in cues or []:
        text = str(cue.get("text") or "").strip()
        if not text:
            continue
        t0 = float(cue.get("start") or 0.0)
        t1 = float(cue.get("end") or (t0 + 1.0))

        best_cat = None
        best_fx = "zoom_punch"
        best_label = "Hype"
        matched: list[str] = []

        for cat_id, fx_type, label, kws in MEME_CATEGORY_RULES:
            hits = [w for w in kws if w in text]
            if hits:
                if len(hits) > len(matched):
                    best_cat = cat_id
                    best_fx = fx_type
                    best_label = label
                matched.extend(hits)

        if not matched:
            extra_hits = [w for w in extra_kws if w and w in text]
            if extra_hits:
                best_cat = "combat_shout"
                best_fx = "zoom_punch"
                best_label = "FiveM Moment"
                matched.extend(extra_hits)

        if matched:
            dedup = list(dict.fromkeys(matched))
            score = min(100, 55 + 14 * len(dedup))
            candidates.append(
                {
                    "time": round(t0, 2),
                    "end": round(max(t0 + 0.5, t1), 2),
                    "category": best_cat or "combat_shout",
                    "fx_type": best_fx,
                    "label": best_label,
                    "callout_text": _compact_callout_text(text, dedup, best_label),
                    "full_text": text,
                    "keywords": dedup[:4],
                    "score": score,
                }
            )

    # Sort descending by score while preserving cooldown spacing, then chronological output
    candidates.sort(key=lambda c: -c["score"])
    picked: list[dict[str, Any]] = []
    for cand in candidates:
        if len(picked) >= max_hits:
            break
        if any(abs(cand["time"] - p["time"]) < cooldown_sec for p in picked):
            continue
        picked.append(cand)

    # Supplement from pure highlights if few speech cues existed
    if len(picked) < 3 and highlights:
        for hl in highlights:
            if len(picked) >= max_hits:
                break
            t = float(hl.get("peak_time") if hl.get("peak_time") is not None else hl.get("seq_start") or 0.0)
            if any(abs(t - p["time"]) < cooldown_sec for p in picked):
                continue
            picked.append(
                {
                    "time": round(t, 2),
                    "end": round(t + 1.2, 2),
                    "category": "kill_brag",
                    "fx_type": "combat_impact",
                    "label": str(hl.get("label") or "Highlight"),
                    "callout_text": str(hl.get("label") or "COMBAT!"),
                    "full_text": ", ".join(hl.get("reasons") or ["Combat Spike"]),
                    "keywords": [],
                    "score": int(hl.get("score") or 75),
                }
            )

    picked.sort(key=lambda p: p["time"])
    return picked


def generate_creator_package(
    *,
    cues: list[dict[str, Any]] | None = None,
    highlights: list[dict[str, Any]] | None = None,
    combat_mode: str = "all",
    video_title_hint: str = "",
    custom_glossary_path: str | Path | None = None,
) -> dict[str, Any]:
    """Generate Meme Callouts, YouTube Chapters, Title Ideas & TikTok Captions."""
    memes = detect_meme_callout_hits(
        cues or [],
        highlights=highlights,
        custom_glossary_path=custom_glossary_path,
    )

    # Build YouTube Chapters spaced >= 18s cleanly from Highlights + Memes
    events: list[tuple[float, str]] = []
    for hl in highlights or []:
        t = float(hl.get("peak_time") if hl.get("peak_time") is not None else hl.get("seq_start") or 0.0)
        lbl = str(hl.get("label") or "ปะทะเดือด")
        events.append((t, lbl))
    for mm in memes:
        events.append((float(mm["time"]), f"{mm['label']} — {mm['callout_text']}"))
    events.sort(key=lambda e: e[0])

    chapters: list[dict[str, str]] = [{"timestamp": "00:00", "title": "เปิดคลิป FiveM / Intro"}]
    last_chap_t = 0.0
    for t, lbl in events:
        if t < 15.0 or (t - last_chap_t < 18.0):
            continue
        chapters.append({"timestamp": _fmt_chapter_ts(t), "title": lbl[:46]})
        last_chap_t = t
        if len(chapters) >= 12:
            break

    chapters_text = "\n".join(f"{ch['timestamp']} {ch['title']}" for ch in chapters)

    # Synthesize grounded Thai YouTube Titles reflecting actual detected fight styles & slang
    all_kws: list[str] = []
    for mm in memes:
        all_kws.extend(mm.get("keywords") or [])
    kw_set = set(all_kws)

    has_melee = combat_mode == "melee" or any(k in kw_set for k in ("ไม้พูล", "ปากฉลาม", "ตีกัน", "ฟาด"))
    has_gun = combat_mode == "gunfight" or any(k in kw_set for k in ("ปืน", "ชักปืน", "ลูกซอง", "ยิง", "สตอรี่", "หัวแตก"))
    top_quote = memes[0]["callout_text"] if memes else "ชุบหน่อย!"

    titles: list[str] = []
    if has_melee and has_gun:
        titles.append(f"FiveM | จากไม้พูลสู่สตอรี่ปืน! เดือดจัดทั้งคลิป — \"{top_quote}\"")
    elif has_melee:
        titles.append(f"FiveM | ตีกันยับ ไม้พูลปากฉลามเดือดจัด! \"{top_quote}\"")
    elif has_gun:
        titles.append(f"FiveM | สตอรี่ปืนเดือด ล้มเป็นแถบ — \"{top_quote}\"")
    else:
        titles.append(f"FiveM Highlight | ช็อตเด็ดปนฮา \"{top_quote}\"")

    if video_title_hint:
        titles.append(f"{video_title_hint} — FiveM Highlight & Funny Moments")
    titles.append("FiveM | ช็อตตีกันโคตรเดือด + จังหวะฮาเพื่อนร่วมแก๊ง")
    titles.append(f"FiveM Shorts | \"{top_quote}\" ตัดต่อจังหวะเดือด #FiveM")

    hashtags = ["#FiveM", "#FiveMTH", "#GTAV", "#ไฮไลท์FiveM"]
    if has_melee:
        hashtags.append("#ตีกันFiveM")
    if has_gun:
        hashtags.append("#สตอรี่FiveM")
    tiktok_caption = f"{titles[0]}\n" + " ".join(hashtags)

    bundle_text = (
        "=== แนะนำชื่อคลิป (YouTube Titles) ===\n"
        + "\n".join(f"{i + 1}. {t}" for i, t in enumerate(titles))
        + "\n\n=== YouTube Chapters ===\n"
        + chapters_text
        + "\n\n=== TikTok / Reels Caption ===\n"
        + tiktok_caption
    )

    return {
        "meme_count": len(memes),
        "memes": memes,
        "chapters": chapters,
        "chapters_text": chapters_text,
        "titles": titles,
        "tiktok_caption": tiktok_caption,
        "bundle_text": bundle_text,
    }
