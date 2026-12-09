#!/usr/bin/env python3
"""
EEngine Layer 1 & Layer 2 Visual / HDR-FLIP / Anti-Myopia Microscope / ColorVideoVDP / Motion-Warp / PyIQA Engine.

Subcommands:
  pack-exr       Convert ECP v2 capture_aov_float JSON -> multi-layer Linear EXR + float math stats JSON
  compare-aov    Compare Cycles AOV EXR vs EEngine AOV EXR via NVIDIA HDR-FLIP/LDR-FLIP + Top-5 1:1 256x256 microscopes
  temporal-audit Analyze a 60fps sequence via ColorVideoVDP (CUDA), Motion-Warp residual (velocity+depth+instance_id), and PyIQA
"""
import argparse
import base64
import json
import math
import os
import sys
import warnings

warnings.filterwarnings("ignore")

import cv2
import numpy as np
import OpenEXR
from PIL import Image, ImageDraw
import flip_evaluator


# ── Helpers: EXR I/O & Tonemapping ──────────────────────────────────────────

SCALAR_GRAY_CHANNELS = {"ao", "sun_shadow", "gi_sky_vis"}


def decode_ecp_channel(ch_obj, ch_name=""):
    if not ch_obj or not ch_obj.get("available") or not ch_obj.get("dataBase64"):
        return None
    w = int(ch_obj["width"])
    h = int(ch_obj["height"])
    comps = int(ch_obj.get("components", 4))
    dtype_str = ch_obj.get("dtype", "float16")
    raw = base64.b64decode(ch_obj["dataBase64"])
    if dtype_str == "float16":
        arr = np.frombuffer(raw, dtype=np.float16).astype(np.float32)
    elif dtype_str == "float32":
        arr = np.frombuffer(raw, dtype=np.float32).copy()
    elif dtype_str == "uint32":
        arr = np.frombuffer(raw, dtype=np.uint32).copy()
    else:
        raise ValueError(f"Unsupported dtype: {dtype_str}")
    if comps == 1:
        return arr.reshape((h, w))
    out = arr.reshape((h, w, comps))
    # ECP scalar channels (ao, sun_shadow, gi_sky_vis) store the scalar factor in .r
    # (note: ao.g may carry bent-normal/confidence metadata, NOT green RGB). Always replicate .r -> RGB.
    if ch_name in SCALAR_GRAY_CHANNELS and comps >= 3:
        r = out[:, :, 0]
        out = np.stack([r, r, r, out[:, :, 3] if comps >= 4 else np.ones_like(r)], axis=-1)
    return out


def write_multilayer_exr(path, channels_dict):
    """Write multi-layer EXR using OpenEXR 3.5+ File API (aligning half-res channels to full-res)."""
    # Pick target (H, W) from linear_hdr or the largest spatial layer
    target_h, target_w = 0, 0
    if "linear_hdr" in channels_dict and channels_dict["linear_hdr"] is not None:
        target_h, target_w = channels_dict["linear_hdr"].shape[:2]
    else:
        for arr in channels_dict.values():
            if arr is not None and arr.shape[0] * arr.shape[1] > target_h * target_w:
                target_h, target_w = arr.shape[:2]

    exr_channels = {}
    for name, arr in channels_dict.items():
        if arr is None:
            continue
        cur = arr
        if cur.shape[0] != target_h or cur.shape[1] != target_w:
            interp = cv2.INTER_NEAREST if (name == "instance_id" or cur.dtype == np.uint32) else cv2.INTER_LINEAR
            cur = cv2.resize(cur.astype(np.float32), (target_w, target_h), interpolation=interp)
        if cur.dtype == np.uint32:
            exr_channels[name] = np.ascontiguousarray(cur.astype(np.float32))
        elif cur.ndim == 2:
            exr_channels[name] = np.ascontiguousarray(cur.astype(np.float32))
        elif cur.ndim == 3 and cur.shape[2] >= 3:
            rgb = cur[:, :, :3]
            if name in ("depth_linear", "velocity"):
                exr_channels[name] = np.ascontiguousarray(rgb, dtype=np.float32)
            else:
                exr_channels[name] = np.ascontiguousarray(rgb, dtype=np.float16)
        else:
            exr_channels[name] = np.ascontiguousarray(cur, dtype=np.float32)
    header = {"compression": OpenEXR.ZIP_COMPRESSION, "type": OpenEXR.scanlineimage}
    with OpenEXR.File(header, exr_channels) as outfile:
        outfile.write(path)


def read_exr_layers(path):
    """Read multi-layer/multi-part EXR (supports Blender 3/4 short names, Blender 5.x full names, and EEngine flat layers)."""
    aliases = {
        "Diffuse Direct": "DiffDir",
        "Diffuse Indirect": "DiffInd",
        "Diffuse Color": "DiffCol",
        "Glossy Direct": "GlossDir",
        "Glossy Indirect": "GlossInd",
        "Glossy Color": "GlossCol",
        "Ambient Occlusion": "AO",
        "ContactAO_1m2": "ContactAO_1m2",
        "Emission": "Emit",
    }
    layers = {}
    with OpenEXR.File(path) as infile:
        for part in infile.parts:
            part_name = ""
            try:
                part_name = part.name() or ""
            except Exception:
                part_name = ""
            chs = part.channels
            # Handle split X/Y/Z channels inside a part (e.g., Blender 5.3 ViewLayer.Normal.{X,Y,Z})
            ch_keys = list(chs.keys())
            if len(ch_keys) == 3 and all(k.endswith(suf) for k, suf in zip(sorted(ch_keys), (".X", ".Y", ".Z"))):
                sk = sorted(ch_keys)
                stacked = np.stack([np.array(chs[k].pixels, dtype=np.float32) for k in sk], axis=-1)
                short = part_name.split(".")[-1] if "." in part_name else part_name
                if short:
                    layers[short] = stacked
                    if short in aliases:
                        layers[aliases[short]] = stacked
                continue
            for ch_name, ch_obj in chs.items():
                arr = np.array(ch_obj.pixels, dtype=np.float32)
                short = ch_name.split(".")[-1] if "." in ch_name else ch_name
                # Blender 5.x single-channel Shader AOV parts (e.g., part='ViewLayer.ContactAO_1m2', ch='ViewLayer.ContactAO_1m2.X')
                part_short = part_name.split(".")[-1] if "." in part_name else part_name
                if len(ch_keys) == 1 and part_short and short in ("X", "Y", "Z", "V", "R", "Value"):
                    layers[part_short] = arr
                    if part_short in aliases and aliases[part_short] not in layers:
                        layers[aliases[part_short]] = arr
                layers[ch_name] = arr
                if short not in layers:
                    layers[short] = arr
                if short in aliases and aliases[short] not in layers:
                    layers[aliases[short]] = arr
    return layers


