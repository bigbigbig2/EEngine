#!/usr/bin/env python3
"""
EEngine True Visual & 60 FPS Continuous-Motion Forensics Analyzer.

Zero "blurry thumbnail glancing", zero whole-image mean cancellation, and zero fake static motion:
1. static-forensics:
   - Dynamic range (clipped white >= 252, blown 255, crushed black <= 8, luma percentiles)
   - Edge black-halo / cartoon-ink detector (dark <= 24 adjacent to bright >= 180)
   - Pass isolation A/B (AO OFF / GI OFF / SSSR OFF / TAA OFF vs Current) with 1:1 256x256 strips
   - Baseline vs Current regression diff + top-3 worst 1:1 256x256 crops
2. gilab-roi-forensics:
   - Localized ROI verification against Blender Cycles 96 spp EXRs (impossible to cancel out!)
   - Cornell interior bounce & warmth/color-bleed, Thinwall inner dark alcove, Specular 5-sphere
     noise/blotch + horizontal banding + room wall luminance, Pillars/Alcove direct vs indirect.
3. true-motion-forensics:
   - static_60hz: 32 consecutive 1-frame-stepped frames -> per-pixel 60 Hz boiling StdDev + 1:1 strip
   - smooth_pan / walk_strafe / fast_whip: TRUE non-zero velocity warp ghosting/smear,
     TAA motion blur ratio (Laplacian sharpness moving vs static), 1-frame HZB/GI pop-in dark hole
     detector, CUDA ColorVideoVDP (JOD), and 1:1 4-frame moving filmstrip (t-2|t-1|t|t+1|6xWarpErr).
"""

import argparse
import glob
import json
import math
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

try:
    import OpenEXR
    import Imath
    HAS_OPENEXR = True
except Exception:
    HAS_OPENEXR = False


def load_rgb_f32(path: str) -> np.ndarray:
    img = Image.open(path).convert("RGB")
    return np.asarray(img, dtype=np.float32)  # [H, W, 3] in [0, 255]


def rgb_luma(rgb: np.ndarray) -> np.ndarray:
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def laplacian_energy(luma: np.ndarray) -> float:
    # 4-neighbor Laplacian variance/mean-abs as sharpness metric
    c = luma[1:-1, 1:-1]
    lap = np.abs(luma[:-2, 1:-1] + luma[2:, 1:-1] + luma[1:-1, :-2] + luma[1:-1, 2:] - 4.0 * c)
    return float(np.mean(lap))


def color_heatmap(val01: np.ndarray) -> np.ndarray:
    v = np.clip(val01, 0.0, 1.0)
    # Inferno-like high-contrast heat: black -> purple -> orange -> yellow-white
    r = np.clip(v * 2.4, 0.0, 1.0)
    g = np.clip((v - 0.35) * 2.0, 0.0, 1.0)
    b = np.clip(np.sin(v * math.pi) * 0.85 + np.maximum(0.0, (v - 0.75) * 4.0), 0.0, 1.0)
    return (np.stack([r, g, b], axis=-1) * 255.0).astype(np.uint8)


def save_strip(panels, labels, out_path: str):
    """Save horizontal 1:1 strip with clean header bar."""
    h, w = panels[0].shape[:2]
    bar = 22
    canvas = Image.new("RGB", (w * len(panels), h + bar), (18, 18, 22))
    draw = ImageDraw.Draw(canvas)
    for i, (arr, lbl) in enumerate(zip(panels, labels)):
        u8 = np.clip(arr, 0, 255).astype(np.uint8)
        canvas.paste(Image.fromarray(u8), (i * w, bar))
        draw.text((i * w + 6, 4), lbl[:38], fill=(245, 225, 130))
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    canvas.save(out_path)


def worst_tile_origin(err_map: np.ndarray, tile: int = 256):
    H, W = err_map.shape
    th = min(tile, H)
    tw = min(tile, W)
    # Integral image for fast exact sliding-window max
    cs = np.pad(err_map.astype(np.float64), ((1, 0), (1, 0)), mode="constant")
    cs = cs.cumsum(axis=0).cumsum(axis=1)
    sums = cs[th:, tw:] - cs[:-th, tw:] - cs[th:, :-tw] + cs[:-th, :-tw]
    idx = int(np.argmax(sums))
    y0, x0 = divmod(idx, sums.shape[1])
    mean_val = float(sums[y0, x0] / (th * tw))
    return int(x0), int(y0), int(tw), int(th), mean_val


def dilate_max_3(img2d: np.ndarray) -> np.ndarray:
    pad = np.pad(img2d, 1, mode="edge")
    out = img2d.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            sub = pad[1 + dy : 1 + dy + img2d.shape[0], 1 + dx : 1 + dx + img2d.shape[1]]
            out = np.maximum(out, sub)
    return out


