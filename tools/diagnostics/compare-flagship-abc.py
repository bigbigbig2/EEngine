#!/usr/bin/env python3
"""
R0.20 Flagship A <-> B <-> C Physical & Perceptual Parity Analyzer.

Implements docs/design/eengine-universal-rendering-2026-12-22.md §13.3:
  C - A = (C - B) + (B - A)
on the exact same resolution and linear Rec.709 scene-referred domain (plus matched SDR display domain
for FLIP & CVVDP JOD), alongside explicit Monte Carlo seed-pair self-noise floors (A_s0 vs A_s1 and
B_s0 vs B_s1).

Outputs per scene under .local/validation/R0.20/parity/<scene>/:
  - report.json
  - heatmap_A_vs_B.png, heatmap_B_vs_C.png, heatmap_A_vs_C.png
  - crop4x_A_B_C_worst.png (side-by-side 4x zoom on worst B-vs-C and A-vs-B ROI)
  - triptych_A_B_C.png (matched engine-display side-by-side overview)
"""
import argparse
import json
import os
import sys

# Allow importing packages from .local/tools/render-audit-site
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
SITE_DIR = os.path.join(REPO_ROOT, ".local/tools/render-audit-site")
if os.path.isdir(SITE_DIR) and SITE_DIR not in sys.path:
    sys.path.insert(0, SITE_DIR)

import cv2
import numpy as np

from lib.flagship_contract import validate_comparison, verify_outputs

flip = None
torch = None
pycvvdp = None


def load_f32(path, w, h):
    arr = np.fromfile(path, dtype="<f4")
    if arr.size != w * h * 3:
        raise ValueError(f"{path}: size {arr.size} != {w}*{h}*3")
    if not np.all(np.isfinite(arr)):
        raise ValueError(f"INVALID: nonfinite linear RGB: {path}")
    return arr.reshape(h, w, 3)


def load_png_rgb(path):
    raw = np.fromfile(path, dtype=np.uint8)
    bgr = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if bgr is None:
        raise FileNotFoundError(path)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def save_png_rgb(path, rgb):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise RuntimeError(f"Failed to encode PNG: {path}")
    buf.tofile(path)


def luma(rgb):
    return 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]


def linear_stats(ref, test):
    lr = luma(ref)
    lt = luma(test)
    diff_l = np.abs(lt - lr)
    diff_rgb = np.abs(test - ref)
    log_r = np.log2(np.maximum(lr, 1e-4))
    log_t = np.log2(np.maximum(lt, 1e-4))
    log_diff = np.abs(log_t - log_r)
    mean_r = float(np.mean(lr))
    mean_t = float(np.mean(lt))
    # 16x16 tile max error for worst ROI localization
    h, w = lr.shape
    # Include partial border tiles: ROI localization must use the same full pixel domain as the statistics.
    crop = np.array([[np.mean(log_diff[y:y + 16, x:x + 16]) for x in range(0, w, 16)] for y in range(0, h, 16)])
    wy, wx = np.unravel_index(np.argmax(crop), crop.shape)
    return {
        "refMeanLum": round(mean_r, 6),
        "testMeanLum": round(mean_t, 6),
        "lumRatio": round((mean_t + 1e-12) / (mean_r + 1e-12), 5),
        "meanAbsLum": round(float(np.mean(diff_l)), 6),
        "p95AbsLum": round(float(np.percentile(diff_l, 95)), 6),
        "p99AbsLum": round(float(np.percentile(diff_l, 99)), 6),
        "meanAbsRgb": round(float(np.mean(diff_rgb)), 6),
        "log2Mae": round(float(np.mean(log_diff)), 5),
        "log2Rmse": round(float(np.sqrt(np.mean(log_diff ** 2))), 5),
        "log2P95": round(float(np.percentile(log_diff, 95)), 5),
        "worstTile16": {"x": int(wx * 16), "y": int(wy * 16), "log2Mae": round(float(crop[wy, wx]), 4)},
    }


def scalar_error_stats(error_map):
    values = np.asarray(error_map, dtype=np.float64)
    if values.ndim == 3 and values.shape[2] == 1:
        values = values[:, :, 0]
    if values.ndim != 2 or not values.size or not np.all(np.isfinite(values)) or np.min(values) < 0 or np.max(values) > 1:
        raise ValueError("INVALID: FLIP requires a finite [0,1] single-channel scalar map")
    return {"mean": float(np.mean(values)), "median": float(np.median(values)),
            "p95": float(np.percentile(values, 95)), "p99": float(np.percentile(values, 99)),
            "pixelsBelow0_1": float(np.mean(values < 0.1)), "pixels": int(values.size), "channels": 1}


