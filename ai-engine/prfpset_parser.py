"""Parser & Fast Cached Indexer for Adobe Premiere Pro .prfpset XML Effect Preset Packs."""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from cache_utils import DEFAULT_CACHE_DIR, compute_fast_media_fingerprint


PREMIERE_TICKS_PER_SEC = 254016000000.0

# Effects built into Adobe Premiere Pro (no third-party plugin required)
BUILTIN_PREFIXES = ("AE.ADBE ", "PR.ADBE ", "Internal ")
BUILTIN_AUDIO_GUIDS = {
    "164b4e8a-7105-406b-b23b-1ef2cc4d8957",  # Pitch Shifter
    "2da3e2bc-5005-481c-bbeb-7689d3169edf",  # Single-band Compressor
    "aeb0b5ea-5024-4f02-8097-81f8fd7aba92",  # DeReverb
}


def _detect_plugin_dependency(match_name: str, display_name: str) -> str | None:
    if not match_name:
        return None
    if match_name.startswith(BUILTIN_PREFIXES) or match_name in BUILTIN_AUDIO_GUIDS:
        return None
    if match_name.startswith("AE.S_"):
        return "Sapphire"
    if match_name.startswith("AE.BCC"):
        return "Boris BCC"
    if match_name.startswith("AE.Twixtor"):
        return "Twixtor"
    if match_name.startswith("AE.Universe_"):
        return "Red Giant Universe"
    if match_name.startswith("AE.Mettle "):
        return None  # VR effects included in Premiere Pro
    return display_name or match_name


def _parse_scalar_or_point(raw_val: str, is_point: bool) -> Any:
    s = raw_val.strip()
    if is_point:
        parts = s.split(":")
        if len(parts) >= 2:
            try:
                return [round(float(parts[0]), 6), round(float(parts[1]), 6)]
            except ValueError:
                pass
        return [0.5, 0.5]

    low = s.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    try:
        return round(float(s), 6)
    except ValueError:
        return s


def _parse_param_element(param_el: ET.Element, anchor_in: int, anchor_out: int) -> dict[str, Any]:
    tag = param_el.tag
    is_point = tag == "PointComponentParam"
    name = (param_el.findtext("Name") or "").strip()
    param_id = (param_el.findtext("ParameterID") or "").strip()
    is_time_varying = (param_el.findtext("IsTimeVarying") or "").strip().lower() == "true"

    default_val: Any = None
    start_kf = (param_el.findtext("StartKeyframe") or "").strip()
    if start_kf:
        parts = start_kf.split(",")
        if len(parts) >= 2:
            default_val = _parse_scalar_or_point(parts[1], is_point)

    if default_val is None:
        cur_val = (param_el.findtext("CurrentValue") or "").strip()
        if cur_val:
            if is_point and "," in cur_val and ":" not in cur_val:
                xy = cur_val.split(",")
                default_val = _parse_scalar_or_point(f"{xy[0]}:{xy[1]}", True)
            else:
                default_val = _parse_scalar_or_point(cur_val, is_point)

    keyframes: list[dict[str, Any]] = []
    raw_kfs = (param_el.findtext("Keyframes") or "").strip()
    if raw_kfs:
        for entry in raw_kfs.split(";"):
            entry = entry.strip()
            if not entry:
                continue
            cols = entry.split(",")
            if len(cols) < 2:
                continue
            try:
                tick = int(float(cols[0]))
            except ValueError:
                continue
            val = _parse_scalar_or_point(cols[1], is_point)
            interp = 0
            if len(cols) >= 3:
                try:
                    interp = int(cols[2])
                except ValueError:
                    interp = 0
            keyframes.append(
                {
                    "time_from_in": round((tick - anchor_in) / PREMIERE_TICKS_PER_SEC, 5),
                    "time_from_out": round((tick - anchor_out) / PREMIERE_TICKS_PER_SEC, 5),
                    "value": val,
                    "interp": interp,
                }
            )

    return {
        "name": name,
        "parameter_id": param_id,
        "is_point": is_point,
        "is_time_varying": is_time_varying or len(keyframes) > 0,
        "default_value": default_val,
        "keyframes": keyframes,
    }