def ensure_rgb(arr):
    if arr is None:
        return None
    if arr.ndim == 2:
        return np.stack([arr, arr, arr], axis=-1).astype(np.float32)
    if arr.shape[2] == 1:
        return np.repeat(arr, 3, axis=-1).astype(np.float32)
    if arr.shape[2] >= 3:
        return np.ascontiguousarray(arr[:, :, :3], dtype=np.float32)
    return arr.astype(np.float32)


def resize_to(img, target_w, target_h):
    if img.shape[1] == target_w and img.shape[0] == target_h:
        return img
    return cv2.resize(img, (target_w, target_h), interpolation=cv2.INTER_LINEAR)


def linear_to_srgb_u8(rgb_lin, exposure=1.0, aces=True):
    x = np.nan_to_num(rgb_lin * exposure, nan=0.0, posinf=65504.0, neginf=0.0)
    x = np.maximum(x, 0.0)
    if aces:
        # Narkowicz ACES filmic for clear visual inspection of HDR crops
        a, b, c, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
        x = np.clip((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0)
    else:
        x = np.clip(x, 0.0, 1.0)
    srgb = np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 1e-12), 1.0 / 2.4) - 0.055)
    return np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)


def float_channel_stats(arr, name):
    a = np.asarray(arr, dtype=np.float32)
    nan_count = int(np.isnan(a).sum())
    inf_count = int(np.isinf(a).sum())
    finite = a[np.isfinite(a)]
    neg_count = int((finite < 0.0).sum())
    if finite.size == 0:
        return {"name": name, "shape": list(a.shape), "nanCount": nan_count, "infCount": inf_count, "negCount": neg_count}
    if a.ndim == 3 and a.shape[2] >= 3:
        rgb = np.nan_to_num(a[:, :, :3], nan=0.0, posinf=0.0, neginf=0.0)
        luma = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
        luma_f = luma[np.isfinite(luma)]
    else:
        luma_f = finite
    return {
        "name": name,
        "shape": list(a.shape),
        "nanCount": nan_count,
        "infCount": inf_count,
        "negCount": neg_count,
        "min": round(float(finite.min()), 6),
        "max": round(float(finite.max()), 6),
        "mean": round(float(finite.mean()), 6),
        "lumaMean": round(float(luma_f.mean()), 6),
        "lumaP50": round(float(np.percentile(luma_f, 50)), 6),
        "lumaP95": round(float(np.percentile(luma_f, 95)), 6),
        "lumaP99": round(float(np.percentile(luma_f, 99)), 6),
    }