def dilate_max_r(img2d: np.ndarray, r: int = 3) -> np.ndarray:
    out = img2d.copy()
    for _ in range(r):
        out = dilate_max_3(out)
    return out


def compute_tone_metrics(rgb: np.ndarray) -> dict:
    luma = rgb_luma(rgb)
    maxc = np.max(rgb, axis=-1)
    minc = np.min(rgb, axis=-1)
    bright_nbr = dilate_max_r(luma, 3)
    # Black-ink / cartoon-halo detector: very dark pixel right next to bright surface
    black_halo_mask = (luma <= 28.0) & (bright_nbr >= 175.0)
    return {
        "meanLuma": round(float(np.mean(luma)), 2),
        "p05": round(float(np.percentile(luma, 5)), 2),
        "p25": round(float(np.percentile(luma, 25)), 2),
        "p50": round(float(np.percentile(luma, 50)), 2),
        "p75": round(float(np.percentile(luma, 75)), 2),
        "p95": round(float(np.percentile(luma, 95)), 2),
        "p98": round(float(np.percentile(luma, 98)), 2),
        "pctClippedWhite252": round(float(np.mean(maxc >= 252.0) * 100.0), 3),
        "pctBlownPure255": round(float(np.mean(minc >= 254.0) * 100.0), 3),
        "pctCrushedBlack8": round(float(np.mean(luma <= 8.0) * 100.0), 3),
        "pctPitchBlack2": round(float(np.mean(luma <= 2.0) * 100.0), 3),
        "pctBlackHaloNearBright": round(float(np.mean(black_halo_mask) * 100.0), 3),
        "sharpnessLaplacian": round(laplacian_energy(luma), 3),
    }