def compute_flip(ref_srgb_u8, test_srgb_u8):
    global flip
    if flip is None:
        import flip_evaluator as flip
    if ref_srgb_u8.shape != test_srgb_u8.shape:
        raise ValueError("INVALID: FLIP grids differ")
    r = ref_srgb_u8.astype(np.float32) / 255.0
    t = test_srgb_u8.astype(np.float32) / 255.0
    # One scalar sample per pixel. Never aggregate the three-channel visualization returned by default.
    err_map, _, _ = flip.evaluate(r, t, "LDR", applyMagma=False, computeMeanError=False)
    return scalar_error_stats(err_map)


def compute_jod(ref_srgb_u8, test_srgb_u8, metric):
    if metric is None or torch is None:
        return None
    # pycvvdp expects [H, W, C] float32 in [0, 1] sRGB with dim_order="HWC"
    r = (ref_srgb_u8.astype(np.float32) / 255.0)
    t = (test_srgb_u8.astype(np.float32) / 255.0)
    with torch.no_grad():
        val = metric.predict(t, r, dim_order="HWC")
    jod = float(val[0].item() if isinstance(val, (tuple, list)) else val.item())
    return round(jod, 4)


def make_heatmap(ref_u8, test_u8, gain=3.0):
    diff = np.max(np.abs(test_u8.astype(np.float32) - ref_u8.astype(np.float32)), axis=2)
    scaled = np.clip(diff * gain, 0, 255).astype(np.uint8)
    hm_bgr = cv2.applyColorMap(scaled, cv2.COLORMAP_INFERNO)
    return cv2.cvtColor(hm_bgr, cv2.COLOR_BGR2RGB)