def extract_top_k_error_tiles(error_map, tile_size=256, top_k=5):
    """Find Top-K non-overlapping worst error tiles using integral image (exact O(W*H))."""
    h, w = error_map.shape
    ts = min(tile_size, h, w)
    # Integral image for fast mean error over every ts x ts window
    integ = cv2.integral(error_map.astype(np.float64))
    # Window sums for top-left (y, x)
    win_sums = integ[ts:, ts:] - integ[:-ts, ts:] - integ[ts:, :-ts] + integ[:-ts, :-ts]
    win_means = win_sums / float(ts * ts)

    picked = []
    masked = win_means.copy()
    for rank in range(top_k):
        flat_idx = int(np.argmax(masked))
        best_val = float(masked.flat[flat_idx])
        if best_val <= 0.0 or not math.isfinite(best_val):
            break
        y0, x0 = divmod(flat_idx, masked.shape[1])
        patch = error_map[y0 : y0 + ts, x0 : x0 + ts]
        py_local, px_local = divmod(int(np.argmax(patch)), ts)
        picked.append({
            "rank": rank + 1,
            "x0": int(x0),
            "y0": int(y0),
            "size": int(ts),
            "centerPixel": [int(x0 + ts // 2), int(y0 + ts // 2)],
            "peakPixel": [int(x0 + px_local), int(y0 + py_local)],
            "tileMeanError": round(float(best_val), 5),
            "tileP95Error": round(float(np.percentile(patch, 95)), 5),
            "tilePeakError": round(float(patch.max()), 5),
        })
        # Suppress overlapping windows (non-maximum suppression with 0.65 * ts margin)
        margin = int(ts * 0.75)
        sy0 = max(0, y0 - margin)
        sy1 = min(masked.shape[0], y0 + margin + 1)
        sx0 = max(0, x0 - margin)
        sx1 = min(masked.shape[1], x0 + margin + 1)
        masked[sy0:sy1, sx0:sx1] = -1.0
    return picked


def save_microscope_triptych(ref_u8, test_u8, heat_u8, tile, out_path, label_text):
    """Export exact 1:1 native-resolution 256x256 triptych: [Ref | Test | FLIP Heat] with header."""
    x0, y0, ts = tile["x0"], tile["y0"], tile["size"]
    c_ref = ref_u8[y0 : y0 + ts, x0 : x0 + ts]
    c_tst = test_u8[y0 : y0 + ts, x0 : x0 + ts]
    c_hm = heat_u8[y0 : y0 + ts, x0 : x0 + ts]
    # Mark peak error pixel with small cyan crosshair on heatmap
    px = tile["peakPixel"][0] - x0
    py = tile["peakPixel"][1] - y0
    c_hm_marked = c_hm.copy()
    if 0 <= px < ts and 0 <= py < ts:
        cv2.drawMarker(c_hm_marked, (px, py), (0, 255, 255), markerType=cv2.MARKER_CROSS, markerSize=11, thickness=1)

    header_h = 26
    canvas = np.zeros((ts + header_h, ts * 3 + 4, 3), dtype=np.uint8)
    canvas[:, :] = (24, 24, 28)
    canvas[header_h:, 0:ts] = c_ref
    canvas[header_h:, ts + 2 : ts * 2 + 2] = c_tst
    canvas[header_h:, ts * 2 + 4 : ts * 3 + 4] = c_hm_marked

    pil = Image.fromarray(canvas)
    draw = ImageDraw.Draw(pil)
    draw.text((6, 5), f"Ref (Cycles) | {label_text}", fill=(235, 235, 240))
    draw.text((ts + 8, 5), f"Test (EEngine) @ ({x0},{y0}) {ts}x{ts} 1:1", fill=(235, 235, 240))
    draw.text((ts * 2 + 10, 5), f"FLIP mean={tile['tileMeanError']:.3f} peak=({tile['peakPixel'][0]},{tile['peakPixel'][1]})", fill=(255, 220, 120))
    pil.save(out_path)


# ── Subcommand 1: pack-exr ──────────────────────────────────────────────────

def cmd_pack_exr(args):
    with open(args.input, "r", encoding="utf-8") as f:
        doc = json.load(f)
    os.makedirs(args.out, exist_ok=True)
    raw_channels = doc.get("channels", {})
    decoded = {}
    stats = {}
    for ch_name, ch_obj in raw_channels.items():
        arr = decode_ecp_channel(ch_obj, ch_name)
        if arr is None:
            stats[ch_name] = {"available": False, "reason": ch_obj.get("reason", "unavailable")}
            continue
        decoded[ch_name] = arr
        stats[ch_name] = float_channel_stats(arr, ch_name)

    exr_path = os.path.join(args.out, "eengine_aov.exr")
    if decoded:
        write_multilayer_exr(exr_path, decoded)

    # Save ACES tonemapped preview of linear_hdr if present
    preview_path = None
    if "linear_hdr" in decoded:
        preview_path = os.path.join(args.out, "eengine_preview.png")
        u8 = linear_to_srgb_u8(ensure_rgb(decoded["linear_hdr"]), exposure=float(args.exposure), aces=True)
        Image.fromarray(u8).save(preview_path)

    # Compute direct/indirect energy diagnostics when channels exist
    energy = {}
    if "linear_hdr" in decoded and "indirect_diffuse" in decoded:
        hdr_mean = stats["linear_hdr"].get("lumaMean", 0.0)
        gi_mean = stats["indirect_diffuse"].get("lumaMean", 0.0)
        energy["giToHdrRatio"] = round(gi_mean / max(hdr_mean, 1e-6), 4)
    if "linear_hdr" in decoded and "indirect_specular" in decoded:
        hdr_mean = stats["linear_hdr"].get("lumaMean", 0.0)
        sssr_mean = stats["indirect_specular"].get("lumaMean", 0.0)
        energy["sssrToHdrRatio"] = round(sssr_mean / max(hdr_mean, 1e-6), 4)

    summary = {
        "protocol": doc.get("protocol"),
        "frameCount": doc.get("frameCount"),
        "preExposure": doc.get("preExposure"),
        "displayExposure": doc.get("displayExposure"),
        "exrPath": exr_path if decoded else None,
        "previewPngPath": preview_path,
        "channels": stats,
        "energyRatios": energy,
    }
    report_path = os.path.join(args.out, "eengine_aov_stats.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    print(json.dumps(summary, indent=2))


# ── Subcommand 2: compare-aov ───────────────────────────────────────────────

def convert_blender_normal_to_eengine(n_b):
    """Blender world normal (x, y, z) -> EEngine Y-up world normal (x, z, -y)."""
    out = np.empty_like(n_b)
    out[:, :, 0] = n_b[:, :, 0]
    out[:, :, 1] = n_b[:, :, 2]
    out[:, :, 2] = -n_b[:, :, 1]
    return out


def cmd_compare_aov(args):
    os.makedirs(args.out, exist_ok=True)
    ref_layers = read_exr_layers(args.ref)
    test_layers = read_exr_layers(args.test)

    # Prefer finite-radius 1.2 m ContactAO_1m2 and pure BaseColor Shader AOVs when rendered by Cycles
    ao_ref_pass = "ContactAO_1m2" if "ContactAO_1m2" in ref_layers else "AO"
    albedo_ref_pass = "BaseColor" if "BaseColor" in ref_layers else "DiffCol"

    # Canonical AOV pairs: (audit_key, cycles_pass, eengine_channel, mode, is_normal)
    if args.direct_only:
        pairs = [
            ("direct_lighting", "__SYNTH_DIRECT__", "linear_hdr", "HDR", False),
            ("albedo", albedo_ref_pass, "albedo", "LDR", False),
            ("normal", "Normal", "normal", "LDR", True),
        ]
    else:
        pairs = [
            ("combined_hdr", "Combined", "linear_hdr", "HDR", False),
            ("indirect_diffuse_gi", "DiffInd", "indirect_diffuse", "HDR", False),
            ("indirect_specular_sssr", "GlossInd", "indirect_specular", "HDR", False),
            ("ambient_occlusion", ao_ref_pass, "ao", "LDR", False),
            ("albedo", albedo_ref_pass, "albedo", "LDR", False),
            ("normal", "Normal", "normal", "LDR", True),
            ("emissive", "Emit", "emissive", "HDR", False),
        ]

    # Note: Blender Cycles DiffInd is illumination (without DiffCol multiplied!) OR DiffInd * DiffCol = radiance!
    # In Cycles: Combined = (DiffDir + DiffInd) * DiffCol + (GlossDir + GlossInd) * GlossCol + Emit.
    diff_col_ref = ensure_rgb(ref_layers.get("DiffCol"))
    gloss_col_ref = ensure_rgb(ref_layers.get("GlossCol"))
    if "DiffDir" in ref_layers and "GlossDir" in ref_layers and diff_col_ref is not None:
        dd = ensure_rgb(ref_layers["DiffDir"]) * diff_col_ref
        gd = ensure_rgb(ref_layers["GlossDir"]) * (gloss_col_ref if gloss_col_ref is not None else 1.0)
        ref_layers["__SYNTH_DIRECT__"] = dd + gd

    channel_reports = []
    microscopes_dir = os.path.join(args.out, "microscopes")
    os.makedirs(microscopes_dir, exist_ok=True)

    for key, ref_name, test_name, mode, is_normal in pairs:
        if ref_name not in ref_layers or test_name not in test_layers:
            channel_reports.append({
                "aov": key,
                "refPass": ref_name,
                "testChannel": test_name,
                "available": False,
                "reason": f"Missing {'ref:' + ref_name if ref_name not in ref_layers else 'test:' + test_name}",
            })
            continue

        ref_arr = ensure_rgb(ref_layers[ref_name])
        test_arr = ensure_rgb(test_layers[test_name])
        # Guard against single-channel AO EXRs where .r is scalar AO and .g carries confidence/metadata
        if key == "ambient_occlusion":
            if float(np.abs(test_arr[:, :, 0] - test_arr[:, :, 1]).mean()) > 0.05 or float(np.abs(test_arr[:, :, 2]).max()) < 1e-4:
                test_arr = np.repeat(test_arr[:, :, 0:1], 3, axis=-1)
            if float(np.abs(ref_arr[:, :, 1]).max()) < 1e-6 and float(np.abs(ref_arr[:, :, 2]).max()) < 1e-6:
                ref_arr = np.repeat(ref_arr[:, :, 0:1], 3, axis=-1)

        if ref_name == "DiffInd" and diff_col_ref is not None:
            ref_arr = ref_arr * diff_col_ref
        elif ref_name == "GlossInd" and gloss_col_ref is not None:
            ref_arr = ref_arr * gloss_col_ref

        if is_normal:
            ref_arr = convert_blender_normal_to_eengine(ref_arr)
            # Map [-1, 1] unit normals -> [0, 1] for LDR-FLIP
            ref_eval = np.clip(ref_arr * 0.5 + 0.5, 0.0, 1.0)
            test_eval = np.clip(test_arr * 0.5 + 0.5, 0.0, 1.0)
        else:
            ref_eval = np.nan_to_num(ref_arr, nan=0.0, posinf=65504.0, neginf=0.0)
            test_eval = np.nan_to_num(test_arr, nan=0.0, posinf=65504.0, neginf=0.0)
            if mode == "LDR":
                ref_eval = np.clip(ref_eval, 0.0, 1.0)
                test_eval = np.clip(test_eval, 0.0, 1.0)
            else:
                ref_eval = np.maximum(ref_eval, 0.0)
                test_eval = np.maximum(test_eval, 0.0)

        h, w = ref_eval.shape[:2]
        test_eval = resize_to(test_eval, w, h)

        # Evaluate NVIDIA FLIP (HDR-FLIP on linear radiance, LDR-FLIP on [0,1] buffers)
        flip_params_in = {}
        if mode == "HDR":
            ref_max = float(ref_eval.max())
            tst_max = float(test_eval.max())
            if ref_max < 1e-6 and tst_max < 1e-6:
                flip_err = np.zeros((h, w), dtype=np.float32)
                mean_flip = 0.0
                heat_u8 = np.zeros((h, w, 3), dtype=np.uint8)
                flip_params_in = None
            elif ref_max < 1e-5 or float(np.percentile(ref_eval, 99.5)) <= float(np.percentile(ref_eval, 50)) + 1e-6:
                # Flat/near-zero HDR reference: provide explicit exposure range so HDR-FLIP auto-exposure won't invert
                flip_params_in = {"startExposure": -6.0, "stopExposure": 2.0, "numExposures": 9}

        if flip_params_in is not None:
            flip_map_rgb, mean_flip, _ = flip_evaluator.evaluate(
                ref_eval.astype(np.float32),
                test_eval.astype(np.float32),
                mode,
                inputsRGB=False,
                applyMagma=False,
                computeMeanError=True,
                parameters=flip_params_in,
            )
            flip_err = flip_map_rgb[:, :, 0] if flip_map_rgb.ndim == 3 else flip_map_rgb
            flip_err = np.nan_to_num(flip_err, nan=1.0, posinf=1.0, neginf=0.0)

            heat_rgb, _, _ = flip_evaluator.evaluate(
                ref_eval.astype(np.float32),
                test_eval.astype(np.float32),
                mode,
                inputsRGB=False,
                applyMagma=True,
                computeMeanError=False,
                parameters=flip_params_in,
            )
            heat_u8 = np.clip(np.round(heat_rgb * 255.0), 0, 255).astype(np.uint8)

        # Compute energy / luminance ratio
        ref_luma = 0.2126 * ref_eval[:, :, 0] + 0.7152 * ref_eval[:, :, 1] + 0.0722 * ref_eval[:, :, 2]
        tst_luma = 0.2126 * test_eval[:, :, 0] + 0.7152 * test_eval[:, :, 1] + 0.0722 * test_eval[:, :, 2]
        ref_mean = float(ref_luma.mean())
        tst_mean = float(tst_luma.mean())
        energy_ratio = tst_mean / max(ref_mean, 1e-6)

        # Cosine error for normals
        extra = {}
        if is_normal:
            r_len = np.linalg.norm(ref_arr, axis=-1, keepdims=True)
            t_len = np.linalg.norm(resize_to(test_arr, w, h), axis=-1, keepdims=True)
            valid = (r_len[:, :, 0] > 0.5) & (t_len[:, :, 0] > 0.5)
            if valid.any():
                rn = ref_arr / np.maximum(r_len, 1e-6)
                tn = resize_to(test_arr, w, h) / np.maximum(t_len, 1e-6)
                dots = np.clip(np.sum(rn * tn, axis=-1)[valid], -1.0, 1.0)
                deg = np.degrees(np.arccos(dots))
                extra["normalAngleDegMean"] = round(float(deg.mean()), 3)
                extra["normalAngleDegP95"] = round(float(np.percentile(deg, 95)), 3)

        # Generate Top-5 1:1 256x256 microscopes for key visual channels
        tiles = extract_top_k_error_tiles(flip_err, tile_size=int(args.tile_size), top_k=int(args.top_k))
        if key in ("combined_hdr", "direct_lighting", "indirect_diffuse_gi", "indirect_specular_sssr", "ambient_occlusion", "albedo", "normal"):
            # Auto-exposure visual preview scale based on reference median for clear visual comparison
            vis_exp = 0.35 / max(float(np.percentile(ref_luma, 75)), 0.05) if mode == "HDR" else 1.0
            ref_u8 = linear_to_srgb_u8(ref_eval, exposure=vis_exp, aces=(mode == "HDR"))
            tst_u8 = linear_to_srgb_u8(test_eval, exposure=vis_exp, aces=(mode == "HDR"))
            for tile in tiles:
                crop_file = os.path.join(microscopes_dir, f"{key}_rank{tile['rank']}_x{tile['x0']}_y{tile['y0']}.png")
                save_microscope_triptych(ref_u8, tst_u8, heat_u8, tile, crop_file, key)
                tile["microscopePng"] = crop_file
            # Save full-frame heatmap PNG
            hm_path = os.path.join(args.out, f"flip_heat_{key}.png")
            Image.fromarray(heat_u8).save(hm_path)
            extra["heatmapPng"] = hm_path

        channel_reports.append({
            "aov": key,
            "refPass": ref_name,
            "testChannel": test_name,
            "mode": mode,
            "available": True,
            "resolution": [w, h],
            "flipMean": round(float(mean_flip), 5),
            "flipMedian": round(float(np.median(flip_err)), 5),
            "flipP75": round(float(np.percentile(flip_err, 75)), 5),
            "flipP95": round(float(np.percentile(flip_err, 95)), 5),
            "flipP99": round(float(np.percentile(flip_err, 99)), 5),
            "refMeanLuma": round(ref_mean, 5),
            "testMeanLuma": round(tst_mean, 5),
            "energyRatio": round(energy_ratio, 4),
            "topErrorTiles": tiles,
            **extra,
        })

    # Optional PyIQA on tonemapped Combined HDR
    iqa_scores = {}
    if args.iqa and "Combined" in ref_layers and "linear_hdr" in test_layers:
        try:
            import torch
            import pyiqa
            device = "cuda" if torch.cuda.is_available() else "cpu"
            ref_c = ensure_rgb(ref_layers["Combined"])
            tst_c = resize_to(ensure_rgb(test_layers["linear_hdr"]), ref_c.shape[1], ref_c.shape[0])
            ref_luma = 0.2126 * ref_c[:, :, 0] + 0.7152 * ref_c[:, :, 1] + 0.0722 * ref_c[:, :, 2]
            vis_exp = 0.35 / max(float(np.percentile(ref_luma, 75)), 0.05)
            ref_srgb = linear_to_srgb_u8(ref_c, vis_exp, True).astype(np.float32) / 255.0
            tst_srgb = linear_to_srgb_u8(tst_c, vis_exp, True).astype(np.float32) / 255.0
            t_ref = torch.from_numpy(ref_srgb).permute(2, 0, 1).unsqueeze(0).to(device)
            t_tst = torch.from_numpy(tst_srgb).permute(2, 0, 1).unsqueeze(0).to(device)
            for metric_name in ("lpips", "dists", "niqe"):
                try:
                    m = pyiqa.create_metric(metric_name, device=device)
                    with torch.no_grad():
                        val = float(m(t_tst, t_ref).item()) if metric_name != "niqe" else float(m(t_tst).item())
                    iqa_scores[metric_name] = round(val, 5)
                except Exception as exc:
                    iqa_scores[metric_name] = f"err: {exc}"
            if device == "cuda":
                torch.cuda.empty_cache()
        except Exception as exc:
            iqa_scores["error"] = str(exc)

    ranked = sorted(
        [c for c in channel_reports if c.get("available")],
        key=lambda x: x["flipMean"],
        reverse=True,
    )
    by_aov = {c["aov"]: c for c in channel_reports if c.get("available")}
    normal_deg = by_aov.get("normal", {}).get("normalAngleDegMean")
    albedo_flip = by_aov.get("albedo", {}).get("flipMean")
    alignment_gate = {
        "normalAngleDegMean": normal_deg,
        "albedoFlipMean": albedo_flip,
        "normalPass": (normal_deg is not None and normal_deg < 1.5),
        "albedoPass": (albedo_flip is not None and albedo_flip < 0.04),
        "alignmentOk": (
            normal_deg is not None and normal_deg < 1.5 and albedo_flip is not None and albedo_flip < 0.04
        ),
    }
    out_report = {
        "refExr": args.ref,
        "testExr": args.test,
        "aoRefPassUsed": ao_ref_pass,
        "directOnlyMode": bool(args.direct_only),
        "alignmentGate": alignment_gate,
        "worstChannelRanking": [
            {
                "aov": c["aov"],
                "flipMean": c["flipMean"],
                "flipP95": c["flipP95"],
                "energyRatio": c["energyRatio"],
            }
            for c in ranked
        ],
        "channels": channel_reports,
        "pyiqa": iqa_scores,
    }
    report_path = os.path.join(args.out, "aov_flip_report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(out_report, f, indent=2)
    print(json.dumps(out_report, indent=2))


# ── Subcommand 3: temporal-audit (ColorVideoVDP + Motion-Warp + PyIQA) ──────

def load_sequence_frames(seq_dir):
    files = sorted(
        f for f in os.listdir(seq_dir)
        if f.lower().endswith(".png") and f.startswith("frame_")
    )
    frames = []
    for f in files:
        img = np.asarray(Image.open(os.path.join(seq_dir, f)).convert("RGB"), dtype=np.float32) / 255.0
        frames.append(img)
    return files, frames


def compute_motion_warp_residuals(seq_dir, frames):
    """
    Warp frame t-1 into frame t using EEngine's exact velocity + depth + instance_id buffers
    (saved as aov_NNN.json or .npz alongside frame_NNN.png) to separate true motion from
    temporal rendering artifacts (flicker, ghosting, boiling, MV error).
    """
    per_frame = []
    accum_err = None
    h, w = frames[0].shape[:2]

    for t in range(1, len(frames)):
        prev_img = frames[t - 1]
        curr_img = frames[t]
        vel_path = os.path.join(seq_dir, f"velocity_{t:03d}.npy")
        id_curr_path = os.path.join(seq_dir, f"instance_{t:03d}.npy")
        id_prev_path = os.path.join(seq_dir, f"instance_{t - 1:03d}.npy")
        depth_curr_path = os.path.join(seq_dir, f"depth_{t:03d}.npy")
        depth_prev_path = os.path.join(seq_dir, f"depth_{t - 1:03d}.npy")

        if os.path.isfile(vel_path):
            vel = np.load(vel_path)  # (Hv, Wv, 4): dx_px, dy_px, valid, is_dynamic
            if vel.shape[0] != h or vel.shape[1] != w:
                sx = w / float(vel.shape[1])
                sy = h / float(vel.shape[0])
                vel_resized = cv2.resize(vel, (w, h), interpolation=cv2.INTER_NEAREST)
                dx = vel_resized[:, :, 0] * sx
                dy = vel_resized[:, :, 1] * sy
                v_valid = vel_resized[:, :, 2] > 0.5
            else:
                dx = vel[:, :, 0]
                dy = vel[:, :, 1]
                v_valid = vel[:, :, 2] > 0.5
            grid_x, grid_y = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
            map_x = grid_x + dx
            map_y = grid_y + dy
            in_bounds = (map_x >= 0) & (map_x < w - 1) & (map_y >= 0) & (map_y < h - 1)
            warped_prev = cv2.remap(prev_img, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            mask = v_valid & in_bounds

            # Instance-ID disocclusion mask (strict same-instance match!)
            if os.path.isfile(id_curr_path) and os.path.isfile(id_prev_path):
                id_curr = np.load(id_curr_path)
                id_prev = np.load(id_prev_path)
                if id_curr.shape != (h, w):
                    id_curr = cv2.resize(id_curr.astype(np.float32), (w, h), interpolation=cv2.INTER_NEAREST).astype(np.uint32)
                    id_prev = cv2.resize(id_prev.astype(np.float32), (w, h), interpolation=cv2.INTER_NEAREST).astype(np.uint32)
                px_i = np.clip(np.round(map_x).astype(np.int32), 0, w - 1)
                py_i = np.clip(np.round(map_y).astype(np.int32), 0, h - 1)
                warped_id = id_prev[py_i, px_i]
                mask = mask & (id_curr != 0) & (id_curr == warped_id)

            # Depth continuity mask (< 5% relative depth jump)
            if os.path.isfile(depth_curr_path) and os.path.isfile(depth_prev_path):
                d_curr = np.load(depth_curr_path)
                d_prev = np.load(depth_prev_path)
                if d_curr.ndim == 3:
                    d_curr = d_curr[:, :, 0]
                    d_prev = d_prev[:, :, 0]
                if d_curr.shape != (h, w):
                    d_curr = cv2.resize(d_curr, (w, h), interpolation=cv2.INTER_NEAREST)
                    d_prev = cv2.resize(d_prev, (w, h), interpolation=cv2.INTER_NEAREST)
                px_i = np.clip(np.round(map_x).astype(np.int32), 0, w - 1)
                py_i = np.clip(np.round(map_y).astype(np.int32), 0, h - 1)
                warped_d = d_prev[py_i, px_i]
                rel_d = np.abs(d_curr - warped_d) / np.maximum(d_curr, 0.2)
                mask = mask & (d_curr > 0.0) & (rel_d < 0.08)

            mode = "engine-velocity-instance-warp"
        else:
            # Fallback to direct frame-to-frame difference (for static lock or sequences without MV)
            warped_prev = prev_img
            mask = np.ones((h, w), dtype=bool)
            mode = "direct-frame-diff"

        diff = np.mean(np.abs(curr_img - warped_prev), axis=-1) * 255.0
        masked_diff = np.where(mask, diff, 0.0)
        valid_vals = diff[mask]
        if accum_err is None:
            accum_err = masked_diff.astype(np.float64)
        else:
            accum_err += masked_diff.astype(np.float64)

        per_frame.append({
            "frame": t,
            "mode": mode,
            "validPixelRatio": round(float(mask.mean()), 4),
            "meanAbsDiff255": round(float(valid_vals.mean()), 4) if valid_vals.size else 0.0,
            "p95AbsDiff255": round(float(np.percentile(valid_vals, 95)), 4) if valid_vals.size else 0.0,
            "p99AbsDiff255": round(float(np.percentile(valid_vals, 99)), 4) if valid_vals.size else 0.0,
        })

    mean_err_map = (accum_err / max(1, len(per_frame))).astype(np.float32) if accum_err is not None else np.zeros((h, w), dtype=np.float32)
    return per_frame, mean_err_map


def cmd_temporal_audit(args):
    os.makedirs(args.out, exist_ok=True)
    files, frames = load_sequence_frames(args.seq_dir)
    if len(frames) < 2:
        raise ValueError(f"Need at least 2 frame_*.png images in {args.seq_dir}, found {len(frames)}")

    per_frame_warp, err_map = compute_motion_warp_residuals(args.seq_dir, frames)
    tiles = extract_top_k_error_tiles(err_map, tile_size=int(args.tile_size), top_k=int(args.top_k))

    # Export Top-5 1:1 temporal worst tiles from the peak residual frame
    peak_entry = max(per_frame_warp, key=lambda x: x["meanAbsDiff255"])
    peak_t = peak_entry["frame"]
    prev_u8 = np.clip(np.round(frames[peak_t - 1] * 255.0), 0, 255).astype(np.uint8)
    curr_u8 = np.clip(np.round(frames[peak_t] * 255.0), 0, 255).astype(np.uint8)
    err_norm = np.clip(err_map / max(float(np.percentile(err_map, 99)), 5.0), 0.0, 1.0)
    heat_bgr = cv2.applyColorMap((err_norm * 255.0).astype(np.uint8), cv2.COLORMAP_INFERNO)
    heat_u8 = cv2.cvtColor(heat_bgr, cv2.COLOR_BGR2RGB)
    micro_dir = os.path.join(args.out, "temporal_microscopes")
    os.makedirs(micro_dir, exist_ok=True)
    for tile in tiles:
        p = os.path.join(micro_dir, f"temporal_rank{tile['rank']}_x{tile['x0']}_y{tile['y0']}.png")
        save_microscope_triptych(prev_u8, curr_u8, heat_u8, tile, p, f"t={peak_t-1}->t={peak_t}")
        tile["microscopePng"] = p

    # ColorVideoVDP (SIGGRAPH 2024) spatiotemporal stability & flicker JOD
    cvvdp_result = {"available": False}
    try:
        import torch
        import pycvvdp

        device = torch.device("cuda" if torch.cuda.is_available() and not args.cpu else "cpu")
        # Convert sRGB frames to linear display radiance [0, 1] for ColorVideoVDP
        stack = np.stack(frames, axis=0)  # (T, H, W, 3)
        # If reference sequence provided, compare test vs reference; else compare sequence against temporal
        # median/stabilized baseline (static) or shifted-by-1 frame pair for flicker sensitivity!
        if args.ref_seq_dir and os.path.isdir(args.ref_seq_dir):
            _, ref_frames = load_sequence_frames(args.ref_seq_dir)
            n = min(len(frames), len(ref_frames))
            tst_np = np.stack(frames[:n], axis=0)
            ref_np = np.stack(ref_frames[:n], axis=0)
            cvvdp_mode = "full-reference-sequence"
        else:
            # Self-consistency: compare frame[1:] vs frame[0] (static) or vs warped prev (motion)
            tst_np = stack[1:]
            if args.static:
                ref_np = np.repeat(stack[:1], len(frames) - 1, axis=0)
                cvvdp_mode = "static-lock-vs-frame0"
            else:
                ref_np = stack[:-1]
                cvvdp_mode = "frame-to-frame-flicker"

        # Cap resolution slightly if > 1280x720 to stay well within 4 GB GTX 1650 Ti VRAM!
        t_cnt, h0, w0, _ = tst_np.shape
        max_frames_vram = min(t_cnt, int(args.max_cvvdp_frames))
        tst_np = tst_np[:max_frames_vram]
        ref_np = ref_np[:max_frames_vram]
        if w0 > 960:
            scale = 960.0 / w0
            nw, nh = 960, int(round(h0 * scale))
            tst_np = np.stack([cv2.resize(f, (nw, nh), interpolation=cv2.INTER_AREA) for f in tst_np], axis=0)
            ref_np = np.stack([cv2.resize(f, (nw, nh), interpolation=cv2.INTER_AREA) for f in ref_np], axis=0)

        # (B=1, C=3, F=T, H, W)
        t_tst = torch.from_numpy(tst_np).permute(3, 0, 1, 2).unsqueeze(0).to(device=device, dtype=torch.float32)
        t_ref = torch.from_numpy(ref_np).permute(3, 0, 1, 2).unsqueeze(0).to(device=device, dtype=torch.float32)

        metric = pycvvdp.cvvdp(display_name="standard_4k", heatmap=None, quiet=True, device=device)
        with torch.no_grad():
            q_jod, stats = metric.predict(t_tst, t_ref, dim_order="BCFHW", frames_per_second=float(args.fps))
        jod_val = float(q_jod.item())
        cvvdp_result = {
            "available": True,
            "device": str(device),
            "mode": cvvdp_mode,
            "framesEvaluated": int(max_frames_vram),
            "resolutionEvaluated": [int(tst_np.shape[2]), int(tst_np.shape[1])],
            "fps": float(args.fps),
            "jodScore": round(jod_val, 4),
            "jodLoss": round(10.0 - jod_val, 4),
        }
        del t_tst, t_ref, metric
        if device.type == "cuda":
            torch.cuda.empty_cache()
    except Exception as exc:
        cvvdp_result = {"available": False, "error": str(exc)}

    # No-reference PyIQA sharpness / naturalness on middle frame (NIQE + MUSIQ if cached)
    nr_iqa = {}
    if args.iqa:
        try:
            import torch
            import pyiqa
            device = "cuda" if torch.cuda.is_available() and not args.cpu else "cpu"
            mid = frames[len(frames) // 2]
            t_mid = torch.from_numpy(mid).permute(2, 0, 1).unsqueeze(0).to(device=device, dtype=torch.float32)
            for mname in ("niqe",):
                m = pyiqa.create_metric(mname, device=device)
                with torch.no_grad():
                    nr_iqa[mname] = round(float(m(t_mid).item()), 4)
            if device == "cuda":
                torch.cuda.empty_cache()
        except Exception as exc:
            nr_iqa["error"] = str(exc)

    means = [x["meanAbsDiff255"] for x in per_frame_warp]
    p95s = [x["p95AbsDiff255"] for x in per_frame_warp]
    report = {
        "sequenceDir": args.seq_dir,
        "frameCount": len(frames),
        "fps": float(args.fps),
        "motionWarp": {
            "mode": per_frame_warp[0]["mode"],
            "meanResidual255": round(float(np.mean(means)), 4),
            "maxFrameResidual255": round(float(np.max(means)), 4),
            "meanP95Residual255": round(float(np.mean(p95s)), 4),
            "peakFrame": peak_entry,
            "perFrame": per_frame_warp,
        },
        "colorVideoVdp": cvvdp_result,
        "noRefIqa": nr_iqa,
        "topErrorTiles": tiles,
    }
    report_path = os.path.join(args.out, "temporal_audit_report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


# ── Subcommand 4: diff-ablation (ON vs OFF linear physical delta) ───────────

def cmd_diff_ablation(args):
    os.makedirs(args.out, exist_ok=True)
    on_layers = read_exr_layers(args.on_exr)
    off_layers = read_exr_layers(args.off_exr)
    ch = args.channel
    if ch not in on_layers or ch not in off_layers:
        raise KeyError(f"Channel '{ch}' missing from ON ({list(on_layers.keys())}) or OFF ({list(off_layers.keys())})")
    on_arr = np.nan_to_num(ensure_rgb(on_layers[ch]), nan=0.0, posinf=65504.0, neginf=0.0)
    off_arr = np.nan_to_num(ensure_rgb(off_layers[ch]), nan=0.0, posinf=65504.0, neginf=0.0)
    h, w = on_arr.shape[:2]
    off_arr = resize_to(off_arr, w, h)

    delta = on_arr - off_arr
    abs_delta_luma = 0.2126 * np.abs(delta[:, :, 0]) + 0.7152 * np.abs(delta[:, :, 1]) + 0.0722 * np.abs(delta[:, :, 2])
    signed_luma = 0.2126 * delta[:, :, 0] + 0.7152 * delta[:, :, 1] + 0.0722 * delta[:, :, 2]
    on_luma = 0.2126 * on_arr[:, :, 0] + 0.7152 * on_arr[:, :, 1] + 0.0722 * on_arr[:, :, 2]
    off_luma = 0.2126 * off_arr[:, :, 0] + 0.7152 * off_arr[:, :, 1] + 0.0722 * off_arr[:, :, 2]

    tiles = extract_top_k_error_tiles(abs_delta_luma, tile_size=int(args.tile_size), top_k=int(args.top_k))
    vis_exp = 0.35 / max(float(np.percentile(on_luma, 75)), 0.05)
    on_u8 = linear_to_srgb_u8(np.maximum(on_arr, 0.0), exposure=vis_exp, aces=True)
    off_u8 = linear_to_srgb_u8(np.maximum(off_arr, 0.0), exposure=vis_exp, aces=True)
    scale = max(float(np.percentile(abs_delta_luma, 99)), 1e-4)
    heat_bgr = cv2.applyColorMap(np.clip(abs_delta_luma / scale * 255.0, 0, 255).astype(np.uint8), cv2.COLORMAP_INFERNO)
    heat_u8 = cv2.cvtColor(heat_bgr, cv2.COLOR_BGR2RGB)
    micro_dir = os.path.join(args.out, "ablation_microscopes")
    os.makedirs(micro_dir, exist_ok=True)
    for tile in tiles:
        p = os.path.join(micro_dir, f"ablation_{args.label}_rank{tile['rank']}_x{tile['x0']}_y{tile['y0']}.png")
        save_microscope_triptych(off_u8, on_u8, heat_u8, tile, p, f"OFF vs ON ({args.label})")
        tile["microscopePng"] = p
    hm_path = os.path.join(args.out, f"ablation_heat_{args.label}.png")
    Image.fromarray(heat_u8).save(hm_path)

    report = {
        "label": args.label,
        "channel": ch,
        "onExr": args.on_exr,
        "offExr": args.off_exr,
        "onMeanLuma": round(float(on_luma.mean()), 6),
        "offMeanLuma": round(float(off_luma.mean()), 6),
        "onToOffEnergyRatio": round(float(on_luma.mean()) / max(float(off_luma.mean()), 1e-6), 4),
        "signedDeltaMeanLuma": round(float(signed_luma.mean()), 6),
        "absDeltaMeanLuma": round(float(abs_delta_luma.mean()), 6),
        "absDeltaP95Luma": round(float(np.percentile(abs_delta_luma, 95)), 6),
        "absDeltaP99Luma": round(float(np.percentile(abs_delta_luma, 99)), 6),
        "pctPixelsBrightenedGt1Pct": round(float((signed_luma > 0.01 * np.maximum(off_luma, 0.01)).mean() * 100.0), 2),
        "pctPixelsDarkenedGt1Pct": round(float((signed_luma < -0.01 * np.maximum(off_luma, 0.01)).mean() * 100.0), 2),
        "heatmapPng": hm_path,
        "topDeltaTiles": tiles,
    }
    report_path = os.path.join(args.out, f"ablation_{args.label}.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


def main():
    parser = argparse.ArgumentParser(description="EEngine Layer 1 & Layer 2 Visual/Temporal Audit CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_pack = sub.add_parser("pack-exr")
    p_pack.add_argument("--input", required=True)
    p_pack.add_argument("--out", required=True)
    p_pack.add_argument("--exposure", type=float, default=1.0)

    p_cmp = sub.add_parser("compare-aov")
    p_cmp.add_argument("--ref", required=True, help="Cycles multi-layer EXR")
    p_cmp.add_argument("--test", required=True, help="EEngine multi-layer EXR")
    p_cmp.add_argument("--out", required=True)
    p_cmp.add_argument("--tile-size", type=int, default=256)
    p_cmp.add_argument("--top-k", type=int, default=5)
    p_cmp.add_argument("--iqa", action="store_true", default=False)
    p_cmp.add_argument("--direct-only", action="store_true", default=False)

    p_tmp = sub.add_parser("temporal-audit")
    p_tmp.add_argument("--seq-dir", required=True)
    p_tmp.add_argument("--ref-seq-dir", default=None)
    p_tmp.add_argument("--out", required=True)
    p_tmp.add_argument("--fps", type=float, default=60.0)
    p_tmp.add_argument("--static", action="store_true", default=False)
    p_tmp.add_argument("--tile-size", type=int, default=256)
    p_tmp.add_argument("--top-k", type=int, default=5)
    p_tmp.add_argument("--max-cvvdp-frames", type=int, default=16)
    p_tmp.add_argument("--iqa", action="store_true", default=False)
    p_tmp.add_argument("--cpu", action="store_true", default=False)

    p_abl = sub.add_parser("diff-ablation")
    p_abl.add_argument("--on", dest="on_exr", required=True)
    p_abl.add_argument("--off", dest="off_exr", required=True)
    p_abl.add_argument("--channel", default="linear_hdr")
    p_abl.add_argument("--label", default="ablation")
    p_abl.add_argument("--out", required=True)
    p_abl.add_argument("--tile-size", type=int, default=256)
    p_abl.add_argument("--top-k", type=int, default=5)

    args = parser.parse_args()
    if args.cmd == "pack-exr":
        cmd_pack_exr(args)
    elif args.cmd == "compare-aov":
        cmd_compare_aov(args)
    elif args.cmd == "temporal-audit":
        cmd_temporal_audit(args)
    elif args.cmd == "diff-ablation":
        cmd_diff_ablation(args)


if __name__ == "__main__":
    main()