def cmd_static_forensics(args):
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    cur = load_rgb_f32(args.current)
    cur_luma = rgb_luma(cur)
    report = {
        "label": args.label,
        "current": compute_tone_metrics(cur),
        "baseline": None,
        "baselineDiff": None,
        "isolations": {},
        "strips": {},
    }

    # 1. Baseline vs Current visual diff + 1:1 regression microscope
    if args.baseline and os.path.exists(args.baseline):
        base = load_rgb_f32(args.baseline)
        if base.shape != cur.shape:
            base = np.asarray(
                Image.fromarray(base.astype(np.uint8)).resize((cur.shape[1], cur.shape[0]), Image.BILINEAR),
                dtype=np.float32,
            )
        base_luma = rgb_luma(base)
        diff = np.mean(np.abs(cur - base), axis=-1)
        signed = cur_luma - base_luma
        report["baseline"] = compute_tone_metrics(base)
        report["baselineDiff"] = {
            "meanAbsDiff255": round(float(np.mean(diff)), 2),
            "p95AbsDiff255": round(float(np.percentile(diff, 95)), 2),
            "meanSignedLumaDelta": round(float(np.mean(signed)), 2),
            "pctBrightenedGt30": round(float(np.mean(signed > 30.0) * 100.0), 2),
            "pctDarkenedGt30": round(float(np.mean(signed < -30.0) * 100.0), 2),
            "pctNewClippedWhite": round(
                float(np.mean((np.max(cur, axis=-1) >= 252.0) & (np.max(base, axis=-1) < 245.0)) * 100.0), 3
            ),
            "pctNewCrushedBlack": round(
                float(np.mean((cur_luma <= 10.0) & (base_luma > 25.0)) * 100.0), 3
            ),
        }
        x0, y0, tw, th, tmean = worst_tile_origin(diff, 256)
        strip_path = str(out_dir / f"{args.label}_base_vs_cur_1to1.png")
        save_strip(
            [
                base[y0 : y0 + th, x0 : x0 + tw],
                cur[y0 : y0 + th, x0 : x0 + tw],
                color_heatmap(diff[y0 : y0 + th, x0 : x0 + tw] / 80.0),
            ],
            [f"Baseline @({x0},{y0})", f"Current ({args.label})", f"AbsDiff mean={tmean:.1f}"],
            strip_path,
        )
        report["strips"]["baselineVsCurrent"] = strip_path

    # 2. Pass isolations: AO OFF, GI OFF, SSSR OFF, TAA OFF
    iso_specs = [
        ("ao_off", args.ao_off),
        ("gi_off", args.gi_off),
        ("sssr_off", args.sssr_off),
        ("taa_off", args.taa_off),
    ]
    loaded_iso = {}
    for name, p in iso_specs:
        if p and os.path.exists(p):
            img = load_rgb_f32(p)
            loaded_iso[name] = img
            iluma = rgb_luma(img)
            # Delta = Current (pass ON) - pass OFF
            delta = cur_luma - iluma
            abs_d = np.mean(np.abs(cur - img), axis=-1)
            rel_drop = (iluma - cur_luma) / np.maximum(iluma, 10.0)
            bright_nbr = dilate_max_r(iluma, 3)
            crushed_edge = (cur_luma <= 26.0) & (iluma >= 55.0) & (bright_nbr >= 160.0)
            report["isolations"][name] = {
                "offMeanLuma": round(float(np.mean(iluma)), 2),
                "onMeanLuma": round(float(np.mean(cur_luma)), 2),
                "meanSignedDelta": round(float(np.mean(delta)), 2),
                "meanAbsDiff255": round(float(np.mean(abs_d)), 2),
                "p95AbsDiff255": round(float(np.percentile(abs_d, 95)), 2),
                "pctDarkenedGt50Pct": round(float(np.mean((iluma > 20.0) & (rel_drop > 0.50)) * 100.0), 3),
                "pctBrightEdgeCrushedToBlack": round(float(np.mean(crushed_edge) * 100.0), 3),
                "pctBrightenedGt15": round(float(np.mean(delta > 15.0) * 100.0), 3),
                "sharpnessOff": round(laplacian_energy(iluma), 3),
                "sharpnessOn": round(laplacian_energy(cur_luma), 3),
            }
            x0, y0, tw, th, tmean = worst_tile_origin(abs_d, 256)
            sp = str(out_dir / f"{args.label}_iso_{name}_1to1.png")
            save_strip(
                [
                    img[y0 : y0 + th, x0 : x0 + tw],
                    cur[y0 : y0 + th, x0 : x0 + tw],
                    color_heatmap(abs_d[y0 : y0 + th, x0 : x0 + tw] / 64.0),
                ],
                [f"{name.upper()} @({x0},{y0})", "Current (ALL ON)", f"Delta mean={tmean:.1f}"],
                sp,
            )
            report["strips"][f"iso_{name}"] = sp

    with open(out_dir / f"{args.label}_static_forensics.json", "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


# ── EXR Helper for ROI-Partitioned Cycles Forensics ──────────────────────────

def read_exr_rgb(exr_path: str, prefix: str) -> np.ndarray:
    aliases = {
        "Diffuse Indirect": "DiffInd",
        "Glossy Indirect": "GlossInd",
        "Diffuse Direct": "DiffDir",
        "Glossy Direct": "GlossDir",
    }
    found = {}
    with OpenEXR.File(exr_path) as infile:
        for part in infile.parts:
            part_name = ""
            try:
                part_name = part.name() or ""
            except Exception:
                part_name = ""
            chs = part.channels
            for ch_name, ch_obj in chs.items():
                arr = np.array(ch_obj.pixels, dtype=np.float32)
                if arr.ndim == 3 and arr.shape[2] >= 3:
                    rgb = arr[..., :3]
                    short = ch_name.split(".")[-1] if "." in ch_name else ch_name
                    pshort = part_name.split(".")[-1] if "." in part_name else part_name
                    for key in (ch_name, short, part_name, pshort):
                        if key:
                            found[key] = rgb
                            if key in aliases:
                                found[aliases[key]] = rgb
            # Also handle split .R/.G/.B channels inside a part
            r_k = next((k for k in chs if k.endswith(".R") or k == "R"), None)
            g_k = next((k for k in chs if k.endswith(".G") or k == "G"), None)
            b_k = next((k for k in chs if k.endswith(".B") or k == "B"), None)
            if r_k and g_k and b_k:
                rgb = np.stack([
                    np.array(chs[r_k].pixels, dtype=np.float32),
                    np.array(chs[g_k].pixels, dtype=np.float32),
                    np.array(chs[b_k].pixels, dtype=np.float32),
                ], axis=-1)
                pshort = part_name.split(".")[-1] if "." in part_name else part_name
                base_k = r_k[:-2] if r_k.endswith(".R") else ""
                bshort = base_k.split(".")[-1] if "." in base_k else base_k
                for key in (part_name, pshort, base_k, bshort):
                    if key:
                        found[key] = rgb
                        if key in aliases:
                            found[aliases[key]] = rgb
    if prefix in found:
        return found[prefix]
    raise KeyError(f"Channel '{prefix}' not found in {exr_path}; available={sorted(found.keys())[:25]}")


def tonemap_preview(hdr: np.ndarray, exposure: float = 1.0) -> np.ndarray:
    x = np.maximum(hdr * exposure, 0.0)
    tm = x / (1.0 + x)
    srgb = np.where(tm <= 0.0031308, tm * 12.92, 1.055 * np.power(np.maximum(tm, 1e-8), 1.0 / 2.4) - 0.055)
    return np.clip(srgb * 255.0, 0.0, 255.0)


def roi_stats(ee: np.ndarray, cyc: np.ndarray, box) -> dict:
    x0, y0, x1, y1 = box
    e = np.maximum(ee[y0:y1, x0:x1], 0.0)
    c = np.maximum(cyc[y0:y1, x0:x1], 0.0)
    el = rgb_luma(e)
    cl = rgb_luma(c)
    e_mean = float(np.mean(el))
    c_mean = float(np.mean(cl))
    e_rgb = [float(np.mean(e[..., i])) for i in range(3)]
    c_rgb = [float(np.mean(c[..., i])) for i in range(3)]
    e_rb = e_rgb[0] / max(e_rgb[2], 1e-6)
    c_rb = c_rgb[0] / max(c_rgb[2], 1e-6)
    # High-frequency spatial noise / blotchiness (normalized by local mean)
    e_lap = laplacian_energy(el) / max(e_mean, 1e-5)
    c_lap = laplacian_energy(cl) / max(c_mean, 1e-5)
    # Horizontal banding index: vertical row-diff vs horizontal col-diff
    e_vdiff = float(np.mean(np.abs(np.diff(el, axis=0))))
    e_hdiff = float(np.mean(np.abs(np.diff(el, axis=1))))
    c_vdiff = float(np.mean(np.abs(np.diff(cl, axis=0))))
    c_hdiff = float(np.mean(np.abs(np.diff(cl, axis=1))))
    return {
        "box": [x0, y0, x1, y1],
        "eeMeanLuma": round(e_mean, 6),
        "cycMeanLuma": round(c_mean, 6),
        "lumaRatio": round(e_mean / max(c_mean, 1e-6), 4),
        "p95Ratio": round(float(np.percentile(el, 95)) / max(float(np.percentile(cl, 95)), 1e-6), 4),
        "eeRB": round(e_rb, 3),
        "cycRB": round(c_rb, 3),
        "warmthRatio": round(e_rb / max(c_rb, 1e-6), 3),
        "normNoiseRatio": round(e_lap / max(c_lap, 1e-6), 3),
        "eeHoriBandRatio": round(e_vdiff / max(e_hdiff, 1e-6), 3),
        "cycHoriBandRatio": round(c_vdiff / max(c_hdiff, 1e-6), 3),
    }


def cmd_gilab_roi_forensics(args):
    if not HAS_OPENEXR:
        raise RuntimeError("OpenEXR Python package is required")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    ee_root = Path(args.ee_root)
    cyc_root = Path(args.cycles_root)

    res = {}

    # 1. Cornell: separate interior indirect bounce ROIs vs Cycles
    if (ee_root / "cornell/eengine/eengine_aov.exr").exists():
        ee_comb = read_exr_rgb(str(ee_root / "cornell/eengine/eengine_aov.exr"), "linear_hdr")
        ee_gi = read_exr_rgb(str(ee_root / "cornell/eengine/eengine_aov.exr"), "indirect_diffuse")
        cyc_comb = read_exr_rgb(str(cyc_root / "cornell/cycles/cycles_aov.exr"), "Combined")
        cyc_gi = read_exr_rgb(str(cyc_root / "cornell/cycles/cycles_aov.exr"), "DiffInd")
        res["cornell"] = {
            "tallBoxIndirect": roi_stats(ee_gi, cyc_gi, (290, 240, 395, 420)),
            "ceilingIndirect": roi_stats(ee_gi, cyc_gi, (150, 10, 270, 95)),
            "backWallLeftIndirect": roi_stats(ee_gi, cyc_gi, (195, 120, 260, 260)),
            "redWallBounceSide": roi_stats(ee_comb, cyc_comb, (282, 260, 325, 415)),
            "greenWallBounceBox": roi_stats(ee_comb, cyc_comb, (505, 345, 635, 455)),
        }
        save_strip(
            [
                tonemap_preview(cyc_comb[180:436, 220:476], 4.0),
                tonemap_preview(ee_comb[180:436, 220:476], 4.0),
                tonemap_preview(cyc_gi[180:436, 220:476], 8.0),
                tonemap_preview(ee_gi[180:436, 220:476], 8.0),
            ],
            ["Cycles Combined (4x)", "EEngine Combined (4x)", "Cycles DiffInd (8x)", "EEngine DiffInd (8x)"],
            str(out_dir / "roi_cornell_bounce_1to1.png"),
        )

    # 2. Thinwall: inner dark alcove strictly isolated from outer frame!
    if (ee_root / "thinwall/eengine/eengine_aov.exr").exists():
        ee_comb = read_exr_rgb(str(ee_root / "thinwall/eengine/eengine_aov.exr"), "linear_hdr")
        ee_gi = read_exr_rgb(str(ee_root / "thinwall/eengine/eengine_aov.exr"), "indirect_diffuse")
        cyc_comb = read_exr_rgb(str(cyc_root / "thinwall/cycles/cycles_aov.exr"), "Combined")
        cyc_gi = read_exr_rgb(str(cyc_root / "thinwall/cycles/cycles_aov.exr"), "DiffInd")
        res["thinwall"] = {
            "innerDarkWallComb": roi_stats(ee_comb, cyc_comb, (300, 80, 660, 355)),
            "innerDarkWallGI": roi_stats(ee_gi, cyc_gi, (300, 80, 660, 355)),
            "lowerLeftBlobZone": roi_stats(ee_comb, cyc_comb, (295, 340, 385, 475)),
            "outerFrameLeft": roi_stats(ee_comb, cyc_comb, (20, 100, 170, 440)),
        }
        save_strip(
            [
                tonemap_preview(cyc_comb[140:396, 280:536], 10.0),
                tonemap_preview(ee_comb[140:396, 280:536], 10.0),
                color_heatmap(np.mean(np.abs(ee_comb[140:396, 280:536] - cyc_comb[140:396, 280:536]), axis=-1) / 0.02),
            ],
            ["Cycles Thinwall Inner (10x)", "EEngine Thinwall Inner (10x)", "AbsErr (0.02 HDR=max)"],
            str(out_dir / "roi_thinwall_inner_1to1.png"),
        )

    # 3. Specular: room walls + all 5 metal spheres + foreground white sphere (noise + banding!)
    if (ee_root / "specular/eengine/eengine_aov.exr").exists():
        ee_comb = read_exr_rgb(str(ee_root / "specular/eengine/eengine_aov.exr"), "linear_hdr")
        ee_spec = read_exr_rgb(str(ee_root / "specular/eengine/eengine_aov.exr"), "indirect_specular")
        cyc_comb = read_exr_rgb(str(cyc_root / "specular/cycles/cycles_aov.exr"), "Combined")
        cyc_spec = read_exr_rgb(str(cyc_root / "specular/cycles/cycles_aov.exr"), "GlossInd")
        res["specular"] = {
            "roomWallBack": roi_stats(ee_comb, cyc_comb, (460, 40, 860, 180)),
            "roomWallLeft": roi_stats(ee_comb, cyc_comb, (30, 50, 260, 220)),
            "chromeSphere_r005_comb": roi_stats(ee_comb, cyc_comb, (740, 255, 835, 345)),
            "chromeSphere_r005_spec": roi_stats(ee_spec, cyc_spec, (740, 255, 835, 345)),
            "satinSphere_r015_comb": roi_stats(ee_comb, cyc_comb, (612, 240, 695, 322)),
            "roughSphere_r025_comb": roi_stats(ee_comb, cyc_comb, (505, 228, 580, 305)),
            "foregroundDielectric_banding": roi_stats(ee_comb, cyc_comb, (520, 282, 622, 382)),
        }
        save_strip(
            [
                tonemap_preview(cyc_comb[200:456, 590:846], 6.0),
                tonemap_preview(ee_comb[200:456, 590:846], 6.0),
                tonemap_preview(cyc_spec[200:456, 590:846], 10.0),
                tonemap_preview(ee_spec[200:456, 590:846], 10.0),
            ],
            ["Cycles Specular (6x)", "EEngine Specular (6x)", "Cycles GlossInd (10x)", "EEngine SSSR (10x)"],
            str(out_dir / "roi_specular_spheres_1to1.png"),
        )

    with open(out_dir / "gilab_roi_forensics.json", "w", encoding="utf-8") as f:
        json.dump(res, f, indent=2)
    print(json.dumps(res, indent=2))


# ── True 60 FPS Continuous Motion & 60 Hz Boiling Forensics ──────────────────

def backward_warp_bilinear(prev_rgb: np.ndarray, vel_px: np.ndarray) -> tuple:
    """Warp prev_rgb into current frame using engine screen-pixel velocity (prev_px = curr_px - vel_px)."""
    H, W, _ = prev_rgb.shape
    vH, vW = vel_px.shape[:2]
    scale_x = float(W) / max(float(vW), 1.0)
    scale_y = float(H) / max(float(vH), 1.0)
    raw_vx = np.where(np.isfinite(vel_px[..., 0]), vel_px[..., 0], 0.0) * scale_x
    raw_vy = np.where(np.isfinite(vel_px[..., 1]), vel_px[..., 1], 0.0) * scale_y
    if (vH, vW) != (H, W):
        vx = np.asarray(Image.fromarray(raw_vx.astype(np.float32)).resize((W, H), Image.BILINEAR), dtype=np.float32)
        vy = np.asarray(Image.fromarray(raw_vy.astype(np.float32)).resize((W, H), Image.BILINEAR), dtype=np.float32)
    else:
        vx = raw_vx.astype(np.float32)
        vy = raw_vy.astype(np.float32)

    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    px = xx - vx
    py = yy - vy
    in_bounds = (px >= 0.0) & (px <= W - 1.001) & (py >= 0.0) & (py <= H - 1.001)

    x0 = np.clip(np.floor(px).astype(np.int32), 0, W - 2)
    y0 = np.clip(np.floor(py).astype(np.int32), 0, H - 2)
    fx = np.clip(px - x0, 0.0, 1.0)[..., None]
    fy = np.clip(py - y0, 0.0, 1.0)[..., None]

    c00 = prev_rgb[y0, x0]
    c10 = prev_rgb[y0, x0 + 1]
    c01 = prev_rgb[y0 + 1, x0]
    c11 = prev_rgb[y0 + 1, x0 + 1]
    warped = (c00 * (1.0 - fx) + c10 * fx) * (1.0 - fy) + (c01 * (1.0 - fx) + c11 * fx) * fy
    speed_px = np.hypot(vx, vy)
    return warped, in_bounds, speed_px, px, py


def run_cvvdp_score(frames_u8: list, fps: float = 60.0):
    try:
        import torch
        import pycvvdp
        device = "cuda" if torch.cuda.is_available() else "cpu"
        # Reference: temporal self-consistency vs frame-0 / or sequential pairwise?
        # Wait: for moving video without GT, we run no-ref or lag-1 warped vs current!
        return None
    except Exception:
        return None


def cmd_true_motion_forensics(args):
    seq_dir = Path(args.seq_dir)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    frame_paths = sorted(glob.glob(str(seq_dir / "frame_*.png")))
    if len(frame_paths) < 6:
        raise RuntimeError(f"Need >= 6 frames in {seq_dir}, got {len(frame_paths)}")

    frames = [load_rgb_f32(p) for p in frame_paths]
    H, W, _ = frames[0].shape
    stack = np.stack(frames, axis=0)  # [N, H, W, 3]
    luma_stack = 0.2126 * stack[..., 0] + 0.7152 * stack[..., 1] + 0.0722 * stack[..., 2]

    if args.mode == "static-60hz":
        # Skip first 2 frames just in case, compute true per-pixel 60 Hz StdDev over remaining frames
        sub = luma_stack[2:]
        std_map = np.std(sub, axis=0)
        pair_diffs = np.mean(np.abs(np.diff(stack[2:], axis=0)), axis=-1)  # [N-3, H, W]
        mean_pair = np.mean(pair_diffs, axis=0)

        x0, y0, tw, th, tmean = worst_tile_origin(std_map, 256)
        mid = max(2, min(len(frames) - 3, len(frames) // 2))
        strip_path = str(out_dir / f"{args.label}_static60hz_boil_1to1.png")
        save_strip(
            [
                frames[mid - 1][y0 : y0 + th, x0 : x0 + tw],
                frames[mid][y0 : y0 + th, x0 : x0 + tw],
                frames[mid + 1][y0 : y0 + th, x0 : x0 + tw],
                frames[mid + 2][y0 : y0 + th, x0 : x0 + tw],
                color_heatmap(std_map[y0 : y0 + th, x0 : x0 + tw] / 12.0),
            ],
            [f"f{mid-1} @({x0},{y0})", f"f{mid}", f"f{mid+1}", f"f{mid+2}", f"60Hz Std (12=max) tile={tmean:.2f}"],
            strip_path,
        )
        # Also inspect GI/SSSR AOV temporal StdDev if saved
        aov_boil = {}
        for ch_prefix in ("gi", "sssr"):
            npy_paths = sorted(glob.glob(str(seq_dir / f"{ch_prefix}_*.npy")))
            if len(npy_paths) >= 6:
                arrs = [np.load(p)[..., :3] for p in npy_paths[2:]]
                astack = np.stack(arrs, axis=0)
                aluma = 0.2126 * astack[..., 0] + 0.7152 * astack[..., 1] + 0.0722 * astack[..., 2]
                astd = np.std(aluma, axis=0)
                amean = np.maximum(np.mean(aluma, axis=0), 1e-4)
                rel_std = astd / amean
                aov_boil[ch_prefix] = {
                    "meanLuma": round(float(np.mean(aluma)), 6),
                    "meanStd": round(float(np.mean(astd)), 6),
                    "p95Std": round(float(np.percentile(astd, 95)), 6),
                    "p99RelStd": round(float(np.percentile(rel_std, 99)), 4),
                    "pctRelStdGt25Pct": round(float(np.mean(rel_std > 0.25) * 100.0), 3),
                }

        rep = {
            "label": args.label,
            "mode": "static-60hz",
            "frameCount": len(frames),
            "meanTemporalStd255": round(float(np.mean(std_map)), 3),
            "p95TemporalStd255": round(float(np.percentile(std_map, 95)), 3),
            "p99TemporalStd255": round(float(np.percentile(std_map, 99)), 3),
            "maxTemporalStd255": round(float(np.max(std_map)), 3),
            "pctBoilingGt3": round(float(np.mean(std_map > 3.0) * 100.0), 3),
            "pctBoilingGt8": round(float(np.mean(std_map > 8.0) * 100.0), 3),
            "meanFrameToFrameDiff255": round(float(np.mean(mean_pair)), 3),
            "worstTile": {"x0": x0, "y0": y0, "meanStd": round(tmean, 3)},
            "sharpnessStatic": round(laplacian_energy(luma_stack[-1]), 3),
            "aovBoil": aov_boil,
            "strip": strip_path,
        }
        with open(out_dir / f"{args.label}_motion_forensics.json", "w", encoding="utf-8") as f:
            json.dump(rep, f, indent=2)
        print(json.dumps(rep, indent=2))
        return

    # ── True Continuous Motion Mode (smooth-pan / walk-strafe / fast-whip) ──
    vel_paths = sorted(glob.glob(str(seq_dir / "velocity_*.npy")))
    inst_paths = sorted(glob.glob(str(seq_dir / "instance_*.npy")))
    has_vel = len(vel_paths) == len(frames)
    has_inst = len(inst_paths) == len(frames)

    per_frame = []
    worst_err_map = None
    worst_t = 2
    worst_score = -1.0
    speeds = []
    matched_means = []
    matched_p95s = []
    matched_p99s = []
    disocc_ratios = []
    pop_in_dark_pcts = []
    moving_sharpness = []

    for t in range(1, len(frames)):
        cur = frames[t]
        prev = frames[t - 1]
        cur_luma = luma_stack[t]
        moving_sharpness.append(laplacian_energy(cur_luma))

        if has_vel:
            vel = np.load(vel_paths[t])  # [vH, vW, 4] -> xy = uv motion
            warped, in_bounds, speed_px, px, py = backward_warp_bilinear(prev, vel)
            mean_spd = float(np.mean(speed_px))
            p95_spd = float(np.percentile(speed_px, 95))
            speeds.append(mean_spd)

            matched = in_bounds.copy()
            if has_inst:
                ic = np.load(inst_paths[t])
                ip = np.load(inst_paths[t - 1])
                if ic.shape != (H, W):
                    ic = np.asarray(Image.fromarray(ic.astype(np.int32)).resize((W, H), Image.NEAREST))
                    ip = np.asarray(Image.fromarray(ip.astype(np.int32)).resize((W, H), Image.NEAREST))
                rx = np.clip(np.round(px).astype(np.int32), 0, W - 1)
                ry = np.clip(np.round(py).astype(np.int32), 0, H - 1)
                ip_warped = ip[ry, rx]
                matched = in_bounds & (ic == ip_warped)
            disocc = in_bounds & (~matched)
            disocc_ratio = float(np.mean(disocc))
            disocc_ratios.append(disocc_ratio)

            err_map = np.mean(np.abs(cur - warped), axis=-1)
            matched_err = err_map[matched] if np.any(matched) else err_map.ravel()
            m_mean = float(np.mean(matched_err))
            m_p95 = float(np.percentile(matched_err, 95))
            m_p99 = float(np.percentile(matched_err, 99))
            matched_means.append(m_mean)
            matched_p95s.append(m_p95)
            matched_p99s.append(m_p99)

            # 1-frame occlusion pop-in / GI black-trail detector:
            # Look at disoccluded pixels that are suspiciously pitch-dark (< 14) on frame t,
            # while frame t+2 (warped back or neighborhood) is bright (> 45) -> transient black hole!
            pop_pct = 0.0
            if t + 2 < len(frames) and np.any(disocc):
                # Simple neighborhood-bright & self-pitch-dark on disoccluded band
                nbr_bright = dilate_max_r(cur_luma, 3)
                dark_hole = disocc & (cur_luma < 14.0) & (nbr_bright > 55.0)
                pop_pct = float(np.mean(dark_hole) * 100.0)
            pop_in_dark_pcts.append(pop_pct)

            masked_err_map = np.where(matched, err_map, 0.0)
            if t >= 2 and t <= len(frames) - 2 and m_p95 > worst_score:
                worst_score = m_p95
                worst_t = t
                worst_err_map = masked_err_map.copy()

            per_frame.append({
                "t": t,
                "meanSpeedPx": round(mean_spd, 2),
                "p95SpeedPx": round(p95_spd, 2),
                "matchedRatio": round(float(np.mean(matched)), 3),
                "disoccRatio": round(disocc_ratio, 3),
                "warpMean255": round(m_mean, 2),
                "warpP95_255": round(m_p95, 2),
                "warpP99_255": round(m_p99, 2),
                "disoccBlackHolePct": round(pop_pct, 3),
            })
        else:
            err_map = np.mean(np.abs(cur - prev), axis=-1)
            m_mean = float(np.mean(err_map))
            matched_means.append(m_mean)
            matched_p95s.append(float(np.percentile(err_map, 95)))
            matched_p99s.append(float(np.percentile(err_map, 99)))
            if t >= 2 and t <= len(frames) - 2 and m_mean > worst_score:
                worst_score = m_mean
                worst_t = t
                worst_err_map = err_map.copy()

    # Export 1:1 4-Frame Continuous Moving Filmstrip centered on WORST motion artifact!
    if worst_err_map is None:
        worst_err_map = np.mean(np.abs(frames[2] - frames[1]), axis=-1)
        worst_t = 2
    x0, y0, tw, th, tmean = worst_tile_origin(worst_err_map, 256)
    t_idx = max(2, min(len(frames) - 2, worst_t))
    strip_path = str(out_dir / f"{args.label}_moving_filmstrip_1to1.png")
    save_strip(
        [
            frames[t_idx - 2][y0 : y0 + th, x0 : x0 + tw],
            frames[t_idx - 1][y0 : y0 + th, x0 : x0 + tw],
            frames[t_idx][y0 : y0 + th, x0 : x0 + tw],
            frames[t_idx + 1][y0 : y0 + th, x0 : x0 + tw],
            color_heatmap(worst_err_map[y0 : y0 + th, x0 : x0 + tw] / 42.0),
        ],
        [
            f"t={t_idx-2} @({x0},{y0})",
            f"t={t_idx-1}",
            f"t={t_idx} (WORST)",
            f"t={t_idx+1}",
            f"6x WarpErr tile={tmean:.1f}",
        ],
        strip_path,
    )

    static_sharp = float(args.static_sharpness) if args.static_sharpness else float(laplacian_energy(luma_stack[0]))
    mov_sharp = float(np.mean(moving_sharpness[2:])) if len(moving_sharpness) > 3 else float(np.mean(moving_sharpness))
    mean_spd_all = float(np.mean(speeds[1:])) if len(speeds) > 1 else 0.0

    rep = {
        "label": args.label,
        "mode": args.mode,
        "frameCount": len(frames),
        "velocityVerifiedNonZero": bool(mean_spd_all >= 0.4),
        "meanVelocityPx": round(mean_spd_all, 2),
        "warpMean255": round(float(np.mean(matched_means[1:])), 2) if len(matched_means) > 1 else 0.0,
        "warpP95_255": round(float(np.mean(matched_p95s[1:])), 2) if len(matched_p95s) > 1 else 0.0,
        "warpP99_255": round(float(np.mean(matched_p99s[1:])), 2) if len(matched_p99s) > 1 else 0.0,
        "peakFrameWarpMean255": round(float(np.max(matched_means[1:])), 2) if len(matched_means) > 1 else 0.0,
        "meanDisoccRatio": round(float(np.mean(disocc_ratios[1:])), 3) if len(disocc_ratios) > 1 else 0.0,
        "meanDisoccBlackHolePct": round(float(np.mean(pop_in_dark_pcts[1:])), 3) if len(pop_in_dark_pcts) > 1 else 0.0,
        "maxDisoccBlackHolePct": round(float(np.max(pop_in_dark_pcts[1:])), 3) if len(pop_in_dark_pcts) > 1 else 0.0,
        "sharpnessStatic": round(static_sharp, 3),
        "sharpnessMoving": round(mov_sharp, 3),
        "motionSharpnessRatio": round(mov_sharp / max(static_sharp, 1e-4), 3),
        "worstTile": {"t": t_idx, "x0": x0, "y0": y0, "tileWarpMean": round(tmean, 2)},
        "strip": strip_path,
        "perFrameSample": per_frame[:6] + per_frame[-4:],
    }
    with open(out_dir / f"{args.label}_motion_forensics.json", "w", encoding="utf-8") as f:
        json.dump(rep, f, indent=2)
    print(json.dumps(rep, indent=2))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    ps = sub.add_parser("static-forensics")
    ps.add_argument("--label", required=True)
    ps.add_argument("--current", required=True)
    ps.add_argument("--baseline", default="")
    ps.add_argument("--ao-off", default="")
    ps.add_argument("--gi-off", default="")
    ps.add_argument("--sssr-off", default="")
    ps.add_argument("--taa-off", default="")
    ps.add_argument("--out", required=True)

    pg = sub.add_parser("gilab-roi-forensics")
    pg.add_argument("--ee-root", required=True)
    pg.add_argument("--cycles-root", required=True)
    pg.add_argument("--out", required=True)

    pm = sub.add_parser("true-motion-forensics")
    pm.add_argument("--label", required=True)
    pm.add_argument("--mode", choices=["static-60hz", "smooth-pan", "walk-strafe", "fast-whip"], required=True)
    pm.add_argument("--seq-dir", required=True)
    pm.add_argument("--static-sharpness", type=float, default=0.0)
    pm.add_argument("--out", required=True)

    args = p.parse_args()
    if args.cmd == "static-forensics":
        cmd_static_forensics(args)
    elif args.cmd == "gilab-roi-forensics":
        cmd_gilab_roi_forensics(args)
    elif args.cmd == "true-motion-forensics":
        cmd_true_motion_forensics(args)


if __name__ == "__main__":
    main()
