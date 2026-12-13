"""Visual Symbol / Kill-Icon AI Scanner (Hybrid Edge + Luminance + GPU Matching + Negative Filter)."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np

from audio_utils import extract_audio_wav, find_binary, read_wav_mono
from video_fast_reader import (
    configure_low_impact_runtime,
    iter_sampled_frames,
    normalize_crop_box,
    probe_video_geometry,
    windows_low_impact_flags,
)

ProgressCallback = Callable[[int, str, str], None]
_CLAHE = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(4, 4))


@dataclass
class SymbolTemplate:
    template_id: str
    name: str
    gray: np.ndarray
    edge: np.ndarray
    gx: np.ndarray
    gy: np.ndarray
    fg_mask: np.ndarray
    hsv_bgr: np.ndarray
    mean_sat: float
    core_rect: tuple[int, int, int, int] | None = None  # (x, y, w, h) clean inner icon core
    core_gray: np.ndarray | None = None
    core_edge: np.ndarray | None = None
    core_gx: np.ndarray | None = None
    core_gy: np.ndarray | None = None
    core_mask: np.ndarray | None = None
    sil_core: np.ndarray | None = None  # 28x28 blurred silhouette for x1/x2/x3 variant resilience
    sil_base_w: int = 0
    roi_norm: tuple[float, float, float, float] | None = None  # (x, y, w, h)
    source_width: int = 0
    source_height: int = 0
    _scaled_cache: dict[float, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] | None = None
    _core_scaled_cache: dict[float, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] | None = None

    def get_scaled(self, sc: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Return cached resized (gray, edge, gx, gy, fg_mask) for scale `sc`."""
        if sc == 1.0:
            return self.gray, self.edge, self.gx, self.gy, self.fg_mask
        if self._scaled_cache is None:
            self._scaled_cache = {}
        cached = self._scaled_cache.get(sc)
        if cached is not None:
            return cached
        th0, tw0 = self.gray.shape[:2]
        tw = max(8, int(round(tw0 * sc)))
        th = max(8, int(round(th0 * sc)))
        t_g = cv2.resize(self.gray, (tw, th), interpolation=cv2.INTER_AREA)
        t_e = cv2.resize(self.edge, (tw, th), interpolation=cv2.INTER_AREA)
        t_gx = cv2.resize(self.gx, (tw, th), interpolation=cv2.INTER_AREA)
        t_gy = cv2.resize(self.gy, (tw, th), interpolation=cv2.INTER_AREA)
        t_m = cv2.resize(self.fg_mask, (tw, th), interpolation=cv2.INTER_AREA)
        self._scaled_cache[sc] = (t_g, t_e, t_gx, t_gy, t_m)
        return t_g, t_e, t_gx, t_gy, t_m

    def get_core_scaled(self, sc: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
        """Return cached resized inner-core (gray, edge, gx, gy, mask) immune to outer bg & changing text."""
        if self.core_gray is None or self.core_edge is None or self.core_gx is None or self.core_gy is None or self.core_mask is None:
            return None
        if sc == 1.0:
            return self.core_gray, self.core_edge, self.core_gx, self.core_gy, self.core_mask
        if self._core_scaled_cache is None:
            self._core_scaled_cache = {}
        cached = self._core_scaled_cache.get(sc)
        if cached is not None:
            return cached
        th0, tw0 = self.core_gray.shape[:2]
        tw = max(8, int(round(tw0 * sc)))
        th = max(8, int(round(th0 * sc)))
        c_g = cv2.resize(self.core_gray, (tw, th), interpolation=cv2.INTER_AREA)
        c_e = cv2.resize(self.core_edge, (tw, th), interpolation=cv2.INTER_AREA)
        c_gx = cv2.resize(self.core_gx, (tw, th), interpolation=cv2.INTER_AREA)
        c_gy = cv2.resize(self.core_gy, (tw, th), interpolation=cv2.INTER_AREA)
        c_m = cv2.resize(self.core_mask, (tw, th), interpolation=cv2.INTER_AREA)
        self._core_scaled_cache[sc] = (c_g, c_e, c_gx, c_gy, c_m)
        return c_g, c_e, c_gx, c_gy, c_m


def _prepare_features(bgr_or_gray: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Build noise-smoothed luminance, Sobel edge magnitude, and signed Gx/Gy gradient maps."""
    if bgr_or_gray.ndim == 3:
        if bgr_or_gray.shape[2] == 4:
            gray = cv2.cvtColor(bgr_or_gray, cv2.COLOR_BGRA2GRAY)
        else:
            gray = cv2.cvtColor(bgr_or_gray, cv2.COLOR_BGR2GRAY)
    else:
        gray = bgr_or_gray

    smooth = cv2.GaussianBlur(gray, (3, 3), 0)
    norm_gray = smooth.astype(np.float32) / 255.0

    gx = cv2.Sobel(norm_gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(norm_gray, cv2.CV_32F, 0, 1, ksize=3)
    edge = np.sqrt(gx * gx + gy * gy)
    e_max = float(np.max(edge))
    if e_max > 1e-6:
        edge = edge / e_max
        gx = gx / e_max
        gy = gy / e_max
    return norm_gray, edge.astype(np.float32), gx.astype(np.float32), gy.astype(np.float32)


def _build_foreground_mask(bgr: np.ndarray, edge: np.ndarray, alpha: np.ndarray | None) -> np.ndarray:
    """Create Gaussian-tapered center + stroke foreground mask that suppresses outer bg bleed & bottom text."""
    h, w = edge.shape[:2]
    if alpha is not None and float(np.mean(alpha < 200)) > 0.12:
        fg = (alpha > 40).astype(np.float32)
    else:
        yy, xx = np.ogrid[:h, :w]
        cy, cx = (h - 1) * 0.46, (w - 1) * 0.5
        rx = max(1.0, w * 0.40)
        ry = max(1.0, h * 0.40)
        # Smooth Gaussian spatial prior drops outer 15-20% border (where bg clothes/text live) cleanly
        spatial = np.exp(-0.5 * (((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2)).astype(np.float32)
        edge_bin = (edge > 0.14).astype(np.uint8)
        edge_dil = cv2.dilate(edge_bin, np.ones((3, 3), dtype=np.uint8), iterations=1).astype(np.float32)
        fg = np.clip(spatial * (0.28 + 0.72 * edge_dil), 0.01, 1.0)
    return fg.astype(np.float32)


def _extract_inner_core(
    gray: np.ndarray,
    edge: np.ndarray,
    gx: np.ndarray,
    gy: np.ndarray,
) -> tuple[tuple[int, int, int, int] | None, np.ndarray | None, np.ndarray | None, np.ndarray | None, np.ndarray | None, np.ndarray | None]:
    """Extract clean central icon core (~58% size) around edge centroid, excluding outer bg & bottom streak text."""
    h, w = gray.shape[:2]
    if min(h, w) < 36:
        return None, None, None, None, None, None

    # Bias centroid slightly upward when template is tall (e.g. mascot + 'x1 FIRSTBLOOD' text below)
    y_bias = 0.43 if h > w * 1.05 else 0.48
    cw = max(20, int(round(w * 0.60)))
    ch = max(20, int(round(h * (0.54 if h > w * 1.05 else 0.60))))
    cx = int(round(w * 0.50))
    cy = int(round(h * y_bias))

    x0 = max(0, min(w - cw, cx - cw // 2))
    y0 = max(0, min(h - ch, cy - ch // 2))
    c_gray = gray[y0 : y0 + ch, x0 : x0 + cw]
    c_edge = edge[y0 : y0 + ch, x0 : x0 + cw]
    c_gx = gx[y0 : y0 + ch, x0 : x0 + cw]
    c_gy = gy[y0 : y0 + ch, x0 : x0 + cw]

    if float(np.std(c_gray)) < 0.06 or float(np.std(c_edge)) < 0.04:
        return None, None, None, None, None, None

    yy, xx = np.ogrid[:ch, :cw]
    ccy, ccx = (ch - 1) * 0.5, (cw - 1) * 0.5
    ellip = (((xx - ccx) / max(1.0, cw * 0.52)) ** 2 + ((yy - ccy) / max(1.0, ch * 0.52)) ** 2) <= 1.0
    c_mask = np.clip(0.35 + 0.65 * ellip.astype(np.float32), 0.15, 1.0).astype(np.float32)
    return (x0, y0, cw, ch), c_gray, c_edge, c_gx, c_gy, c_mask


def load_symbol_template(item: dict[str, Any]) -> SymbolTemplate:
    """Load template PNG/JPG image and precompute full + inner-core luminance, edge, signed Gx/Gy & HSV."""
    path = Path(item["path"])
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise FileNotFoundError(f"Cannot load symbol image: {path}")

    alpha_ch = None
    if img.ndim == 3 and img.shape[2] == 4:
        alpha_ch = img[:, :, 3]
        alpha = alpha_ch[:, :, None].astype(np.float32) / 255.0
        rgb = img[:, :, :3].astype(np.float32)
        bg = np.full_like(rgb, 128.0)
        img = np.clip(rgb * alpha + bg * (1.0 - alpha), 0, 255).astype(np.uint8)
    elif img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)

    gray, edge, gx, gy = _prepare_features(img)
    fg_mask = _build_foreground_mask(img, edge, alpha_ch)
    core_rect, c_gray, c_edge, c_gx, c_gy, c_mask = _extract_inner_core(gray, edge, gx, gy)

    # Build 28x28 blurred silhouette of inner core so expression/streak variants (x1 -> x2 -> x3) still lock on!
    sil_src = c_gray if c_gray is not None else gray
    sil_core = None
    sil_base_w = 0
    if min(sil_src.shape[:2]) >= 24:
        sil_blur = cv2.GaussianBlur(sil_src, (9, 9), 0)
        sil_core = cv2.resize(sil_blur, (28, 28), interpolation=cv2.INTER_AREA).astype(np.float32)
        sil_base_w = int(sil_src.shape[1])

    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    if core_rect is not None:
        cx0, cy0, cw, ch = core_rect
        core_hsv = hsv[cy0 : cy0 + ch, cx0 : cx0 + cw]
        bright_px = core_hsv[:, :, 2] >= 45
        mean_sat = float(np.mean(core_hsv[:, :, 1][bright_px])) if np.any(bright_px) else 0.0
    else:
        bright_fg = (fg_mask > 0.3) & (hsv[:, :, 2] >= 45)
        mean_sat = float(np.mean(hsv[:, :, 1][bright_fg])) if np.any(bright_fg) else 0.0

    roi = None
    if item.get("roi_norm") and len(item["roi_norm"]) == 4:
        roi = tuple(float(v) for v in item["roi_norm"])

    return SymbolTemplate(
        template_id=str(item.get("id") or path.stem),
        name=str(item.get("name") or path.stem),
        gray=gray,
        edge=edge,
        gx=gx,
        gy=gy,
        fg_mask=fg_mask,
        hsv_bgr=hsv,
        mean_sat=mean_sat,
        core_rect=core_rect,
        core_gray=c_gray,
        core_edge=c_edge,
        core_gx=c_gx,
        core_gy=c_gy,
        core_mask=c_mask,
        sil_core=sil_core,
        sil_base_w=sil_base_w,
        roi_norm=roi,
        source_width=int(item.get("source_width") or 0),
        source_height=int(item.get("source_height") or 0),
    )


def _compute_hsv_color_similarity(frame_bgr: np.ndarray, box: tuple[int, int, int, int], tpl: SymbolTemplate) -> float:
    """Verify Hue/Saturation consistency on the inner icon core (ignoring outer background color)."""
    if tpl.mean_sat < 42.0:
        return 1.0  # Monochrome/white-black icons (e.g. orca/skull) rely on structure+luma without hue gating
    x, y, w, h = box
    patch = frame_bgr[y : y + h, x : x + w]
    if patch.size == 0:
        return 1.0
    p_hsv = cv2.cvtColor(cv2.resize(patch, (tpl.hsv_bgr.shape[1], tpl.hsv_bgr.shape[0])), cv2.COLOR_BGR2HSV)
    if tpl.core_rect is not None:
        cx0, cy0, cw, ch = tpl.core_rect
        t_sub = tpl.hsv_bgr[cy0 : cy0 + ch, cx0 : cx0 + cw]
        p_sub = p_hsv[cy0 : cy0 + ch, cx0 : cx0 + cw]
        h1 = cv2.calcHist([t_sub], [0, 1], None, [16, 8], [0, 180, 0, 256])
        h2 = cv2.calcHist([p_sub], [0, 1], None, [16, 8], [0, 180, 0, 256])
    else:
        mask = (tpl.fg_mask > 0.35).astype(np.uint8)
        h1 = cv2.calcHist([tpl.hsv_bgr], [0, 1], mask, [16, 8], [0, 180, 0, 256])
        h2 = cv2.calcHist([p_hsv], [0, 1], mask, [16, 8], [0, 180, 0, 256])
    cv2.normalize(h1, h1)
    cv2.normalize(h2, h2)
    sim = float(cv2.compareHist(h1, h2, cv2.HISTCMP_CORREL))
    return float(np.clip(0.62 + 0.38 * max(0.0, sim), 0.45, 1.0))


def _sanitize_corr_map(arr: np.ndarray) -> np.ndarray:
    """Zero out NaN/Inf and OpenCV masked-TM_CCOEFF_NORMED >1.005 flat-region blowups."""
    bad = (~np.isfinite(arr)) | (arr > 1.005) | (arr < -1.005)
    if np.any(bad):
        arr[bad] = 0.0
    return arr


def _score_4ch_template(
    f_g: np.ndarray,
    f_e: np.ndarray,
    f_gx: np.ndarray,
    f_gy: np.ndarray,
    t_g: np.ndarray,
    t_e: np.ndarray,
    t_gx: np.ndarray,
    t_gy: np.ndarray,
    _t_m: np.ndarray | None = None,
) -> tuple[float, tuple[int, int, int, int]]:
    """Ultra-fast Pure-FFT 4-channel correlation with co-located channel agreement gate."""
    th, tw = t_g.shape[:2]
    # Pure unmasked TM_CCOEFF_NORMED uses OpenCV FFT (50-100x faster than spatial masked loop)
    res_g = _sanitize_corr_map(cv2.matchTemplate(f_g, t_g, cv2.TM_CCOEFF_NORMED))
    res_e = _sanitize_corr_map(cv2.matchTemplate(f_e, t_e, cv2.TM_CCOEFF_NORMED))
    res_gx = _sanitize_corr_map(cv2.matchTemplate(f_gx, t_gx, cv2.TM_CCOEFF_NORMED))
    res_gy = _sanitize_corr_map(cv2.matchTemplate(f_gy, t_gy, cv2.TM_CCOEFF_NORMED))

    # Weighted 4-channel consensus at every (x, y)
    blended = 0.36 * res_g + 0.24 * res_e + 0.20 * res_gx + 0.20 * res_gy
    _min_v, max_v, _min_loc, max_loc = cv2.minMaxLoc(blended)
    mx, my = int(max_loc[0]), int(max_loc[1])

    # Co-located channel agreement check at peak (mx, my):
    # Real kills have Gray + Signed Gradient agreeing together; random edges fail Gx/Gy!
    g_at = float(max(0.0, res_g[my, mx]))
    e_at = float(max(0.0, res_e[my, mx]))
    gx_at = float(max(0.0, res_gx[my, mx]))
    gy_at = float(max(0.0, res_gy[my, mx]))
    grad_agree = 0.5 * (gx_at + gy_at)

    # Penalize false positives where signed gradient doesn't support the match
    if grad_agree < 0.30 or g_at < 0.30:
        score = max_v * 0.72
    else:
        # Reward strong multi-channel consensus (real icon lock)
        boost = min(0.14, max(0.0, (min(g_at, grad_agree) - 0.45) * 0.42))
        score = max_v + boost

    return float(max(0.0, min(1.0, score))), (mx, my, tw, th)


def _match_single_template(
    frame_gray: np.ndarray,
    frame_edge: np.ndarray,
    frame_gx: np.ndarray,
    frame_gy: np.ndarray,
    tpl: SymbolTemplate,
    scales: tuple[float, ...] = (0.84, 0.92, 1.0, 1.08, 1.16),
    fast_prescreen: bool = True,
    coarse_mode: bool = False,
) -> tuple[float, tuple[int, int, int, int]]:
    """Run dual-region (Full + Auto Inner-Core) Pure-FFT multi-scale 4-channel correlation."""
    fh, fw = frame_gray.shape[:2]
    th0, tw0 = tpl.gray.shape[:2]

    use_scales = scales
    if coarse_mode and len(scales) >= 5:
        mid = len(scales) // 2
        use_scales = (scales[max(0, mid - 1)], scales[mid], scales[min(len(scales) - 1, mid + 1)])

    valid_scales = [
        sc for sc in use_scales
        if 8 <= max(8, int(round(tw0 * sc))) < fw and 8 <= max(8, int(round(th0 * sc))) < fh
    ]
    if not valid_scales:
        return 0.0, (0, 0, min(tw0, fw), min(th0, fh))

    if fast_prescreen and len(valid_scales) >= 2 and min(tw0, th0) >= 16 and (fw * fh > 260000):
        mid_sc = valid_scales[len(valid_scales) // 2]
        t_g_m, t_e_m, _, _, _ = tpl.get_scaled(mid_sc)
        if float(np.std(t_e_m)) >= 1e-4:
            res_fast_e = cv2.matchTemplate(frame_edge, t_e_m, cv2.TM_CCOEFF_NORMED)
            np.nan_to_num(res_fast_e, copy=False, nan=0.0, posinf=0.0, neginf=0.0)
            _, max_e, _, loc_e = cv2.minMaxLoc(res_fast_e)
            if max_e < 0.12:
                res_fast_g = cv2.matchTemplate(frame_gray, t_g_m, cv2.TM_CCOEFF_NORMED)
                np.nan_to_num(res_fast_g, copy=False, nan=0.0, posinf=0.0, neginf=0.0)
                _, max_g, _, _ = cv2.minMaxLoc(res_fast_g)
                if max_g < 0.18:
                    quick = max(0.0, min(1.0, 0.36 * max_g + 0.64 * max_e))
                    return quick, (int(loc_e[0]), int(loc_e[1]), t_e_m.shape[1], t_e_m.shape[0])

    best_score = -1.0
    best_box = (0, 0, tw0, th0)
    has_core = tpl.core_gray is not None and tpl.core_rect is not None

    for sc in valid_scales:
        t_g, t_e, t_gx, t_gy, t_m = tpl.get_scaled(sc)
        if float(np.std(t_g)) < 1e-4 and float(np.std(t_e)) < 1e-4:
            continue

        # In coarse pass, Inner-Core FFT alone is 2-3x faster and catches every real icon;
        # Fine pass runs BOTH Full + Inner-Core across all 5 scales for maximum precision.
        if not (coarse_mode and has_core):
            score, cur_box = _score_4ch_template(frame_gray, frame_edge, frame_gx, frame_gy, t_g, t_e, t_gx, t_gy, t_m)
            if score > best_score:
                best_score = score
                best_box = cur_box

        # Inner-Core parallel match (fast, rock-solid FFT): immune to outer bg bleed & changing 'x1/x2/x3' streak text!
        core_pack = tpl.get_core_scaled(sc)
        if core_pack is not None and tpl.core_rect is not None:
            c_g, c_e, c_gx, c_gy, _c_m = core_pack
            ch, cw = c_g.shape[:2]
            if 8 <= cw < fw and 8 <= ch < fh:
                c_score, c_box = _score_4ch_template(frame_gray, frame_edge, frame_gx, frame_gy, c_g, c_e, c_gx, c_gy, None)
                adj_core = 0.98 * c_score
                if adj_core > best_score:
                    best_score = adj_core
                    ox_c = int(round(tpl.core_rect[0] * sc))
                    oy_c = int(round(tpl.core_rect[1] * sc))
                    fx = max(0, min(fw - t_g.shape[1], c_box[0] - ox_c))
                    fy = max(0, min(fh - t_g.shape[0], c_box[1] - oy_c))
                    best_box = (fx, fy, t_g.shape[1], t_g.shape[0])

    # Smart Silhouette Variant Fusion: check silhouette ONLY around the matched best_box (co-located!)
    # Catches expression/streak variants (x1 -> x2/x3) while rejecting unrelated blobs elsewhere in the ROI
    if tpl.sil_core is not None and tpl.sil_base_w > 0 and best_score >= 0.38 and best_score < 0.84:
        bx, by, bw, bh = best_box
        pad_x = max(8, int(round(bw * 0.15)))
        pad_y = max(8, int(round(bh * 0.15)))
        sx0 = max(0, bx - pad_x)
        sy0 = max(0, by - pad_y)
        sx1 = min(fw, bx + bw + pad_x)
        sy1 = min(fh, by + bh + pad_y)
        sub_patch = frame_gray[sy0:sy1, sx0:sx1]
        mid_sc = valid_scales[len(valid_scales) // 2]
        sil_scale = 28.0 / max(1.0, tpl.sil_base_w * mid_sc)
        rw_s = int(round(sub_patch.shape[1] * sil_scale))
        rh_s = int(round(sub_patch.shape[0] * sil_scale))
        if rw_s >= 28 and rh_s >= 28:
            f_blur = cv2.GaussianBlur(sub_patch, (9, 9), 0)
            f_sil = cv2.resize(f_blur, (rw_s, rh_s), interpolation=cv2.INTER_AREA)
            res_sil = _sanitize_corr_map(cv2.matchTemplate(f_sil, tpl.sil_core, cv2.TM_CCOEFF_NORMED))
            _, max_sil, _, _ = cv2.minMaxLoc(res_sil)
            if max_sil >= 0.72:
                variant_score = min(0.84, 0.38 * best_score + 0.62 * float(max_sil))
                if variant_score > best_score:
                    best_score = variant_score

    return max(0.0, best_score), best_box


def _compute_search_window(
    frame_w: int,
    frame_h: int,
    tpl: SymbolTemplate,
    region_lock: bool,
    margin_norm: float = 0.05,
) -> tuple[int, int, int, int]:
    """Return (x0, y0, x1, y1) search box around template ROI or full frame."""
    if not region_lock or tpl.roi_norm is None:
        return 0, 0, frame_w, frame_h

    rx, ry, rw, rh = tpl.roi_norm
    x0 = max(0, int((rx - margin_norm) * frame_w))
    y0 = max(0, int((ry - margin_norm) * frame_h))
    x1 = min(frame_w, int((rx + rw + margin_norm) * frame_w))
    y1 = min(frame_h, int((ry + rh + margin_norm) * frame_h))

    # Guarantee search box is larger than template
    th, tw = tpl.gray.shape[:2]
    if x1 - x0 < tw + 16:
        cx = (x0 + x1) // 2
        x0 = max(0, cx - tw)
        x1 = min(frame_w, cx + tw)
    if y1 - y0 < th + 16:
        cy = (y0 + y1) // 2
        y0 = max(0, cy - th)
        y1 = min(frame_h, cy + th)
    return x0, y0, x1, y1


def _scales_for_template(
    tpl: SymbolTemplate,
    frame_w: int,
    frame_h: int,
    downscale_factor: float = 1.0,
) -> tuple[float, ...]:
    """Build resolution-adaptive scale list handling 2K/1080p mismatches, downscale, and external PNGs."""
    if tpl.source_width > 0 and tpl.source_height > 0:
        ratio = max(0.18, min(4.0, frame_w / float(tpl.source_width)))
        if abs(ratio - 1.0) > 0.04:
            return tuple(round(ratio * k, 4) for k in (0.84, 0.92, 1.0, 1.08, 1.16))
        return (0.84, 0.92, 1.0, 1.08, 1.16)
    base = (0.25, 0.35, 0.5, 0.7, 0.94, 1.0, 1.06, 1.33) if tpl.roi_norm is None else (0.67, 0.75, 0.94, 1.0, 1.06, 1.33)
    if downscale_factor < 0.98 or downscale_factor > 1.02:
        return tuple(round(s * downscale_factor, 4) for s in base)
    return base


def _compute_union_roi(
    templates: list[SymbolTemplate],
    frame_w: int,
    frame_h: int,
) -> tuple[int, int, int, int] | None:
    """Compute union crop box (x, y, w, h) across all ROI-locked templates if <65% frame area."""
    boxes: list[tuple[int, int, int, int]] = []
    for tpl in templates:
        if tpl.roi_norm is None:
            return None
        boxes.append(_compute_search_window(frame_w, frame_h, tpl, region_lock=True))
    if not boxes:
        return None
    ux0 = min(b[0] for b in boxes)
    uy0 = min(b[1] for b in boxes)
    ux1 = max(b[2] for b in boxes)
    uy1 = max(b[3] for b in boxes)
    uw, uh = ux1 - ux0, uy1 - uy0
    if uw * uh > 0.65 * (frame_w * frame_h):
        return None
    return normalize_crop_box((ux0, uy0, uw, uh), frame_w, frame_h)


def score_frame_against_templates(
    frame_bgr: np.ndarray,
    templates: list[SymbolTemplate],
    negative_templates: list[SymbolTemplate] | None = None,
    region_lock: bool = True,
    *,
    frame_origin: tuple[int, int] = (0, 0),
    full_frame_size: tuple[int, int] | None = None,
    downscale_factor: float = 1.0,
    coarse_mode: bool = False,
) -> dict[str, Any]:
    """Evaluate one BGR frame (or pre-cropped ROI slice) using ROI-first feature extraction."""
    fh, fw = frame_bgr.shape[:2]
    ox, oy = int(frame_origin[0]), int(frame_origin[1])
    full_w, full_h = full_frame_size if full_frame_size is not None else (fw, fh)
    eff_w = max(1, int(round(full_w * downscale_factor)))
    eff_h = max(1, int(round(full_h * downscale_factor)))
    eff_ox = int(round(ox * downscale_factor))
    eff_oy = int(round(oy * downscale_factor))

    # Determine local windows inside frame_bgr FIRST so CLAHE+Sobel only run on the needed ROI pixels
    win_map: list[tuple[int, int, int, int]] = []
    for tpl in templates:
        wx0, wy0, wx1, wy1 = _compute_search_window(eff_w, eff_h, tpl, region_lock)
        lx0 = max(0, min(fw - 1, wx0 - eff_ox))
        ly0 = max(0, min(fh - 1, wy0 - eff_oy))
        lx1 = max(lx0 + 1, min(fw, wx1 - eff_ox))
        ly1 = max(ly0 + 1, min(fh, wy1 - eff_oy))
        win_map.append((lx0, ly0, lx1, ly1))

    ux0 = min(w[0] for w in win_map)
    uy0 = min(w[1] for w in win_map)
    ux1 = max(w[2] for w in win_map)
    uy1 = max(w[3] for w in win_map)
    shared_union = ((ux1 - ux0) * (uy1 - uy0) <= 0.65 * (fw * fh)) or (not region_lock)

    feat_union_g: np.ndarray | None = None
    feat_union_e: np.ndarray | None = None
    feat_union_gx: np.ndarray | None = None
    feat_union_gy: np.ndarray | None = None
    if shared_union:
        feat_union_g, feat_union_e, feat_union_gx, feat_union_gy = _prepare_features(frame_bgr[uy0:uy1, ux0:ux1])

    best_overall = 0.0
    best_tpl: SymbolTemplate | None = None
    best_box_full = (0, 0, 0, 0)
    per_template: list[dict[str, Any]] = []

    for tpl, (lx0, ly0, lx1, ly1) in zip(templates, win_map):
        if (
            shared_union
            and feat_union_g is not None
            and feat_union_e is not None
            and feat_union_gx is not None
            and feat_union_gy is not None
        ):
            fx0, fy0 = ux0, uy0
            sub_g = feat_union_g[ly0 - uy0 : ly1 - uy0, lx0 - ux0 : lx1 - ux0]
            sub_e = feat_union_e[ly0 - uy0 : ly1 - uy0, lx0 - ux0 : lx1 - ux0]
            sub_gx = feat_union_gx[ly0 - uy0 : ly1 - uy0, lx0 - ux0 : lx1 - ux0]
            sub_gy = feat_union_gy[ly0 - uy0 : ly1 - uy0, lx0 - ux0 : lx1 - ux0]
            feat_g, feat_e, feat_gx, feat_gy = feat_union_g, feat_union_e, feat_union_gx, feat_union_gy
        else:
            fx0, fy0 = lx0, ly0
            sub_g, sub_e, sub_gx, sub_gy = _prepare_features(frame_bgr[ly0:ly1, lx0:lx1])
            feat_g, feat_e, feat_gx, feat_gy = sub_g, sub_e, sub_gx, sub_gy

        scales = _scales_for_template(tpl, eff_w, eff_h, downscale_factor=downscale_factor)
        sc, local_box = _match_single_template(sub_g, sub_e, sub_gx, sub_gy, tpl, scales=scales, coarse_mode=coarse_mode)
        frame_box = (lx0 + local_box[0], ly0 + local_box[1], local_box[2], local_box[3])
        if sc >= 0.45:
            sc = sc * _compute_hsv_color_similarity(frame_bgr, frame_box, tpl)

        # Negative suppression inside extracted feature slice
        suppressed = False
        if negative_templates and sc >= 0.45:
            bx, by, bw, bh = frame_box
            pad = 8
            px0 = max(fx0, bx - pad)
            py0 = max(fy0, by - pad)
            px1 = min(fx0 + feat_g.shape[1], bx + bw + pad)
            py1 = min(fy0 + feat_g.shape[0], by + bh + pad)
            neg_sub_g = feat_g[py0 - fy0 : py1 - fy0, px0 - fx0 : px1 - fx0]
            neg_sub_e = feat_e[py0 - fy0 : py1 - fy0, px0 - fx0 : px1 - fx0]
            neg_sub_gx = feat_gx[py0 - fy0 : py1 - fy0, px0 - fx0 : px1 - fx0]
            neg_sub_gy = feat_gy[py0 - fy0 : py1 - fy0, px0 - fx0 : px1 - fx0]
            for neg in negative_templates:
                neg_scales = (round(downscale_factor, 4),) if downscale_factor != 1.0 else (1.0,)
                neg_sc, _ = _match_single_template(
                    neg_sub_g, neg_sub_e, neg_sub_gx, neg_sub_gy, neg, scales=neg_scales, fast_prescreen=False
                )
                if neg_sc >= 0.80:
                    suppressed = True
                    sc = sc * 0.35
                    break

        global_box = (
            int(round((eff_ox + frame_box[0]) / max(1e-4, downscale_factor))),
            int(round((eff_oy + frame_box[1]) / max(1e-4, downscale_factor))),
            int(round(frame_box[2] / max(1e-4, downscale_factor))),
            int(round(frame_box[3] / max(1e-4, downscale_factor))),
        )
        pct = round(sc * 100.0, 1)
        per_template.append(
            {
                "id": tpl.template_id,
                "name": tpl.name,
                "score_pct": pct,
                "suppressed": suppressed,
                "box_norm": [
                    round(global_box[0] / max(1, full_w), 4),
                    round(global_box[1] / max(1, full_h), 4),
                    round(global_box[2] / max(1, full_w), 4),
                    round(global_box[3] / max(1, full_h), 4),
                ],
            }
        )
        if sc > best_overall:
            best_overall = sc
            best_tpl = tpl
            best_box_full = global_box

    return {
        "best_score_pct": round(best_overall * 100.0, 1),
        "best_template_id": best_tpl.template_id if best_tpl else None,
        "best_template_name": best_tpl.name if best_tpl else None,
        "best_box_norm": [
            round(best_box_full[0] / max(1, full_w), 4),
            round(best_box_full[1] / max(1, full_h), 4),
            round(best_box_full[2] / max(1, full_w), 4),
            round(best_box_full[3] / max(1, full_h), 4),
        ],
        "per_template": per_template,
    }


def grab_frame_ffmpeg(
    media_path: str | Path,
    time_sec: float,
    out_png: str | Path,
) -> Path:
    """Extract a single frame at exact media timestamp via portable FFmpeg."""
    ffmpeg = find_binary("ffmpeg")
    out_p = Path(out_png)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    t_target = max(0.0, float(time_sec))
    fast_ss = max(0.0, t_target - 2.0)
    fine_ss = t_target - fast_ss
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{fast_ss:.3f}",
        "-i",
        str(media_path),
        "-ss",
        f"{fine_ss:.3f}",
        "-frames:v",
        "1",
        str(out_p),
    ]
    subprocess.run(cmd, check=True, creationflags=windows_low_impact_flags())
    if not out_p.exists():
        raise FileNotFoundError(f"FFmpeg failed to extract frame at {time_sec}s")
    return out_p


def _compute_audio_spike_times(wav_path: str | Path) -> tuple[np.ndarray, np.ndarray]:
    """Compute 0.25s normalized audio energy curve for Audio-Visual Kill Boost."""
    samples, sr = read_wav_mono(wav_path)
    win = max(1, int(sr * 0.25))
    n = len(samples) // win
    if n == 0:
        return np.array([]), np.array([])
    blocks = samples[: n * win].reshape(n, win)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1) + 1e-12)
    db = 20.0 * np.log10(rms + 1e-12)
    med = float(np.median(db))
    z = np.clip((db - med) / 14.0, 0.0, 1.0)
    times = np.arange(n, dtype=np.float32) * 0.25
    return times, z


def _group_and_merge_events(
    hits: list[dict[str, Any]],
    *,
    clip_seq_start: float,
    clip_media_in: float,
    clip_media_out: float,
    pre_sec: float,
    post_sec: float,
    merge_gap_sec: float,
    max_event_gap_sec: float = 1.0,
    min_consecutive_hits: int = 2,
) -> list[dict[str, Any]]:
    """Group frame hits into icon appearances, reject single-frame flickers, and merge multi-kills."""
    if not hits:
        return []

    ordered = sorted(hits, key=lambda h: h["media_time"])
    events: list[dict[str, Any]] = []
    cur_event = {
        "appear_media": ordered[0]["media_time"],
        "disappear_media": ordered[0]["media_time"],
        "hit_count": 1,
        "peak_score": ordered[0]["score_pct"],
        "template_id": ordered[0]["template_id"],
        "template_name": ordered[0]["template_name"],
        "audio_boosted": ordered[0].get("audio_boosted", False),
        "roi_norm": ordered[0].get("box_norm"),
    }

    for h in ordered[1:]:
        if h["media_time"] - cur_event["disappear_media"] <= max_event_gap_sec:
            cur_event["disappear_media"] = h["media_time"]
            cur_event["hit_count"] += 1
            if h["score_pct"] > cur_event["peak_score"]:
                cur_event["peak_score"] = h["score_pct"]
                cur_event["template_id"] = h["template_id"]
                cur_event["template_name"] = h["template_name"]
                cur_event["roi_norm"] = h.get("box_norm")
            cur_event["audio_boosted"] = cur_event["audio_boosted"] or h.get("audio_boosted", False)
        else:
            if cur_event["hit_count"] >= min_consecutive_hits or cur_event["peak_score"] >= 78.0:
                events.append(cur_event)
            cur_event = {
                "appear_media": h["media_time"],
                "disappear_media": h["media_time"],
                "hit_count": 1,
                "peak_score": h["score_pct"],
                "template_id": h["template_id"],
                "template_name": h["template_name"],
                "audio_boosted": h.get("audio_boosted", False),
                "roi_norm": h.get("box_norm"),
            }
    if cur_event["hit_count"] >= min_consecutive_hits or cur_event["peak_score"] >= 78.0:
        events.append(cur_event)

    # Merge consecutive kills separated by <= merge_gap_sec into one montage clip
    merged_clips: list[dict[str, Any]] = []
    for ev in events:
        seg_in = max(clip_media_in, ev["appear_media"] - pre_sec)
        seg_out = min(clip_media_out, ev["disappear_media"] + post_sec)
        trig_seq = clip_seq_start + (ev["appear_media"] - clip_media_in)

        if merged_clips and (ev["appear_media"] - merged_clips[-1]["_last_disappear_media"] <= merge_gap_sec):
            prev = merged_clips[-1]
            prev["media_out"] = round(max(prev["media_out"], seg_out), 3)
            prev["seq_end"] = round(clip_seq_start + (prev["media_out"] - clip_media_in), 3)
            prev["duration"] = round(prev["media_out"] - prev["media_in"], 3)
            prev["kill_count"] += 1
            prev["peak_score"] = round(max(prev["peak_score"], ev["peak_score"]), 1)
            prev["audio_boosted"] = prev["audio_boosted"] or ev["audio_boosted"]
            prev["trigger_seq_times"].append(round(trig_seq, 3))
            prev["trigger_media_times"].append(round(ev["appear_media"], 3))
            prev["_last_disappear_media"] = ev["disappear_media"]
        else:
            merged_clips.append(
                {
                    "media_in": round(seg_in, 3),
                    "media_out": round(seg_out, 3),
                    "seq_start": round(clip_seq_start + (seg_in - clip_media_in), 3),
                    "seq_end": round(clip_seq_start + (seg_out - clip_media_in), 3),
                    "duration": round(max(0.2, seg_out - seg_in), 3),
                    "kill_count": 1,
                    "peak_score": round(ev["peak_score"], 1),
                    "template_id": ev["template_id"],
                    "template_name": ev["template_name"],
                    "audio_boosted": ev["audio_boosted"],
                    "roi_norm": ev["roi_norm"],
                    "trigger_seq_times": [round(trig_seq, 3)],
                    "trigger_media_times": [round(ev["appear_media"], 3)],
                    "_last_disappear_media": ev["disappear_media"],
                }
            )

    for item in merged_clips:
        item.pop("_last_disappear_media", None)
    return merged_clips


def _score_video_frame(
    frame: np.ndarray,
    templates: list[SymbolTemplate],
    negatives: list[SymbolTemplate],
    region_lock: bool,
    t: float,
    clip_in: float,
    audio_boost: bool,
    audio_times: np.ndarray,
    audio_curve: np.ndarray,
    *,
    frame_origin: tuple[int, int] = (0, 0),
    full_frame_size: tuple[int, int] | None = None,
    downscale_factor: float = 1.0,
    coarse_mode: bool = False,
) -> tuple[float, bool, dict[str, Any]]:
    res = score_frame_against_templates(
        frame,
        templates,
        negatives,
        region_lock=region_lock,
        frame_origin=frame_origin,
        full_frame_size=full_frame_size,
        downscale_factor=downscale_factor,
        coarse_mode=coarse_mode,
    )
    score = res["best_score_pct"]
    boosted = False
    if audio_boost and audio_curve.size > 0:
        rel_t = t - clip_in
        a_mask = np.abs(audio_times - rel_t) <= 1.0
        if np.any(a_mask) and float(np.max(audio_curve[a_mask])) >= 0.55:
            score = min(100.0, score + 8.0)
            boosted = True
    return score, boosted, res


def scan_clips_for_symbols(
    clips: list[dict[str, Any]],
    template_items: list[dict[str, Any]],
    *,
    negative_items: list[dict[str, Any]] | None = None,
    strictness_pct: float = 70.0,
    pre_sec: float = 3.0,
    post_sec: float = 0.2,
    merge_gap_sec: float = 3.0,
    region_lock: bool = True,
    audio_boost: bool = True,
    coarse_fps: float = 3.0,
    fine_fps: float = 10.0,
    work_dir: Path | None = None,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Scan Premiere timeline clips via low-impact NVDEC GPU decode + ROI-first AI matching."""
    configure_low_impact_runtime(4, lower_priority=False)
    templates = [load_symbol_template(t) for t in template_items if t.get("enabled", True)]
    if not templates:
        raise ValueError("No enabled symbol templates provided.")
    negatives = [load_symbol_template(n) for n in (negative_items or []) if Path(n["path"]).exists()]

    all_highlights: list[dict[str, Any]] = []
    all_near_misses: list[dict[str, Any]] = []
    near_miss_floor = max(40.0, strictness_pct - 16.0)
    total_clips = max(1, len(clips))
    scanned_frames = 0
    max_score_seen = 0.0
    max_score_seq_time = 0.0
    max_score_template = ""
    decoders_used: set[str] = set()

    for c_idx, clip in enumerate(clips):
        media_path = clip["mediaPath"]
        if not Path(media_path).exists():
            continue

        geom = probe_video_geometry(media_path)
        src_w = int(geom["width"])
        src_h = int(geom["height"])
        media_dur = float(geom["duration"])
        if src_w <= 0 or src_h <= 0:
            continue

        clip_in = max(0.0, float(clip.get("inPoint", 0.0)))
        clip_out = min(media_dur, float(clip.get("outPoint", media_dur))) if media_dur > 0 else float(clip.get("outPoint", 0.0))
        if clip_out <= clip_in:
            continue
        clip_seq_start = float(clip.get("start", 0.0))

        audio_times = np.array([])
        audio_curve = np.array([])
        if audio_boost and work_dir is not None:
            try:
                wav_p = work_dir / f"clip_audio_{c_idx}.wav"
                extract_audio_wav(
                    media_path,
                    wav_p,
                    audio_stream_index=0,
                    sample_rate=16000,
                    start_sec=clip_in,
                    duration_sec=clip_out - clip_in,
                )
                audio_times, audio_curve = _compute_audio_spike_times(wav_p)
            except Exception:
                pass

        # Crop at video-decoder level when all templates are Region-Locked so CPU/RAM load drops ~90%
        crop_box = _compute_union_roi(templates, src_w, src_h) if region_lock else None
        coarse_scale_w = 0
        if crop_box is None and src_w > 1360:
            min_tpl_dim = min(min(t.gray.shape[0], t.gray.shape[1]) for t in templates)
            if min_tpl_dim >= 24:
                coarse_scale_w = 1280

        candidate_windows: list[tuple[float, float]] = []
        coarse_hits: list[dict[str, Any]] = []
        coarse_trace: list[tuple[float, float]] = []
        clip_span = max(0.1, clip_out - clip_in)
        last_pct = -1

        for idx, (t, frame, origin_xy, src_wh, sc_applied, dec_tag) in enumerate(
            iter_sampled_frames(
                media_path,
                start_sec=clip_in,
                end_sec=clip_out,
                sample_fps=coarse_fps,
                crop_box=crop_box,
                scale_width=coarse_scale_w,
                prefer_gpu=True,
                max_threads=2,
            )
        ):
            decoders_used.add(dec_tag)
            scanned_frames += 1
            score, boosted, res = _score_video_frame(
                frame,
                templates,
                negatives,
                region_lock,
                float(t),
                clip_in,
                audio_boost,
                audio_times,
                audio_curve,
                frame_origin=origin_xy,
                full_frame_size=src_wh,
                downscale_factor=sc_applied,
                coarse_mode=True,
            )

            if score > max_score_seen:
                max_score_seen = round(score, 1)
                max_score_seq_time = round(clip_seq_start + (float(t) - clip_in), 2)
                max_score_template = str(res.get("best_template_name") or "")

            coarse_trace.append((float(t), float(score)))
            if score >= strictness_pct * 0.70:
                candidate_windows.append((max(clip_in, t - 0.6), min(clip_out, t + 0.6)))
                if score >= strictness_pct:
                    coarse_hits.append(
                        {
                            "media_time": float(t),
                            "score_pct": score,
                            "template_id": res["best_template_id"],
                            "template_name": res["best_template_name"],
                            "box_norm": res["best_box_norm"],
                            "audio_boosted": boosted,
                        }
                    )

            if progress_cb and idx % 4 == 0:
                base_pct = int((c_idx / total_clips) * 85)
                cur_pct = base_pct + int(((float(t) - clip_in) / clip_span) * (70 / total_clips))
                cur_pct = min(85, max(10, cur_pct))
                if cur_pct != last_pct:
                    last_pct = cur_pct
                    mode_lbl = "NVDEC" if "cuda" in dec_tag else ("D3D11" if "d3d11" in dec_tag else "FastPipe")
                    progress_cb(cur_pct, "kill_scan", f"[{mode_lbl}] {clip.get('name', 'clip')} ({t:.1f}s)...")

        # Adaptive Clip-Baseline Z-Score: also send sudden outlier spikes (+4.5 MAD above clip median) to Fine Pass
        if len(coarse_trace) >= 20:
            sc_arr = np.array([x[1] for x in coarse_trace], dtype=np.float32)
            med_bg = float(np.median(sc_arr))
            mad_bg = max(4.0, float(1.4826 * np.median(np.abs(sc_arr - med_bg))))
            adaptive_gate = max(48.0, min(strictness_pct * 0.70, med_bg + 4.5 * mad_bg))
            for t_tr, s_tr in coarse_trace:
                if s_tr >= adaptive_gate:
                    candidate_windows.append((max(clip_in, t_tr - 0.6), min(clip_out, t_tr + 0.6)))

        # Fine edge refinement around candidate hits at native sharpness using sequential/GPU windows
        merged_win: list[tuple[float, float]] = []
        for w0, w1 in sorted(candidate_windows):
            if merged_win and w0 <= merged_win[-1][1]:
                merged_win[-1] = (merged_win[-1][0], max(merged_win[-1][1], w1))
            else:
                merged_win.append((w0, w1))

        fine_hits: list[dict[str, Any]] = []
        near_miss_hits: list[dict[str, Any]] = []
        fine_target_fps = max(coarse_fps, fine_fps)
        for w0, w1 in merged_win:
            for t, frame, origin_xy, src_wh, sc_applied, dec_tag in iter_sampled_frames(
                media_path,
                start_sec=w0,
                end_sec=w1,
                sample_fps=fine_target_fps,
                crop_box=crop_box,
                scale_width=0,
                prefer_gpu=True,
                max_threads=2,
            ):
                decoders_used.add(dec_tag)
                score, boosted, res = _score_video_frame(
                    frame,
                    templates,
                    negatives,
                    region_lock,
                    float(t),
                    clip_in,
                    audio_boost,
                    audio_times,
                    audio_curve,
                    frame_origin=origin_xy,
                    full_frame_size=src_wh,
                    downscale_factor=sc_applied,
                )
                if score > max_score_seen:
                    max_score_seen = round(score, 1)
                    max_score_seq_time = round(clip_seq_start + (float(t) - clip_in), 2)
                    max_score_template = str(res.get("best_template_name") or "")
                if score >= strictness_pct:
                    fine_hits.append(
                        {
                            "media_time": float(t),
                            "score_pct": score,
                            "template_id": res["best_template_id"],
                            "template_name": res["best_template_name"],
                            "box_norm": res["best_box_norm"],
                            "audio_boosted": boosted,
                        }
                    )
                elif score >= near_miss_floor:
                    near_miss_hits.append(
                        {
                            "media_time": float(t),
                            "score_pct": score,
                            "template_id": res["best_template_id"],
                            "template_name": res["best_template_name"],
                            "box_norm": res["best_box_norm"],
                            "audio_boosted": boosted,
                        }
                    )

        combined_hits = fine_hits if fine_hits else coarse_hits
        clip_highlights = _group_and_merge_events(
            combined_hits,
            clip_seq_start=clip_seq_start,
            clip_media_in=clip_in,
            clip_media_out=clip_out,
            pre_sec=pre_sec,
            post_sec=post_sec,
            merge_gap_sec=merge_gap_sec,
        )
        for hl in clip_highlights:
            hl["clip_name"] = clip.get("name", Path(media_path).name)
            hl["media_path"] = media_path
            hl["track_index"] = int(clip.get("trackIndex", 0))
            all_highlights.append(hl)

        if near_miss_hits:
            nm_events = _group_and_merge_events(
                near_miss_hits,
                clip_seq_start=clip_seq_start,
                clip_media_in=clip_in,
                clip_media_out=clip_out,
                pre_sec=pre_sec,
                post_sec=post_sec,
                merge_gap_sec=merge_gap_sec,
                min_consecutive_hits=1,
            )
            for nm in nm_events:
                nm_t = float((nm.get("trigger_media_times") or [nm["media_in"]])[0])
                overlaps_hl = any(
                    (hl["media_in"] - 0.8 <= nm_t <= hl["media_out"] + 0.8)
                    for hl in clip_highlights
                )
                if not overlaps_hl:
                    nm["clip_name"] = clip.get("name", Path(media_path).name)
                    nm["media_path"] = media_path
                    nm["track_index"] = int(clip.get("trackIndex", 0))
                    all_near_misses.append(nm)

    all_highlights.sort(key=lambda x: x["seq_start"])
    for idx, hl in enumerate(all_highlights, start=1):
        hl["id"] = idx

    all_near_misses.sort(key=lambda x: -float(x.get("peak_score", 0.0)))
    all_near_misses = all_near_misses[:15]
    all_near_misses.sort(key=lambda x: x["seq_start"])

    if progress_cb:
        progress_cb(96, "kill_scan", f"Found {len(all_highlights)} kill highlight clip(s)")

    return {
        "highlight_count": len(all_highlights),
        "near_miss_count": len(all_near_misses),
        "strictness_pct": strictness_pct,
        "coarse_fps": coarse_fps,
        "decoder_backend": ",".join(sorted(decoders_used)) if decoders_used else "none",
        "scanned_frames": scanned_frames,
        "max_score_seen": round(max_score_seen, 1),
        "max_score_time": max_score_seq_time,
        "max_score_template": max_score_template,
        "highlights": all_highlights,
        "near_misses": all_near_misses,
    }
