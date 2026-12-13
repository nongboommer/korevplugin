"""Music Link Resolver, Search, Trimmer, and Library Manager (YouTube / TikTok / Spotify Metadata)."""

from __future__ import annotations

import html
import json
import os
import re
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

import requests

from audio_utils import find_binary, probe_media, separate_instrumental_stereo_demucs


ProgressCallback = Callable[[int, str, str], None]

PROJECT_ROOT = Path(__file__).resolve().parent.parent
BIN_DIR = PROJECT_ROOT / "bin"
DEFAULT_MUSIC_DIR = PROJECT_ROOT / "music"
LIBRARY_FILE_NAME = "_qorex_music_library.json"
AUDIO_EXTS = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "th,en-US;q=0.9,en;q=0.8",
}


def sanitize_filename(name: str, max_len: int = 80) -> str:
    """Sanitize a track title into a safe Windows/Premiere filename."""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", str(name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned:
        cleaned = f"qorex_track_{int(time.time())}"
    return cleaned[:max_len].strip()


def classify_music_query(query: str) -> str:
    """Classify input text into 'spotify', 'youtube', 'tiktok', 'url', or 'search'."""
    q = (query or "").strip()
    low = q.lower()
    if low.startswith("spotify:"):
        return "spotify"
    if re.match(r"^https?://", low):
        host = urlparse(low).netloc
        if "spotify.com" in host or "spotify.link" in host:
            return "spotify"
        if "youtube.com" in host or "youtu.be" in host or "music.youtube.com" in host:
            return "youtube"
        if "tiktok.com" in host:
            return "tiktok"
        return "url"
    return "search"


def _human_error_if_gated(err_msg: str) -> str:
    low = err_msg.lower()
    if any(k in low for k in ("captcha", "confirm you're not a bot", "sign in to confirm", "login required", "403", "401")):
        return f"แพลตฟอร์มต้นทางติดการยืนยันตัวตน/Captcha หรือจำกัดสิทธิ์ (ระบบไม่ข้าม security gate): {err_msg}"
    return err_msg