def make_crop4x_panel(imgs_u8, cx, cy, cw=96, ch=96):
    h, w, _ = imgs_u8[0].shape
    cw, ch = min(cw, w), min(ch, h)
    x0 = max(0, min(w - cw, int(cx - cw // 2)))
    y0 = max(0, min(h - ch, int(cy - ch // 2)))
    strips = []
    for im in imgs_u8:
        crop = im[y0 : y0 + ch, x0 : x0 + cw]
        zoom = cv2.resize(crop, (cw * 4, ch * 4), interpolation=cv2.INTER_NEAREST)
        strips.append(zoom)
    return np.concatenate(strips, axis=1), [x0, y0, cw, ch]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--scene", required=True)
    p.add_argument("--ref-dir", required=True)
    p.add_argument("--live-f32", required=True)
    p.add_argument("--live-png", required=True)
    p.add_argument("--live-meta")
    p.add_argument("--validate-only", action="store_true")
    p.add_argument("--out-dir", required=True)
    p.add_argument("--cpu-metrics", action="store_true")
    args = p.parse_args()

    meta_path = args.live_meta or os.path.join(os.path.dirname(args.live_f32), "live_meta.json")
    manifest, live_meta = validate_comparison(args.scene, args.ref_dir, args.live_f32, args.live_png, meta_path)
    # The shared reference producer validates the two scored planes. Any additional
    # committed live artifacts are part of the same capture and must also verify.
    auxiliary = {name: record for name, record in live_meta["outputs"].items()
                 if name not in ("live_linear.f32", "live_engine_display.png")}
    if auxiliary:
        verify_outputs(os.path.dirname(meta_path), auxiliary, list(auxiliary))
    if args.validate_only:
        print(json.dumps({"status": "VALID", "sceneId": args.scene, "resolution": manifest["resolution"], "captureKey": live_meta["captureKey"]}))
        return
    os.makedirs(args.out_dir, exist_ok=True)
    w, h = manifest["resolution"]

    a_seeds = manifest["source"]["quality"]["seeds"]
    b_seeds = manifest["canonical"]["quality"]["seeds"]
    a_s0 = load_f32(os.path.join(args.ref_dir, f"source_s{a_seeds[0]}.f32"), w, h)
    a_s1 = load_f32(os.path.join(args.ref_dir, f"source_s{a_seeds[1]}.f32"), w, h)
    a_lin = load_f32(os.path.join(args.ref_dir, "source_linear.f32"), w, h)
    b_s0 = load_f32(os.path.join(args.ref_dir, f"canonical_s{b_seeds[0]}.f32"), w, h)
    b_s1 = load_f32(os.path.join(args.ref_dir, f"canonical_s{b_seeds[1]}.f32"), w, h)
    b_lin = load_f32(os.path.join(args.ref_dir, "canonical_linear.f32"), w, h)
    c_lin = load_f32(args.live_f32, w, h)

    a_disp = load_png_rgb(os.path.join(args.ref_dir, "source_engine_display.png"))
    b_disp = load_png_rgb(os.path.join(args.ref_dir, "canonical_engine_display.png"))
    c_disp = load_png_rgb(args.live_png)
    if any(image.shape[:2] != (h, w) for image in (a_disp, b_disp, c_disp)):
        raise ValueError("INVALID: A/B/C display resolution mismatch; formal comparison never resizes")

    # Display-domain images for seed pairs (approx sRGB via simple engine-matching check or direct linear->sRGB clamp)
    global torch, pycvvdp
    try:
        import torch
        import pycvvdp
    except ImportError:
        torch = None
        pycvvdp = None
    metric = None
    if pycvvdp is not None and torch is not None:
        dev = torch.device("cpu" if args.cpu_metrics or not torch.cuda.is_available() else "cuda")
        try:
            metric = pycvvdp.cvvdp(display_name="standard_4k", heatmap=None, device=dev)
        except Exception:
            metric = None

    ab_lin = linear_stats(a_lin, b_lin)
    bc_lin = linear_stats(b_lin, c_lin)
    ac_lin = linear_stats(a_lin, c_lin)
    a_noise = linear_stats(a_s0, a_s1)
    b_noise = linear_stats(b_s0, b_s1)

    # Exact identity closure check: ||(C - A) - ((C - B) + (B - A))||_inf == 0
    decomp_residual = float(np.max(np.abs((c_lin - a_lin) - ((c_lin - b_lin) + (b_lin - a_lin)))))

    ab_flip = compute_flip(a_disp, b_disp)
    bc_flip = compute_flip(b_disp, c_disp)
    ac_flip = compute_flip(a_disp, c_disp)

    ab_jod = compute_jod(a_disp, b_disp, metric)
    bc_jod = compute_jod(b_disp, c_disp, metric)
    ac_jod = compute_jod(a_disp, c_disp, metric)

    # Heatmaps & visual inspection panels
    hm_ab = make_heatmap(a_disp, b_disp, gain=3.0)
    hm_bc = make_heatmap(b_disp, c_disp, gain=3.0)
    hm_ac = make_heatmap(a_disp, c_disp, gain=3.0)
    save_png_rgb(os.path.join(args.out_dir, "heatmap_A_vs_B.png"), hm_ab)
    save_png_rgb(os.path.join(args.out_dir, "heatmap_B_vs_C.png"), hm_bc)
    save_png_rgb(os.path.join(args.out_dir, "heatmap_A_vs_C.png"), hm_ac)

    # Side-by-side triptych (scaled to 1920 wide max for clean review)
    tri = np.concatenate([a_disp, b_disp, c_disp], axis=1)
    save_png_rgb(os.path.join(args.out_dir, "triptych_A_B_C.png"), tri)

    # 4x zoom crop at worst B-vs-C tile
    wt = bc_lin["worstTile16"]
    crop_panel, crop_box = make_crop4x_panel([a_disp, b_disp, c_disp, hm_bc], wt["x"] + 8, wt["y"] + 8)
    save_png_rgb(os.path.join(args.out_dir, "crop4x_A_B_C_worstBC.png"), crop_panel)

    report = {
        "protocol": "eengine-flagship-abc-parity-v1",
        "status": "MEASURED" if all(value is not None for value in (ab_jod, bc_jod, ac_jod)) else "UNCOVERED",
        "issues": [] if all(value is not None for value in (ab_jod, bc_jod, ac_jod)) else ["JOD unavailable; linear and FLIP results retained"],
        "sceneId": args.scene,
        "metricProtocol": "FLIP-scalar-v1",
        "captureKey": live_meta["captureKey"],
        "implementation": live_meta["implementation"],
        "resolution": [w, h],
        "referenceKeys": {
            "linearKey": manifest["linearKey"],
            "canonicalKey": manifest["canonicalKey"],
            "sourceEngineDisplayKey": manifest["displayKeys"]["sourceEngine"],
            "canonicalEngineDisplayKey": manifest["displayKeys"]["canonicalEngine"],
        },
        "decompositionClosureMaxAbs": decomp_residual,
        "noiseFloor": {
            "A_s0_vs_A_s1": a_noise,
            "B_s0_vs_B_s1": b_noise,
        },
        "A_vs_B_conversion": {
            "linear": ab_lin,
            "flip_engineDisplay": ab_flip,
            "jod_engineDisplay": ab_jod,
        },
        "B_vs_C_rendering": {
            "linear": bc_lin,
            "flip_engineDisplay": bc_flip,
            "jod_engineDisplay": bc_jod,
        },
        "A_vs_C_endToEnd": {
            "linear": ac_lin,
            "flip_engineDisplay": ac_flip,
            "jod_engineDisplay": ac_jod,
        },
        "worstBcCropBox": crop_box,
    }
    with open(os.path.join(args.out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    print(json.dumps(report, indent=2))
    if report["status"] == "UNCOVERED":
        sys.exit(4)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError) as error:
        message = str(error)
        status = "UNCOVERED" if isinstance(error, FileNotFoundError) or message.startswith("UNVERIFIED:") else "INVALID"
        print(json.dumps({"status": status, "reason": message}))
        sys.exit(4 if status == "UNCOVERED" else 2)
