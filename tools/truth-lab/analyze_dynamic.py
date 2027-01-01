"""
Pose-matched Dynamic Quality, Reflection & TSR Super-Resolution Forensic Analyzer.

Reads raw linear float32 AOVs and display PNGs captured by `diagnose_dynamic.mjs`
at exact pose-matched P_target and computes:
  1. Instrument sanity checks:
     - Actual internal vs output resolution (`pre_taa_hdr` vs `post_taa_hdr`)
     - Velocity magnitude verification on motion vs settled frames
  2. Linear HDR & Perceptual (display sRGB) dynamic error metrics vs `settled_1x` oracle:
     - Whole-frame & targeted ROI RMSE, MAE, P99, Bright-Ghost% (err > +0.05), Dark-Lag% (err < -0.05), Signed Bias
     - Stage attribution (`pre_taa_hdr`, `post_taa_hdr`, `sssr_raw`, `indirect_diffuse`, `sun_shadow`)
     - Whip-pan disocclusion convergence curve (`whip_f0 -> f1 -> f3 -> f8`)
     - 3-frame slow-motion shimmer / temporal instability index (`shimmer_f0..f2`)
     - TSR Super-Resolution (`0.67x`, `0.50x`) sharpness ratio (high-freq Laplacian energy vs `settled_1x`)
  3. High-contrast visual diagnostic PNG sheets (ready for direct inspection):
     - `<scene>_motion_attribution.png`: [Settled 1x | Motion 1x | 6x Signed Diff | SSSR 6x Diff | GI 6x Diff]
     - `<scene>_whip_convergence.png`  : [Settled 1x | Whip F+0 | F+0 6x Diff | F+1 6x Diff | F+3 6x Diff | F+8 6x Diff]
     - `<scene>_tsr_comparison.png`    : [Settled 1x | Settled 0.67x | 6x Diff | Motion 0.67x | 6x Diff]
     - `<scene>_obj_motion.png`        : (Atrium) [Settled 1x | ObjMotion 1x | 8x Diff | ObjMotion 0.67x | 8x Diff]
     - `<scene>_roi_<name>.png`        : 3x zoomed ROI comparison boards across Settled 1x / Motion 1x / Motion 0.67x / ObjMotion!

Usage:
  uv run --with numpy --with opencv-python-headless python tools/truth-lab/analyze_dynamic.py --dir .local/validation/truth-lab/dynamic-audit
"""
import argparse
import json
import os

import cv2
import numpy as np


# Normalized ROIs [x0, y0, x1, y1] tailored to high-risk dynamic features per scene.
SCENE_ROIS = {
    "atrium": {
        "canal_mirror":   (0.32, 0.72, 0.62, 1.00),
        "armillary_ring": (0.34, 0.36, 0.56, 0.70),
        "solid_glass":    (0.18, 0.58, 0.38, 0.86),
        "balcony_bronze": (0.60, 0.16, 0.96, 0.54),
        "skylight_pillar":(0.24, 0.00, 0.66, 0.28),
    },
    "classroom": {
        "metal_chairs":    (0.14, 0.58, 0.54, 0.98),
        "blackboard_text": (0.40, 0.24, 0.68, 0.58),
        "window_blinds":   (0.78, 0.06, 1.00, 0.58),
        "foreground_desk": (0.54, 0.56, 0.96, 0.98),
    },
    "barcelona": {
        "water_pool":      (0.05, 0.58, 0.65, 0.98),
        "pavilion_glass":  (0.30, 0.22, 0.85, 0.68),
        "foliage_shadow":  (0.00, 0.05, 0.45, 0.55),
    },
    "lone-monk": {
        "monk_center":     (0.30, 0.25, 0.72, 0.85),
        "foliage_horizon": (0.00, 0.05, 0.55, 0.55),
    },
}


def load_aov(scene_dir, snap_meta, ch):
    c = snap_meta.get("channels", {}).get(ch)
    if not c or not c.get("available"):
        return None
    raw = np.fromfile(os.path.join(scene_dir, c["file"]), dtype=np.float32)
    a = raw.reshape((c["height"], c["width"], c["stride"]))
    if not np.isfinite(a).all():
        raise ValueError(f"Non-finite diagnostic channel {ch} in {c['file']}")
    return a


def load_png_rgb(scene_dir, snap_meta):
    p = os.path.join(scene_dir, snap_meta["png"])
    if not os.path.exists(p):
        return None
    bgr = cv2.imread(p, cv2.IMREAD_COLOR)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0