def _extract_meta_tags(html_src: str) -> dict[str, str]:
    tags: dict[str, str] = {}
    for m in re.finditer(
        r'<meta[^>]+(?:property|name)=["\']([^"\']+)["\'][^>]+content=["\']([^"\']*)["\']',
        html_src,
        flags=re.IGNORECASE,
    ):
        tags[m.group(1).lower()] = html.unescape(m.group(2))
    for m in re.finditer(
        r'<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']([^"\']+)["\']',
        html_src,
        flags=re.IGNORECASE,
    ):
        tags.setdefault(m.group(2).lower(), html.unescape(m.group(1)))
    return tags


def resolve_spotify_metadata(url: str) -> dict[str, Any]:
    """Fetch public Spotify oEmbed & page metadata for tracks or playlists.

    Spotify audio streams are DRM-protected, so resolved items map to track/artist
    search queries for public YouTube matching.
    """
    clean_url = url.strip()
    if clean_url.lower().startswith("spotify:"):
        parts = clean_url.split(":")
        if len(parts) >= 3:
            clean_url = f"https://open.spotify.com/{parts[1]}/{parts[2]}"

    # Follow spotify.link shortlinks safely
    if "spotify.link" in clean_url.lower():
        resp_head = requests.get(clean_url, headers=HTTP_HEADERS, timeout=12, allow_redirects=True)
        resp_head.raise_for_status()
        clean_url = resp_head.url

    oembed_resp = requests.get(
        "https://open.spotify.com/oembed",
        params={"url": clean_url},
        headers=HTTP_HEADERS,
        timeout=12,
    )
    if oembed_resp.status_code in (401, 403, 429):
        raise RuntimeError(_human_error_if_gated(f"Spotify HTTP {oembed_resp.status_code}"))
    oembed_resp.raise_for_status()
    oembed = oembed_resp.json()

    base_title = str(oembed.get("title") or "").strip()
    thumb = str(oembed.get("thumbnail_url") or "")
    parsed_path = urlparse(clean_url).path.lower()
    is_collection = any(seg in parsed_path for seg in ("/playlist/", "/album/"))

    html_text = ""
    meta: dict[str, str] = {}
    try:
        page_resp = requests.get(clean_url, headers=HTTP_HEADERS, timeout=12)
        if page_resp.ok:
            html_text = page_resp.text
            meta = _extract_meta_tags(html_text)
    except Exception:
        pass

    if is_collection:
        tracks: list[dict[str, Any]] = []
        seen_urls: set[str] = set()
        # Public Spotify playlist/album HTML exposes track URLs and titles in meta/links
        song_urls = re.findall(r'<meta[^>]+name=["\']music:song["\'][^>]+content=["\']([^"\']+)["\']', html_text, re.I)
        for s_url in song_urls[:25]:
            if s_url in seen_urls:
                continue
            seen_urls.add(s_url)
            try:
                sub_res = resolve_spotify_metadata(s_url)
                tracks.extend(sub_res.get("entries", []))
            except Exception:
                continue

        if not tracks:
            # Fallback regex on public track anchor titles inside embed/playlist page
            for t_id, t_name in re.findall(r'href=["\']/track/([A-Za-z0-9]+)["\'][^>]*>([^<]{2,120})<', html_text):
                t_url = f"https://open.spotify.com/track/{t_id}"
                if t_url in seen_urls:
                    continue
                seen_urls.add(t_url)
                t_clean = re.sub(r"\s+", " ", html.unescape(t_name)).strip()
                tracks.append(
                    {
                        "id": t_id,
                        "title": t_clean,
                        "artist": "",
                        "duration": 0,
                        "thumbnail": thumb,
                        "source_platform": "spotify",
                        "source_url": t_url,
                        "download_target": f"ytsearch1:{t_clean} audio",
                        "search_query": f"{t_clean} audio",
                    }
                )
                if len(tracks) >= 25:
                    break

        if not tracks and base_title:
            tracks.append(
                {
                    "id": uuid.uuid4().hex[:10],
                    "title": base_title,
                    "artist": "",
                    "duration": 0,
                    "thumbnail": thumb,
                    "source_platform": "spotify",
                    "source_url": clean_url,
                    "download_target": f"ytsearch1:{base_title} audio",
                    "search_query": f"{base_title} audio",
                }
            )

        return {
            "platform": "spotify",
            "is_playlist": True,
            "playlist_title": base_title or "Spotify Playlist",
            "entries": tracks,
        }

    # Single Spotify track
    artist = str(meta.get("music:musician_description") or "").strip()
    if not artist:
        desc = str(meta.get("description") or "").strip()
        # Format often: "Listen to Track on Spotify. Artist · Song · 2024."
        if "Spotify." in desc and "·" in desc:
            after_dot = desc.split("Spotify.", 1)[1]
            cand = after_dot.split("·", 1)[0].strip()
            if cand and "Song" not in cand:
                artist = cand
    if not artist and " - song and lyrics by " in str(meta.get("og:title") or ""):
        artist = meta["og:title"].split(" - song and lyrics by ", 1)[1].split("|")[0].strip()

    full_query = f"{artist} - {base_title}" if artist and base_title else (base_title or clean_url)
    return {
        "platform": "spotify",
        "is_playlist": False,
        "playlist_title": "",
        "entries": [
            {
                "id": urlparse(clean_url).path.rstrip("/").split("/")[-1] or uuid.uuid4().hex[:10],
                "title": base_title or "Spotify Track",
                "artist": artist,
                "duration": 0,
                "thumbnail": thumb,
                "source_platform": "spotify",
                "source_url": clean_url,
                "download_target": f"ytsearch1:{full_query} official audio",
                "search_query": full_query,
            }
        ],
    }


def resolve_music_query(
    query: str,
    max_results: int = 8,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Resolve YouTube/TikTok/Spotify links or text search queries into selectable audio tracks."""
    import yt_dlp

    q = (query or "").strip()
    if not q:
        raise ValueError("กรุณาวางลิงก์ YouTube / TikTok / Spotify หรือพิมพ์ชื่อเพลง")

    kind = classify_music_query(q)
    if progress_cb:
        progress_cb(15, "resolve", f"กำลังอ่านข้อมูลเพลง ({kind})...")

    if kind == "spotify":
        sp = resolve_spotify_metadata(q)
        if not sp["entries"]:
            raise RuntimeError("ไม่พบรายชื่อเพลงสาธารณะในลิงก์ Spotify นี้ (อาจเป็น Playlist ส่วนตัวหรือต้องเข้าสู่ระบบ)")
        # For a single Spotify track, also fetch top 3 YouTube candidates so user can inspect or override
        if not sp["is_playlist"] and sp["entries"]:
            first = sp["entries"][0]
            try:
                search_res = resolve_music_query(
                    first["search_query"],
                    max_results=3,
                    progress_cb=progress_cb,
                )
                for cand in search_res.get("entries", []):
                    cand["spotify_matched_from"] = first["title"]
                if search_res.get("entries"):
                    return {
                        "platform": "spotify",
                        "is_playlist": False,
                        "matched_label": f"Spotify: {first['search_query']} (จับคู่เวอร์ชันเต็มจาก YouTube)",
                        "entries": search_res["entries"],
                    }
            except Exception:
                pass
        return sp

    target = q if kind != "search" else f"ytsearch{max(1, min(15, max_results))}:{q}"
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist" if kind != "tiktok" else False,
        "ignoreerrors": True,
        "noplaylist": False,
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(target, download=False)
    except Exception as exc:
        raise RuntimeError(_human_error_if_gated(str(exc))) from exc

    if not info:
        raise RuntimeError("ไม่พบข้อมูลเพลงจากลิงก์หรือคำค้นหานี้")

    raw_entries = info.get("entries") if "entries" in info else [info]
    entries: list[dict[str, Any]] = []
    for item in (raw_entries or [])[:25]:
        if not item:
            continue
        item_url = item.get("webpage_url") or item.get("url") or q
        if isinstance(item_url, str) and item_url.startswith("/") and kind == "youtube":
            item_url = "https://www.youtube.com" + item_url
        elif isinstance(item_url, str) and not item_url.startswith("http") and item.get("id"):
            item_url = f"https://www.youtube.com/watch?v={item['id']}"

        title = str(item.get("title") or "Untitled Track").strip()
        artist = str(item.get("uploader") or item.get("artist") or item.get("channel") or "").strip()
        entries.append(
            {
                "id": str(item.get("id") or uuid.uuid4().hex[:10]),
                "title": title,
                "artist": artist,
                "duration": round(float(item.get("duration") or 0), 2),
                "thumbnail": str(item.get("thumbnail") or ""),
                "source_platform": kind if kind != "search" else "youtube",
                "source_url": str(item_url),
                "download_target": str(item_url),
            }
        )

    if not entries:
        raise RuntimeError(_human_error_if_gated("ไม่พบแทร็กเสียงที่ใช้งานได้ในลิงก์นี้"))

    if progress_cb:
        progress_cb(100, "resolve", f"พบทั้งหมด {len(entries)} รายการ")

    return {
        "platform": kind,
        "is_playlist": "entries" in info and len(entries) > 1 and kind != "search",
        "playlist_title": str(info.get("title") or ""),
        "entries": entries,
    }


def _library_json_path(music_dir: Path) -> Path:
    return music_dir / LIBRARY_FILE_NAME


def _resolve_record_path(music_dir: Path, raw: Any) -> Path:
    """Resolve a stored library path. Relative paths live inside the music folder."""
    path = Path(str(raw or ""))
    return path if path.is_absolute() else music_dir / path


def _read_library_records(music_dir: Path) -> list[dict[str, Any]]:
    meta_path = _library_json_path(music_dir)
    if not meta_path.exists():
        return []
    try:
        raw = json.loads(meta_path.read_text(encoding="utf-8-sig"))
        if isinstance(raw, list):
            return raw
    except Exception:
        pass
    return []


def _write_library_records(music_dir: Path, records: list[dict[str, Any]]) -> None:
    music_dir.mkdir(parents=True, exist_ok=True)
    _library_json_path(music_dir).write_text(
        json.dumps(records, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def scan_music_library(music_dir: str | Path | None = None) -> dict[str, Any]:
    """Return synced Music Library combining tracked metadata + any audio files placed in folder."""
    root = Path(music_dir) if music_dir else DEFAULT_MUSIC_DIR
    root.mkdir(parents=True, exist_ok=True)

    records = _read_library_records(root)
    valid_records: list[dict[str, Any]] = []
    known_paths: set[str] = set()

    for rec in records:
        fp = _resolve_record_path(root, rec.get("file_path"))
        if fp.exists() and fp.is_file():
            known_paths.add(str(fp.resolve()).lower())
            inst_p = str(rec.get("instrumental_path") or "")
            if inst_p and not _resolve_record_path(root, inst_p).exists():
                rec["instrumental_path"] = ""
            valid_records.append(rec)

    # Auto-register any standalone audio files dropped directly into music/
    for f in sorted(root.iterdir()):
        if not f.is_file() or f.suffix.lower() not in AUDIO_EXTS:
            continue
        if f.stem.endswith("_instrumental"):
            continue
        norm = str(f.resolve()).lower()
        if norm in known_paths:
            continue
        dur = 0.0
        try:
            dur = round(float(probe_media(f).get("duration") or 0.0), 2)
        except Exception:
            pass
        inst_candidate = f.with_name(f"{f.stem}_instrumental.wav")
        valid_records.append(
            {
                "id": uuid.uuid4().hex[:12],
                "title": f.stem,
                "artist": "Local File",
                "vibe_tag": "",
                "source_platform": "local",
                "source_url": "",
                "file_path": str(f.resolve()),
                "instrumental_path": str(inst_candidate.resolve()) if inst_candidate.exists() else "",
                "duration": dur,
                "format": f.suffix.lstrip(".").lower(),
                "added_at": int(f.stat().st_mtime),
                "favorite": False,
            }
        )

    valid_records.sort(key=lambda r: (not bool(r.get("favorite")), -int(r.get("added_at") or 0)))
    _write_library_records(root, valid_records)
    return {
        "music_dir": str(root.resolve()),
        "count": len(valid_records),
        "items": valid_records,
    }


def update_music_library_item(
    music_dir: str | Path | None,
    item_id: str,
    *,
    toggle_favorite: bool = False,
    vibe_tag: str | None = None,
    delete_item: bool = False,
) -> dict[str, Any]:
    """Toggle Favorite star, set vibe tag, or remove item from Music Library."""
    root = Path(music_dir) if music_dir else DEFAULT_MUSIC_DIR
    lib = scan_music_library(root)
    items = lib["items"]
    next_items: list[dict[str, Any]] = []

    for rec in items:
        if rec.get("id") != item_id:
            next_items.append(rec)
            continue
        if delete_item:
            for key in ("file_path", "instrumental_path"):
                p_str = str(rec.get(key) or "")
                target_path = _resolve_record_path(root, p_str)
                if p_str and target_path.exists():
                    try:
                        target_path.unlink()
                    except OSError:
                        pass
            continue
        if toggle_favorite:
            rec["favorite"] = not bool(rec.get("favorite"))
        if vibe_tag is not None:
            rec["vibe_tag"] = vibe_tag.strip()
        next_items.append(rec)

    _write_library_records(root, next_items)
    return scan_music_library(root)


def _transcode_audio_with_ffmpeg(
    src_path: Path,
    out_path: Path,
    fmt: str = "wav",
    start_sec: float | None = None,
    end_sec: float | None = None,
) -> Path:
    ffmpeg = find_binary("ffmpeg")
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    if start_sec is not None and start_sec > 0:
        cmd.extend(["-ss", f"{start_sec:.3f}"])
    cmd.extend(["-i", str(src_path)])
    if end_sec is not None and end_sec > (start_sec or 0.0):
        dur = end_sec - float(start_sec or 0.0)
        cmd.extend(["-t", f"{dur:.3f}"])

    cmd.extend(["-vn", "-ar", "48000", "-ac", "2"])
    if fmt.lower() == "mp3":
        cmd.extend(["-c:a", "libmp3lame", "-b:a", "320k"])
    else:
        cmd.extend(["-c:a", "pcm_s16le"])
    cmd.append(str(out_path))
    subprocess.run(cmd, check=True)
    return out_path


def _unique_output_path(music_dir: Path, base_stem: str, ext: str) -> Path:
    candidate = music_dir / f"{base_stem}.{ext}"
    if not candidate.exists():
        return candidate
    suffix = uuid.uuid4().hex[:5]
    return music_dir / f"{base_stem}_{suffix}.{ext}"


def download_music_track(
    target: str,
    music_dir: str | Path | None = None,
    *,
    fmt: str = "wav",
    start_sec: float | None = None,
    end_sec: float | None = None,
    title: str | None = None,
    artist: str | None = None,
    vibe_tag: str = "",
    source_platform: str = "youtube",
    instrumental: bool = False,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Download audio from URL/ytsearch via yt-dlp + FFmpeg, optionally trim and isolate instrumental."""
    import yt_dlp

    out_dir = Path(music_dir) if music_dir else DEFAULT_MUSIC_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    norm_fmt = "mp3" if str(fmt).lower() == "mp3" else "wav"

    # Make sure ffprobe/ffmpeg are resolvable before downloading
    find_binary("ffmpeg")

    if progress_cb:
        progress_cb(6, "download", "กำลังเชื่อมต่อและดาวน์โหลดเสียงต้นฉบับ...")

    def _ydl_hook(d: dict[str, Any]) -> None:
        if not progress_cb:
            return
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total > 0:
                pct = 8 + int(min(50, (done / total) * 50))
                progress_cb(pct, "download", f"กำลังโหลดไฟล์เพลง ({int((done / total) * 100)}%)...")

    with tempfile.TemporaryDirectory(prefix="qorex_dl_") as tmp:
        tmp_dir = Path(tmp)
        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "format": "bestaudio/best",
            "outtmpl": str(tmp_dir / "raw_%(id)s.%(ext)s"),
            "ffmpeg_location": str(BIN_DIR),
            "noplaylist": True,
            "progress_hooks": [_ydl_hook],
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(target, download=True)
        except Exception as exc:
            raise RuntimeError(_human_error_if_gated(str(exc))) from exc

        if info and "entries" in info:
            entries = [e for e in (info.get("entries") or []) if e]
            info = entries[0] if entries else None
        if not info:
            raise RuntimeError("ดาวน์โหลดไม่สำเร็จ: ไม่พบสตรีมเสียงที่ใช้งานได้")

        downloaded_files = [f for f in tmp_dir.iterdir() if f.is_file()]
        if not downloaded_files:
            raise RuntimeError("ไม่พบไฟล์เสียงที่โหลดลงมาชั่วคราว")
        raw_file = downloaded_files[0]

        resolved_title = sanitize_filename(title or str(info.get("title") or "QoreX Music"))
        resolved_artist = str(artist or info.get("uploader") or info.get("artist") or "").strip()

        out_path = _unique_output_path(out_dir, resolved_title, norm_fmt)
        if progress_cb:
            progress_cb(62, "encode", f"กำลังแปลง/Trim เป็น {norm_fmt.upper()} 48kHz Stereo...")

        _transcode_audio_with_ffmpeg(
            raw_file,
            out_path,
            fmt=norm_fmt,
            start_sec=start_sec,
            end_sec=end_sec,
        )

    duration = 0.0
    try:
        duration = round(float(probe_media(out_path).get("duration") or 0.0), 2)
    except Exception:
        pass

    inst_path_str = ""
    if instrumental:
        inst_wav = out_path.with_name(f"{out_path.stem}_instrumental.wav")
        if progress_cb:
            progress_cb(74, "demucs", "กำลังแยกเฉพาะดนตรีไร้เสียงร้อง (Demucs GPU)...")
        separate_instrumental_stereo_demucs(out_path, inst_wav, progress_cb=progress_cb)
        inst_path_str = str(inst_wav.resolve())

    record = {
        "id": uuid.uuid4().hex[:12],
        "title": resolved_title,
        "artist": resolved_artist,
        "vibe_tag": vibe_tag.strip(),
        "source_platform": source_platform,
        "source_url": str(info.get("webpage_url") or target),
        "file_path": str(out_path.resolve()),
        "instrumental_path": inst_path_str,
        "duration": duration,
        "format": norm_fmt,
        "trimmed_range": [start_sec or 0.0, end_sec] if (start_sec or end_sec) else None,
        "added_at": int(time.time()),
        "favorite": False,
    }
    records = _read_library_records(out_dir)
    records.insert(0, record)
    _write_library_records(out_dir, records)

    if progress_cb:
        progress_cb(100, "done", f"โหลด '{resolved_title}' เข้าคลังเพลงแล้ว")

    return {"item": record, "library": scan_music_library(out_dir)}


def create_instrumental_for_track(
    input_path: str | Path,
    music_dir: str | Path | None = None,
    *,
    item_id: str | None = None,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Generate a 48kHz Stereo No-Vocals instrumental version of an existing library track."""
    src = Path(input_path)
    if not src.exists():
        raise FileNotFoundError(f"ไม่พบไฟล์เพลง: {src}")

    out_dir = Path(music_dir) if music_dir else src.parent
    inst_out = src.with_name(f"{src.stem}_instrumental.wav")
    separate_instrumental_stereo_demucs(src, inst_out, progress_cb=progress_cb)

    records = _read_library_records(out_dir)
    updated_item: dict[str, Any] | None = None
    src_resolved = str(src.resolve()).lower()
    for rec in records:
        rec_path = str(_resolve_record_path(out_dir, rec.get("file_path")).resolve()).lower() if rec.get("file_path") else ""
        if (item_id and rec.get("id") == item_id) or (rec_path == src_resolved):
            rec["instrumental_path"] = str(inst_out.resolve())
            updated_item = rec
            break

    if updated_item:
        _write_library_records(out_dir, records)

    if progress_cb:
        progress_cb(100, "done", f"สร้างเวอร์ชัน Instrumental เสร็จแล้ว: {inst_out.name}")

    return {
        "instrumental_path": str(inst_out.resolve()),
        "item": updated_item,
        "library": scan_music_library(out_dir),
    }