def parse_prfpset_file(prfpset_path: str | Path, cache_dir: Path | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Parse a Premiere Pro .prfpset file into a lightweight catalog + full detail dict (cached)."""
    p = Path(prfpset_path)
    if not p.exists():
        raise FileNotFoundError(f".prfpset file not found: {p}")

    c_dir = cache_dir or DEFAULT_CACHE_DIR
    fp = compute_fast_media_fingerprint(p)
    idx_cache = c_dir / f"prfpset_index_{fp}.json"
    det_cache = c_dir / f"prfpset_details_{fp}.json"

    if idx_cache.exists() and det_cache.exists():
        try:
            return (
                json.loads(idx_cache.read_text(encoding="utf-8-sig")),
                json.loads(det_cache.read_text(encoding="utf-8-sig")),
            )
        except Exception:
            pass

    tree = ET.parse(p)
    root = tree.getroot()
    by_id: dict[str, ET.Element] = {
        el.attrib["ObjectID"]: el for el in root if "ObjectID" in el.attrib
    }

    def _get_name(el: ET.Element) -> str:
        for n in el.iter("Name"):
            if n.text and n.text.strip():
                return n.text.strip()
        return ""

    presets_index: list[dict[str, Any]] = []
    presets_details: dict[str, Any] = {}
    categories_seen: dict[str, int] = {}

    def _extract_preset_detail(preset_item: ET.Element, preset_id: str, name: str, cat_path: str) -> None:
        fp_refs = [ref.attrib.get("ObjectRef") for ref in preset_item.findall(".//FilterPresets/FilterPreset")]
        components: list[dict[str, Any]] = []
        plugins_needed: set[str] = set()
        effect_names: list[str] = []
        media_kind = "video"
        anchor_type = "in"
        max_dur = 0.0

        for fref in fp_refs:
            if not fref or fref not in by_id:
                continue
            fp_el = by_id[fref]
            match_name = (fp_el.findtext("FilterMatchName") or "").strip()
            p_type = (fp_el.findtext("Type") or "1").strip()
            if p_type == "2":
                anchor_type = "out"

            try:
                anchor_in = int(float(fp_el.findtext("AnchorInPoint") or "0"))
            except ValueError:
                anchor_in = 0
            try:
                anchor_out = int(float(fp_el.findtext("AnchorOutPoint") or "0"))
            except ValueError:
                anchor_out = anchor_in

            dur_s = max(0.0, (anchor_out - anchor_in) / PREMIERE_TICKS_PER_SEC)
            if dur_s > max_dur:
                max_dur = dur_s

            comp_ref_el = fp_el.find("Component")
            if comp_ref_el is None or "ObjectRef" not in comp_ref_el.attrib:
                continue
            comp_el = by_id.get(comp_ref_el.attrib["ObjectRef"])
            if comp_el is None:
                continue

            if "Audio" in comp_el.tag or match_name.startswith("Internal ") or match_name in BUILTIN_AUDIO_GUIDS:
                media_kind = "audio"

            display_name = (comp_el.findtext(".//DisplayName") or "").strip() or match_name
            bypass = (comp_el.findtext(".//Bypass") or "").strip().lower() == "true"
            if bypass:
                continue

            dep = _detect_plugin_dependency(match_name, display_name)
            if dep:
                plugins_needed.add(dep)
            effect_names.append(display_name)

            params_out: list[dict[str, Any]] = []
            for p_ref in comp_el.findall(".//Params/Param"):
                p_oid = p_ref.attrib.get("ObjectRef")
                if not p_oid or p_oid not in by_id:
                    continue
                p_el = by_id[p_oid]
                p_parsed = _parse_param_element(p_el, anchor_in, anchor_out)
                # Keep parameters that either animate or differ from default
                if p_parsed["name"]:
                    params_out.append(p_parsed)

            # Re-normalize earliest keyframe if AnchorInPoint was 0 or mismatched
            all_t_in = [kf["time_from_in"] for prm in params_out for kf in prm["keyframes"]]
            min_t = min(all_t_in) if all_t_in else 0.0
            if min_t < -0.001 or min_t > 5.0:
                for prm in params_out:
                    for kf in prm["keyframes"]:
                        kf["time_from_in"] = round(kf["time_from_in"] - min_t, 5)

            components.append(
                {
                    "matchName": match_name,
                    "displayName": display_name,
                    "mediaKind": "audio" if ("Audio" in comp_el.tag or match_name.startswith("Internal ") or match_name in BUILTIN_AUDIO_GUIDS) else "video",
                    "anchorType": "out" if p_type == "2" else "in",
                    "params": params_out,
                }
            )

        if not components:
            return

        top_cat = cat_path.split(" / ")[0] if cat_path else "General"
        categories_seen[top_cat] = categories_seen.get(top_cat, 0) + 1

        summary = {
            "id": preset_id,
            "file": str(p.resolve()),
            "pack_name": p.stem,
            "category": top_cat,
            "full_path": cat_path,
            "name": name,
            "media_kind": media_kind,
            "anchor_type": anchor_type,
            "duration_sec": round(min(30.0, max_dur), 3),
            "effect_names": list(dict.fromkeys(effect_names)),
            "third_party_plugins": sorted(plugins_needed),
            "uses_sapphire": "Sapphire" in plugins_needed,
            "is_builtin_only": len(plugins_needed) == 0,
        }
        presets_index.append(summary)
        presets_details[preset_id] = {
            **summary,
            "components": components,
        }

    def _walk(obj_id: str, trail: list[str]) -> None:
        el = by_id.get(obj_id)
        if el is None:
            return
        tag = el.tag
        name = _get_name(el)

        if tag == "BinTreeItem":
            next_trail = trail
            # Skip generic root wrappers ("Root", "Presets", top pack wrapper) so category starts cleanly
            if name and name not in ("Root", "Presets") and not (len(trail) == 0 and "PRESET" in name.upper()):
                next_trail = trail + [name]
            for ch in el.findall("./Items/Item"):
                ref = ch.attrib.get("ObjectRef")
                if ref:
                    _walk(ref, next_trail)
        elif tag == "TreeItem":
            data_el = el.find("./TreeItemBase/Data")
            if data_el is not None and "ObjectRef" in data_el.attrib:
                target_el = by_id.get(data_el.attrib["ObjectRef"])
                if target_el is not None and target_el.tag == "FilterPresetItem":
                    cat_str = " / ".join(trail) if trail else p.stem
                    oid = target_el.attrib.get("ObjectID", str(len(presets_index)))
                    preset_id = f"{p.stem}::{oid}"
                    _extract_preset_detail(target_el, preset_id, name or f"Preset {oid}", cat_str)
        elif tag == "FilterPresetItem":
            cat_str = " / ".join(trail) if trail else p.stem
            oid = el.attrib.get("ObjectID", str(len(presets_index)))
            preset_id = f"{p.stem}::{oid}"
            _extract_preset_detail(el, preset_id, name or f"Preset {oid}", cat_str)

    root_bin = root.find(".//RootBin")
    if root_bin is not None and "ObjectRef" in root_bin.attrib:
        _walk(root_bin.attrib["ObjectRef"], [])

    index_payload = {
        "file": str(p.resolve()),
        "pack_name": p.stem,
        "preset_count": len(presets_index),
        "categories": [{"name": k, "count": v} for k, v in categories_seen.items()],
        "presets": presets_index,
    }
    detail_payload = {
        "file": str(p.resolve()),
        "presets": presets_details,
    }

    c_dir.mkdir(parents=True, exist_ok=True)
    idx_cache.write_text(json.dumps(index_payload, ensure_ascii=False), encoding="utf-8")
    det_cache.write_text(json.dumps(detail_payload, ensure_ascii=False), encoding="utf-8")
    return index_payload, detail_payload


def scan_prfpset_directory(presets_dir: str | Path, cache_dir: Path | None = None) -> dict[str, Any]:
    """Discover and index every .prfpset pack inside presets/."""
    p_dir = Path(presets_dir)
    if not p_dir.exists():
        return {"packs": [], "presets": [], "total_presets": 0}

    packs = []
    all_presets = []
    for f in sorted(p_dir.glob("*.prfpset")):
        idx_payload, _ = parse_prfpset_file(f, cache_dir=cache_dir)
        packs.append(
            {
                "pack_name": idx_payload["pack_name"],
                "file": idx_payload["file"],
                "preset_count": idx_payload["preset_count"],
                "categories": idx_payload["categories"],
            }
        )
        all_presets.extend(idx_payload["presets"])

    return {
        "pack_count": len(packs),
        "total_presets": len(all_presets),
        "packs": packs,
        "presets": all_presets,
    }


def get_prfpset_detail(prfpset_path: str | Path, preset_id: str, cache_dir: Path | None = None) -> dict[str, Any]:
    """Retrieve full component + keyframe payload for one preset ID."""
    _, details = parse_prfpset_file(prfpset_path, cache_dir=cache_dir)
    item = details.get("presets", {}).get(preset_id)
    if item is None:
        raise KeyError(f"Preset '{preset_id}' not found inside {prfpset_path}")
    return item