def tonemap_preview(lin_rgb, exposure):
    x = np.maximum(lin_rgb * exposure, 0.0)
    # Simple Reinhard preview so bright HDR highlights & dark shadows are both legible in linear AOV strips.
    x = x / (1.0 + x)
    x = np.clip(x, 0.0, 1.0)
    s = np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)
    return (np.clip(s, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def signed_diff_heatmap(test_img, ref_img, gain=6.0):
    """
    Signed error visualization:
      - Red/Yellow = test > ref (Ghosting trails / bright popping / over-bright error)
      - Blue/Cyan  = test < ref (Dark GI/reflection lag / under-brightness / missing energy)
      - Black      = zero error
    """
    if test_img.shape[:2] != ref_img.shape[:2]:
        test_img = cv2.resize(test_img, (ref_img.shape[1], ref_img.shape[0]), interpolation=cv2.INTER_LINEAR)
    diff = test_img[..., :3] - ref_img[..., :3]
    lum_diff = 0.2126 * diff[..., 0] + 0.7152 * diff[..., 1] + 0.0722 * diff[..., 2]
    abs_err = np.max(np.abs(diff), axis=-1)
    pos = np.clip(lum_diff * gain, 0.0, 1.0)
    neg = np.clip(-lum_diff * gain, 0.0, 1.0)
    chroma = np.clip((abs_err - np.abs(lum_diff)) * gain, 0.0, 1.0)
    r = np.clip(pos + 0.5 * chroma, 0.0, 1.0)
    g = np.clip(0.35 * pos + 0.45 * neg + chroma, 0.0, 1.0)
    b = np.clip(neg + 0.5 * chroma, 0.0, 1.0)
    return (np.stack([r, g, b], axis=-1) * 255.0 + 0.5).astype(np.uint8)


def label_tile(img_u8, text):
    out = img_u8.copy()
    cv2.rectangle(out, (0, 0), (min(out.shape[1], 14 * len(text) + 18), 32), (16, 16, 18), -1)
    cv2.putText(out, text, (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (245, 245, 245), 1, cv2.LINE_AA)
    return out


def compute_err_metrics(test_rgb, ref_rgb, threshold=0.04):
    if test_rgb.shape[:2] != ref_rgb.shape[:2]:
        test_rgb = cv2.resize(test_rgb, (ref_rgb.shape[1], ref_rgb.shape[0]), interpolation=cv2.INTER_LINEAR)
    t = test_rgb[..., :3]
    r = ref_rgb[..., :3]
    if not np.isfinite(t).all() or not np.isfinite(r).all():
        raise ValueError("Non-finite dynamic input; cannot compute a meaningful error")
    diff = t - r
    abs_d = np.abs(diff)
    lum_t = 0.2126 * t[..., 0] + 0.7152 * t[..., 1] + 0.0722 * t[..., 2]
    lum_r = 0.2126 * r[..., 0] + 0.7152 * r[..., 1] + 0.0722 * r[..., 2]
    lum_d = lum_t - lum_r
    rmse = float(np.sqrt(np.mean(diff * diff)))
    mae = float(np.mean(abs_d))
    p99 = float(np.percentile(np.max(abs_d, axis=-1), 99))
    max_e = float(np.max(abs_d))
    bias = float(np.mean(lum_d))
    bright_pct = float(np.mean(lum_d > threshold) * 100.0)
    dark_pct = float(np.mean(lum_d < -threshold) * 100.0)
    # High-frequency Laplacian sharpness ratio (detects TSR blur or over-sharpening)
    lap_t = cv2.Laplacian(lum_t, cv2.CV_32F)
    lap_r = cv2.Laplacian(lum_r, cv2.CV_32F)
    sharp_ratio = float(np.sqrt(np.mean(lap_t * lap_t)) / max(np.sqrt(np.mean(lap_r * lap_r)), 1e-6))
    return {
        "rmse": round(rmse, 5),
        "mae": round(mae, 5),
        "p99": round(p99, 5),
        "max": round(max_e, 5),
        "bias": round(bias, 5),
        "brightGhostPct": round(bright_pct, 3),
        "darkLagPct": round(dark_pct, 3),
        "sharpnessRatio": round(sharp_ratio, 4),
    }


def crop_roi(img, roi):
    h, w = img.shape[:2]
    x0, y0 = int(roi[0] * w), int(roi[1] * h)
    x1, y1 = int(roi[2] * w), int(roi[3] * h)
    return img[max(0, y0):min(h, y1), max(0, x0):min(w, x1)]


def save_rgb(path, rgb_u8):
    cv2.imwrite(path, cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2BGR))


def resize_h(img_u8, target_h):
    h, w = img_u8.shape[:2]
    if h == target_h:
        return img_u8
    tw = max(1, int(round(w * target_h / h)))
    interp = cv2.INTER_NEAREST if target_h > h else cv2.INTER_AREA
    return cv2.resize(img_u8, (tw, target_h), interpolation=interp)


def analyze_scene(root_dir, scene_id, scene_meta):
    sdir = os.path.join(root_dir, scene_id)
    out_img_dir = os.path.join(root_dir, "sheets", scene_id)
    os.makedirs(out_img_dir, exist_ok=True)
    snaps = scene_meta["snapshots"]
    exp = float(scene_meta.get("lockedExposure", 1.0))
    rois = SCENE_ROIS.get(scene_id, {})

    ref_disp = load_png_rgb(sdir, snaps["settled_1x"])
    ref_post = load_aov(sdir, snaps["settled_1x"], "post_taa_hdr")
    ref_pre = load_aov(sdir, snaps["settled_1x"], "pre_taa_hdr")
    ref_sssr = load_aov(sdir, snaps["settled_1x"], "sssr_raw")
    ref_gi = load_aov(sdir, snaps["settled_1x"], "indirect_diffuse")
    ref_sun = load_aov(sdir, snaps["settled_1x"], "sun_shadow")
    ref_vel = load_aov(sdir, snaps["settled_1x"], "velocity")

    report = {
        "scene": scene_id,
        "lockedExposure": exp,
        "consoleErrors": scene_meta.get("consoleErrors", []),
        "instrumentSanity": {},
        "comparisons": {},
        "shimmer": {},
        "whipConvergence": {},
        "rois": {},
    }

    # 1. Instrument sanity checks (verify scale + real non-zero motion vectors!)
    for tag, sm in snaps.items():
        vel = load_aov(sdir, sm, "velocity")
        pre = sm["channels"].get("pre_taa_hdr", {})
        post = sm["channels"].get("post_taa_hdr", {})
        vmag = float(np.mean(np.hypot(vel[..., 0], vel[..., 1]))) if vel is not None else None
        vp95 = float(np.percentile(np.hypot(vel[..., 0], vel[..., 1]), 95)) if vel is not None else None
        report["instrumentSanity"][tag] = {
            "internalScale": sm["state"].get("internalScale"),
            "preSize": [pre.get("width"), pre.get("height")] if pre.get("available") else None,
            "postSize": [post.get("width"), post.get("height")] if post.get("available") else None,
            "velMeanPx": round(vmag, 3) if vmag is not None else None,
            "velP95Px": round(vp95, 3) if vp95 is not None else None,
        }

    # 2. Core comparisons vs settled_1x
    compare_tags = [
        t for t in ["motion_1x", "whip_f0", "whip_f1", "whip_f3", "whip_f8", "obj_motion_1x",
                    "settled_067x", "motion_067x", "obj_motion_067x", "settled_050x", "motion_050x"]
        if t in snaps
    ]
    for tag in compare_tags:
        sm = snaps[tag]
        entry = {}
        disp = load_png_rgb(sdir, sm)
        if disp is not None and ref_disp is not None:
            entry["display_srgb"] = compute_err_metrics(disp, ref_disp, threshold=0.03)
        post = load_aov(sdir, sm, "post_taa_hdr")
        if post is not None and ref_post is not None:
            entry["post_taa_linear"] = compute_err_metrics(post * exp, ref_post * exp, threshold=0.04)
        pre = load_aov(sdir, sm, "pre_taa_hdr")
        if pre is not None and ref_pre is not None:
            entry["pre_taa_linear"] = compute_err_metrics(pre * exp, ref_pre * exp, threshold=0.04)
        sssr = load_aov(sdir, sm, "sssr_raw")
        if sssr is not None and ref_sssr is not None:
            entry["sssr_raw_linear"] = compute_err_metrics(sssr * exp, ref_sssr * exp, threshold=0.04)
        gi = load_aov(sdir, sm, "indirect_diffuse")
        if gi is not None and ref_gi is not None:
            entry["indirect_diffuse_linear"] = compute_err_metrics(gi * exp, ref_gi * exp, threshold=0.03)
        sun = load_aov(sdir, sm, "sun_shadow")
        if sun is not None and ref_sun is not None:
            s_t = np.repeat(sun[..., :1], 3, axis=-1)
            s_r = np.repeat(ref_sun[..., :1], 3, axis=-1)
            entry["sun_shadow"] = compute_err_metrics(s_t, s_r, threshold=0.05)
        report["comparisons"][tag] = entry

    # 3. Whip-pan convergence summary
    for wf in ["whip_f0", "whip_f1", "whip_f3", "whip_f8"]:
        if wf in report["comparisons"]:
            report["whipConvergence"][wf] = report["comparisons"][wf].get("display_srgb")

    # 4. 3-Frame Slow-Motion Shimmer / Flicker Check (motion-compensated via velocity AOV!)
    for prefix in ["shimmer_1x", "shimmer_067x"]:
        if f"{prefix}_f0" in snaps and f"{prefix}_f1" in snaps and f"{prefix}_f2" in snaps:
            f0 = load_png_rgb(sdir, snaps[f"{prefix}_f0"])
            f1 = load_png_rgb(sdir, snaps[f"{prefix}_f1"])
            f2 = load_png_rgb(sdir, snaps[f"{prefix}_f2"])
            v1 = load_aov(sdir, snaps[f"{prefix}_f1"], "velocity")
            v2 = load_aov(sdir, snaps[f"{prefix}_f2"], "velocity")
            h, w = f1.shape[:2]
            if v1 is not None and v2 is not None:
                # velocity = cur_px - prev_px in output pixels (so prev_px = cur_px - v1, next_px ~ cur_px + v2).
                v1_full = cv2.resize(v1[..., :2], (w, h), interpolation=cv2.INTER_LINEAR)
                v2_full = cv2.resize(v2[..., :2], (w, h), interpolation=cv2.INTER_LINEAR)
                gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
                f0_w = cv2.remap(f0, gx - v1_full[..., 0], gy - v1_full[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                f2_w = cv2.remap(f2, gx + v2_full[..., 0], gy + v2_full[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                osc = np.abs(f0_w - 2.0 * f1 + f2_w)
            else:
                osc = np.abs(f0 - 2.0 * f1 + f2)
            osc_lum = 0.2126 * osc[..., 0] + 0.7152 * osc[..., 1] + 0.0722 * osc[..., 2]
            report["shimmer"][prefix] = {
                "oscRmse": round(float(np.sqrt(np.mean(osc_lum * osc_lum))), 5),
                "oscP99": round(float(np.percentile(osc_lum, 99)), 5),
                "oscGt005Pct": round(float(np.mean(osc_lum > 0.05) * 100.0), 3),
                "roiOscP99": {
                    rn: round(float(np.percentile(crop_roi(osc_lum, rbox), 99)), 5)
                    for rn, rbox in rois.items()
                },
            }
            # Visual shimmer heatmap sheet!
            osc_vis = (np.clip(osc * 10.0, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
            f1_u8 = (np.clip(f1, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
            sheet = np.hstack([
                label_tile(resize_h(f1_u8, 540), f"{scene_id} {prefix} F1"),
                label_tile(resize_h(osc_vis, 540), f"10x Flicker |F0-2F1+F2| (P99={report['shimmer'][prefix]['oscP99']:.3f})"),
            ])
            save_rgb(os.path.join(out_img_dir, f"{scene_id}_{prefix}_flicker.png"), sheet)

    # 5. Full-Frame Stage-Attribution Visual Sheet for Continuous Motion 1x
    if "motion_1x" in snaps:
        m_disp = load_png_rgb(sdir, snaps["motion_1x"])
        m_pre = load_aov(sdir, snaps["motion_1x"], "pre_taa_hdr")
        m_post = load_aov(sdir, snaps["motion_1x"], "post_taa_hdr")
        m_sssr = load_aov(sdir, snaps["motion_1x"], "sssr_raw")
        m_gi = load_aov(sdir, snaps["motion_1x"], "indirect_diffuse")

        H = 360
        row1 = np.hstack([
            label_tile(resize_h((ref_disp * 255).astype(np.uint8), H), "Settled 1.0x Oracle"),
            label_tile(resize_h((m_disp * 255).astype(np.uint8), H), "Motion 1.0x (Display)"),
            label_tile(resize_h(signed_diff_heatmap(m_disp, ref_disp, 8.0), H), "Display 8x Diff (Red=Ghost Blue=Lag)"),
        ])
        p_pre = signed_diff_heatmap(tonemap_preview(m_pre, exp) / 255.0, tonemap_preview(ref_pre, exp) / 255.0, 8.0) if (m_pre is not None and ref_pre is not None) else np.zeros_like((ref_disp * 255).astype(np.uint8))
        p_sssr = signed_diff_heatmap(tonemap_preview(m_sssr, exp) / 255.0, tonemap_preview(ref_sssr, exp) / 255.0, 8.0) if (m_sssr is not None and ref_sssr is not None) else np.zeros_like((ref_disp * 255).astype(np.uint8))
        p_gi = signed_diff_heatmap(tonemap_preview(m_gi, exp) / 255.0, tonemap_preview(ref_gi, exp) / 255.0, 8.0) if (m_gi is not None and ref_gi is not None) else np.zeros_like((ref_disp * 255).astype(np.uint8))
        row2 = np.hstack([
            label_tile(resize_h(p_pre, H), "Pre-TAA 8x Diff (Upstream)"),
            label_tile(resize_h(p_sssr, H), "SSSR Refl 8x Diff"),
            label_tile(resize_h(p_gi, H), "Indirect GI 8x Diff"),
        ])
        save_rgb(os.path.join(out_img_dir, f"{scene_id}_motion_attribution.png"), np.vstack([row1, row2]))

    # 6. Whip-Pan Convergence Visual Sheet
    if "whip_f0" in snaps and "whip_f8" in snaps:
        H = 360
        w0 = load_png_rgb(sdir, snaps["whip_f0"])
        w1 = load_png_rgb(sdir, snaps["whip_f1"])
        w3 = load_png_rgb(sdir, snaps["whip_f3"])
        w8 = load_png_rgb(sdir, snaps["whip_f8"])
        row1 = np.hstack([
            label_tile(resize_h((ref_disp * 255).astype(np.uint8), H), "Settled 1.0x Oracle"),
            label_tile(resize_h((w0 * 255).astype(np.uint8), H), "Whip-Pan Arrival F+0"),
            label_tile(resize_h(signed_diff_heatmap(w0, ref_disp, 6.0), H), "Whip F+0 6x Diff"),
        ])
        row2 = np.hstack([
            label_tile(resize_h(signed_diff_heatmap(w1, ref_disp, 6.0), H), "Sudden Stop F+1 6x Diff"),
            label_tile(resize_h(signed_diff_heatmap(w3, ref_disp, 6.0), H), "Sudden Stop F+3 6x Diff"),
            label_tile(resize_h(signed_diff_heatmap(w8, ref_disp, 6.0), H), "Sudden Stop F+8 6x Diff"),
        ])
        save_rgb(os.path.join(out_img_dir, f"{scene_id}_whip_convergence.png"), np.vstack([row1, row2]))

    # 7. TSR 0.67x Comparison Sheet
    if "settled_067x" in snaps and "motion_067x" in snaps:
        H = 360
        s67 = load_png_rgb(sdir, snaps["settled_067x"])
        m67 = load_png_rgb(sdir, snaps["motion_067x"])
        row1 = np.hstack([
            label_tile(resize_h((ref_disp * 255).astype(np.uint8), H), "Settled 1.0x Native"),
            label_tile(resize_h((s67 * 255).astype(np.uint8), H), "Settled 0.67x TSR"),
            label_tile(resize_h(signed_diff_heatmap(s67, ref_disp, 8.0), H), "Settled 0.67x vs 1.0x (8x Diff)"),
        ])
        row2 = np.hstack([
            label_tile(resize_h((m67 * 255).astype(np.uint8), H), "Motion 0.67x TSR"),
            label_tile(resize_h(signed_diff_heatmap(m67, ref_disp, 8.0), H), "Motion 0.67x vs 1.0x (8x Diff)"),
            label_tile(resize_h(signed_diff_heatmap(m67, s67, 8.0), H), "Motion 0.67x vs Settled 0.67x (8x)"),
        ])
        save_rgb(os.path.join(out_img_dir, f"{scene_id}_tsr067_comparison.png"), np.vstack([row1, row2]))

    # 8. Animated Moving Object + Reflection Sheet (Atrium rotating sculpture!)
    if "obj_motion_1x" in snaps:
        H = 360
        o1 = load_png_rgb(sdir, snaps["obj_motion_1x"])
        o1_sssr = load_aov(sdir, snaps["obj_motion_1x"], "sssr_raw")
        o67 = load_png_rgb(sdir, snaps["obj_motion_067x"]) if "obj_motion_067x" in snaps else o1
        o_sssr_diff = signed_diff_heatmap(tonemap_preview(o1_sssr, exp) / 255.0, tonemap_preview(ref_sssr, exp) / 255.0, 10.0) if (o1_sssr is not None and ref_sssr is not None) else np.zeros_like((ref_disp * 255).astype(np.uint8))
        row1 = np.hstack([
            label_tile(resize_h((ref_disp * 255).astype(np.uint8), H), "Settled 1x (animT=2.0)"),
            label_tile(resize_h((o1 * 255).astype(np.uint8), H), "Rotating Sculpture 1x"),
            label_tile(resize_h(signed_diff_heatmap(o1, ref_disp, 10.0), H), "ObjMotion 1x 10x Diff (Trails?)"),
        ])
        row2 = np.hstack([
            label_tile(resize_h(o_sssr_diff, H), "ObjMotion SSSR Refl 10x Diff"),
            label_tile(resize_h((o67 * 255).astype(np.uint8), H), "Rotating Sculpture 0.67x TSR"),
            label_tile(resize_h(signed_diff_heatmap(o67, ref_disp, 10.0), H), "ObjMotion 0.67x 10x Diff"),
        ])
        save_rgb(os.path.join(out_img_dir, f"{scene_id}_obj_motion.png"), np.vstack([row1, row2]))

    # 9. Zoomed ROI Forensic Boards & Quantitative ROI Metrics!
    m1_disp = load_png_rgb(sdir, snaps["motion_1x"]) if "motion_1x" in snaps else None
    m67_disp = load_png_rgb(sdir, snaps["motion_067x"]) if "motion_067x" in snaps else None
    s67_disp = load_png_rgb(sdir, snaps["settled_067x"]) if "settled_067x" in snaps else None
    o1_disp = load_png_rgb(sdir, snaps["obj_motion_1x"]) if "obj_motion_1x" in snaps else None

    for rname, rbox in rois.items():
        r_ref = crop_roi(ref_disp, rbox)
        rmet = {}
        tiles = [label_tile(resize_h((r_ref * 255).astype(np.uint8), 420), f"{rname}: Settled 1x")]
        if m1_disp is not None:
            r_m1 = crop_roi(m1_disp, rbox)
            rmet["motion_1x"] = compute_err_metrics(r_m1, r_ref, threshold=0.03)
            tiles.append(label_tile(resize_h((r_m1 * 255).astype(np.uint8), 420), f"Motion 1x (RMSE={rmet['motion_1x']['rmse']:.3f})"))
            tiles.append(label_tile(resize_h(signed_diff_heatmap(r_m1, r_ref, 8.0), 420), "Motion 1x 8x Diff"))
        if s67_disp is not None:
            r_s67 = crop_roi(s67_disp, rbox)
            rmet["settled_067x"] = compute_err_metrics(r_s67, r_ref, threshold=0.03)
        if m67_disp is not None:
            r_m67 = crop_roi(m67_disp, rbox)
            rmet["motion_067x"] = compute_err_metrics(r_m67, r_ref, threshold=0.03)
            tiles.append(label_tile(resize_h((r_m67 * 255).astype(np.uint8), 420), f"Motion 0.67x (S={rmet['motion_067x']['sharpnessRatio']:.2f})"))
            tiles.append(label_tile(resize_h(signed_diff_heatmap(r_m67, r_ref, 8.0), 420), "Motion 0.67x 8x Diff"))
        if o1_disp is not None and rname in ("canal_mirror", "armillary_ring"):
            r_o1 = crop_roi(o1_disp, rbox)
            rmet["obj_motion_1x"] = compute_err_metrics(r_o1, r_ref, threshold=0.03)
            tiles.append(label_tile(resize_h(signed_diff_heatmap(r_o1, r_ref, 10.0), 420), f"ObjRot 10x (P99={rmet['obj_motion_1x']['p99']:.3f})"))
        report["rois"][rname] = rmet
        # Pack into 2 rows if >3 tiles so aspect ratio stays legible.
        if len(tiles) <= 3:
            board = np.hstack(tiles)
        else:
            half = (len(tiles) + 1) // 2
            while len(tiles) < half * 2:
                tiles.append(np.zeros_like(tiles[0]))
            board = np.vstack([np.hstack(tiles[:half]), np.hstack(tiles[half:])])
        save_rgb(os.path.join(out_img_dir, f"{scene_id}_roi_{rname}.png"), board)

    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    args = ap.parse_args()
    with open(os.path.join(args.dir, "manifest.json"), "r", encoding="utf-8") as f:
        manifest = json.load(f)

    summary = {"timestamp": manifest.get("timestamp"),
               "qualification": "SAME_ENGINE_MOTION_COMPARISON_NOT_INDEPENDENT_PHYSICAL_TRUTH",
               "source_manifest_status": manifest.get("status", "HISTORICAL_UNBOUND"),
               "diagnostic_resampling": "linear_to_reference_extent_when_different", "scenes": {}}
    # A missing capture or comparison is unknown, never a numerical zero.
    # Only JSON's actual observed values are eligible for the printed summary.
    def shown(values, key, spec):
        value = values.get(key)
        return "n/a" if value is None else format(value, spec)

    for sid, smeta in manifest["scenes"].items():
        rep = analyze_scene(args.dir, sid, smeta)
        summary["scenes"][sid] = rep
        print(f"\n================ DYNAMIC FORENSIC REPORT: {sid.upper()} ================")
        print(f"Console Errors: {len(rep['consoleErrors'])} | Locked Exposure: {rep['lockedExposure']:.4f}")
        for tag in ["settled_1x", "motion_1x", "whip_f0", "obj_motion_1x", "settled_067x", "motion_067x", "motion_050x"]:
            if tag in rep["instrumentSanity"]:
                ins = rep["instrumentSanity"][tag]
                print(f"  [SANITY] {tag:15s} scale={ins['internalScale']} pre={ins['preSize']} post={ins['postSize']} velMean={ins['velMeanPx']}px velP95={ins['velP95Px']}px")
        for tag, comp in rep["comparisons"].items():
            d = comp.get("display_srgb", {})
            p = comp.get("post_taa_linear", {})
            pre = comp.get("pre_taa_linear", {})
            sr = comp.get("sssr_raw_linear", {})
            gi = comp.get("indirect_diffuse_linear", {})
            print(
                f"  [{tag:15s}] dispRMSE={shown(d, 'rmse', '.4f')} P99={shown(d, 'p99', '.3f')} "
                f"ghost={shown(d, 'brightGhostPct', '.2f')}% lag={shown(d, 'darkLagPct', '.2f')}% sharp={shown(d, 'sharpnessRatio', '.3f')} | "
                f"preTAA={shown(pre, 'rmse', '.4f')} postTAA={shown(p, 'rmse', '.4f')} sssr={shown(sr, 'rmse', '.4f')} gi={shown(gi, 'rmse', '.4f')}"
            )
        for sh_k, sh_v in rep["shimmer"].items():
            print(f"  [SHIMMER {sh_k}] oscRMSE={sh_v['oscRmse']:.4f} oscP99={sh_v['oscP99']:.3f} >0.05={sh_v['oscGt005Pct']:.2f}% ROIs={sh_v['roiOscP99']}")
        for rn, rv in rep["rois"].items():
            m1 = rv.get("motion_1x", {})
            m67 = rv.get("motion_067x", {})
            o1 = rv.get("obj_motion_1x", {})
            extra = f" | objRot P99={shown(o1, 'p99', '.3f')} ghost={shown(o1, 'brightGhostPct', '.2f')}%" if o1 else ""
            print(
                f"  [ROI {rn:16s}] mot1x: RMSE={shown(m1, 'rmse', '.4f')} P99={shown(m1, 'p99', '.3f')} ghost={shown(m1, 'brightGhostPct', '.2f')}% lag={shown(m1, 'darkLagPct', '.2f')}% | "
                f"mot067x: RMSE={shown(m67, 'rmse', '.4f')} sharp={shown(m67, 'sharpnessRatio', '.3f')}{extra}"
            )

    out_json = os.path.join(args.dir, "dynamic_report.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, allow_nan=False)
    print(f"\nDYNAMIC_REPORT_SAVED {out_json}")


if __name__ == "__main__":
    main()
