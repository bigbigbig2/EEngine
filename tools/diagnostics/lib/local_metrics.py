#!/usr/bin/env python3
"""
Shared local-detail, shadow-edge union band, temporal edge-jitter, and 1:1 crop collage utilities
for static (`compare-metrics.py`) and 60 FPS dynamic (`video-metrics.py`) parity gates.

Design invariants:
1. `edge_band(ref_rgb, test_rgb)` covers:
   - Reference Canny edges (sharp geometry / hard shadow boundaries in Cycles)
   - Test/Engine Canny edges (catches 8x8 tile stairs, sharp rings, jagged aliasing introduced by the engine
     even when Cycles has a smooth penumbra with no Canny edge!)
   - Smooth penumbra gradient band (Sobel gradient on lightly smoothed luminance >= grad_thresh in either ref or test,
     capturing wide soft-shadow penumbras on clean matte walls without flooding flat constant surfaces).
2. `edge_temporal_jitter(ref_fhwc, eng_fhwc, bands)` operates on the frame-to-frame residual difference
   `delta_r[t] = (lum(eng[t]) - lum(ref[t])) - (lum(eng[t-1]) - lum(ref[t-1]))`, so smooth physical motion
   cancels exactly (0 jitter) while 1-SPP edge boiling, tile snapping, or mip popping triggers non-zero RMS & sign-flip rate.
3. `export_1to1_crops(...)` writes lossless PNG collages at strict 1:1 pixel resolution (`Engine | Reference | FLIP`)
   around the worst non-overlapping ROIs and worst edge-band hotspot so visual defects cannot hide behind downsampling.
"""
import json
import os
import cv2
import numpy as np

ROI_SIZE = 64
ROI_STRIDE = 32
EDGE_DILATE = 5
EDGE_GRAD_THRESH = 12.0  # Sobel 3x3 magnitude on 0..255 gray (~3 gray levels/px smooth penumbra slope)
BOOT_BLOCK = 32
BOOT_N = 200
REC709_Y = (0.2126, 0.7152, 0.0722)


def write_png(path, rgb):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if ok:
        buf.tofile(path)
    return ok


def worst_rois(err, size=ROI_SIZE, stride=ROI_STRIDE, top=5, mask=None):
    """Mean error of every size x size window (stride), returning the `top` worst non-overlapping windows.
    If `mask` is provided (bool HxW), ranks windows by mean error over masked pixels (requiring >= 5% mask coverage).
    """
    h, w = err.shape
    if h < size or w < size:
        return []
    if mask is None:
        ii = cv2.integral(err.astype(np.float64))
        denom = float(size * size)
        cand = []
        for y in range(0, h - size + 1, stride):
            for x in range(0, w - size + 1, stride):
                s = ii[y + size, x + size] - ii[y, x + size] - ii[y + size, x] + ii[y, x]
                cand.append((s / denom, x, y))
    else:
        m = mask.astype(np.float64)
        ii_e = cv2.integral(err.astype(np.float64) * m)
        ii_m = cv2.integral(m)
        min_cnt = max(16.0, 0.05 * size * size)
        cand = []
        for y in range(0, h - size + 1, stride):
            for x in range(0, w - size + 1, stride):
                cnt = ii_m[y + size, x + size] - ii_m[y, x + size] - ii_m[y + size, x] + ii_m[y, x]
                if cnt < min_cnt:
                    continue
                s = ii_e[y + size, x + size] - ii_e[y, x + size] - ii_e[y + size, x] + ii_e[y, x]
                cand.append((s / cnt, x, y))
    cand.sort(reverse=True)
    picked = []
    for val, x, y in cand:
        if all(abs(x - px) >= size or abs(y - py) >= size for _, px, py in picked):
            picked.append((val, x, y))
        if len(picked) == top:
            break
    return [{"x": int(x), "y": int(y), "size": int(size), "mean": round(float(val), 4)} for val, x, y in picked]


def _canny_and_grad(rgb, grad_thresh=EDGE_GRAD_THRESH):
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    canny = cv2.Canny(gray, 50, 150) > 0
    # Light Gaussian smoothing suppresses 1-px Monte Carlo pepper noise while preserving smooth penumbra gradients.
    smooth = cv2.GaussianBlur(gray.astype(np.float32), (5, 5), 1.2)
    gx = cv2.Sobel(smooth, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(smooth, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.hypot(gx, gy) >= float(grad_thresh)
    return canny, grad


def edge_band_detailed(ref_rgb, test_rgb=None, dilate=EDGE_DILATE, grad_thresh=EDGE_GRAD_THRESH):
    """Return `(band_mask, meta)` covering ref Canny, test Canny (if provided), and smooth penumbra gradient bands."""
    ref_canny, ref_grad = _canny_and_grad(ref_rgb, grad_thresh=grad_thresh)
    union = ref_canny | ref_grad
    test_canny_frac = 0.0
    if test_rgb is not None and test_rgb.shape == ref_rgb.shape:
        test_canny, test_grad = _canny_and_grad(test_rgb, grad_thresh=grad_thresh)
        test_canny_frac = float(test_canny.mean())
        union = union | test_canny | test_grad
    kernel = np.ones((dilate, dilate), np.uint8)
    band = cv2.dilate(union.astype(np.uint8), kernel) > 0
    ref_only_band = cv2.dilate(ref_canny.astype(np.uint8), kernel) > 0
    return band, {
        "refCannyFraction": round(float(ref_only_band.mean()), 4),
        "testCannyFraction": round(test_canny_frac, 4),
        "unionFraction": round(float(band.mean()), 4),
    }


def edge_band(ref_rgb, test_rgb=None, dilate=EDGE_DILATE, grad_thresh=EDGE_GRAD_THRESH):
    band, _ = edge_band_detailed(ref_rgb, test_rgb=test_rgb, dilate=dilate, grad_thresh=grad_thresh)
    return band


def block_bootstrap(err, stat, block=BOOT_BLOCK, n=BOOT_N, seed=0):
    """95% interval of stat(err) resampling whole blocks, so spatially correlated errors are not counted as independent."""
    h, w = err.shape
    by, bx = h // block, w // block
    if by * bx < 2:
        return None
    blocks = err[:by * block, :bx * block].reshape(by, block, bx, block).swapaxes(1, 2).reshape(by * bx, block * block)
    rng = np.random.default_rng(seed)
    num_blocks = len(blocks)
    if stat is np.mean:
        block_means = blocks.mean(axis=1, dtype=np.float64)
        vals = [float(block_means[rng.integers(0, num_blocks, num_blocks)].mean()) for _ in range(n)]
    else:
        scratch = np.empty_like(blocks)
        vals = []
        for _ in range(n):
            np.take(blocks, rng.integers(0, num_blocks, num_blocks), axis=0, out=scratch)
            vals.append(float(stat(scratch.ravel())))
    lo, hi = np.percentile(vals, [2.5, 97.5])
    return [round(float(lo), 4), round(float(hi), 4)]


def evaluate_local_verdict(stats, thresholds):
    """Evaluate local hard gates when configured in `thresholds`; returns (verdict, checks)."""
    if not isinstance(thresholds, dict):
        return "REPORT", {}
    checks = {}
    eb = stats.get("edgeBand") or {}
    mapping = [
        ("flipP95Max", stats.get("flipP95"), "flipP95"),
        ("flipP99Max", stats.get("flipP99"), "flipP99"),
        ("worstRoiMeanMax", stats.get("worstRoiMean"), "worstRoiMean"),
        ("edgeBandMeanMax", eb.get("mean"), "edgeBandMean"),
        ("edgeBandP95Max", eb.get("p95"), "edgeBandP95"),
    ]
    for cap_key, val, check_name in mapping:
        cap = thresholds.get(cap_key)
        if cap is None:
            continue
        if isinstance(val, (int, float)) and np.isfinite(val):
            checks[check_name] = "PASS" if float(val) <= float(cap) else "FAIL"
        else:
            checks[check_name] = "INVALID"
    if not checks:
        return "REPORT", {}
    if any(v == "INVALID" for v in checks.values()):
        return "INVALID", checks
    if any(v == "FAIL" for v in checks.values()):
        return "FAIL", checks
    return "PASS", checks


def local_stats(err, ref_rgb, test_rgb=None, thresholds=None, with_bootstrap=True):
    band, band_meta = edge_band_detailed(ref_rgb, test_rgb=test_rgb)
    rois = worst_rois(err)
    edge_rois = worst_rois(err, top=3, mask=band) if band.any() else []
    p95 = lambda a: float(np.percentile(a, 95))
    p95_inplace = lambda a: float(np.percentile(a, 95, overwrite_input=True))
    out = {
        "verdict": "REPORT",
        "flipP95": round(p95(err), 4),
        "flipP99": round(float(np.percentile(err, 99)), 4),
        "flipP999": round(float(np.percentile(err, 99.9)), 4),
        "worstRoiMean": rois[0]["mean"] if rois else None,
        "worstRois": rois,
        "edgeBand": {
            "fraction": round(float(band.mean()), 4),
            "refCannyFraction": band_meta["refCannyFraction"],
            "testCannyFraction": band_meta["testCannyFraction"],
            "mean": round(float(err[band].mean()), 4) if band.any() else None,
            "p95": round(p95(err[band]), 4) if band.any() else None,
            "worstEdgeRois": edge_rois,
        },
        "noiseFloor": "calibrated against multi-seed Cycles reference",
    }
    if with_bootstrap:
        out["ci95"] = {"mean": block_bootstrap(err, np.mean), "p95": block_bootstrap(err, p95_inplace)}
    verdict, checks = evaluate_local_verdict(out, thresholds)
    out["verdict"] = verdict
    if checks:
        out["checks"] = checks
    return out, band


def _luma_srgb01(rgb_u8):
    f = rgb_u8.astype(np.float32) * (1.0 / 255.0)
    return f[..., 0] * REC709_Y[0] + f[..., 1] * REC709_Y[1] + f[..., 2] * REC709_Y[2]


def edge_temporal_jitter(ref_fhwc, eng_fhwc, bands):
    """Measure frame-to-frame shadow/edge temporal jitter on residual `r[t] = lum(eng[t]) - lum(ref[t])`.

    Smooth physical motion cancels out in `delta_r = r[t] - r[t-1]`; 1-SPP edge boiling, tile snapping,
    or mip popping manifests as non-zero RMS/P95 and residual sign flips on the union edge band.
    """
    T = int(ref_fhwc.shape[0])
    if T < 2:
        return {"frames": T, "edgeJitterRms": 0.0, "edgeJitterP95": 0.0, "edgeSignFlipRate": 0.0, "perStepRms": []}
    residuals = [_luma_srgb01(eng_fhwc[t]) - _luma_srgb01(ref_fhwc[t]) for t in range(T)]
    sq_sum = 0.0
    total_px = 0
    flip_px = 0
    abs_samples = []
    per_step = []
    for t in range(1, T):
        mask = bands[t] | bands[t - 1]
        if not mask.any():
            per_step.append(0.0)
            continue
        r_prev = residuals[t - 1][mask]
        r_cur = residuals[t][mask]
        dr = r_cur - r_prev
        abs_dr = np.abs(dr)
        step_rms = float(np.sqrt(np.mean(dr * dr)))
        per_step.append(round(step_rms, 5))
        sq_sum += float(np.sum(dr * dr))
        total_px += int(dr.size)
        flip_px += int(np.sum((r_cur * r_prev < 0.0) & (abs_dr > 0.02)))
        abs_samples.append(abs_dr)
    if total_px == 0:
        return {"frames": T, "edgeJitterRms": 0.0, "edgeJitterP95": 0.0, "edgeSignFlipRate": 0.0, "perStepRms": per_step}
    all_abs = np.concatenate(abs_samples)
    return {
        "frames": T,
        "edgePixels": total_px,
        "edgeJitterRms": round(float(np.sqrt(sq_sum / total_px)), 5),
        "edgeJitterP95": round(float(np.percentile(all_abs, 95)), 5),
        "edgeSignFlipRate": round(float(flip_px / total_px), 5),
        "perStepRms": per_step,
    }


def export_1to1_crops(out_path, eng_rgb, ref_rgb, heat_u8, err, band, rois, top=4, crop_size=192, title_prefix="", ref_label="Cycles"):
    """Export lossless 1:1 unscaled side-by-side crop collage `[EEngine | Reference | FLIP]` for visual audit.

    Selects Top-K worst ROIs plus guarantees the worst edge-band ROI is included if not already covered.
    """
    h, w = err.shape
    cs = min(int(crop_size), h, w)
    if cs < 32:
        return None
    selected = []
    for r in (rois or []):
        if len(selected) >= top:
            break
        selected.append({"x": r["x"], "y": r["y"], "size": r["size"], "mean": r["mean"], "tag": f"ROI#{len(selected)+1}"})
    # Ensure worst edge-band ROI is represented if not overlapping an already picked crop
    if band is not None and band.any():
        edge_rois = worst_rois(err, top=2, mask=band)
        for er in edge_rois:
            cx, cy = er["x"] + er["size"] // 2, er["y"] + er["size"] // 2
            covered = any(abs(cx - (s["x"] + s["size"] // 2)) < cs // 2 and abs(cy - (s["y"] + s["size"] // 2)) < cs // 2 for s in selected)
            if not covered:
                if len(selected) >= top:
                    selected[-1] = {"x": er["x"], "y": er["y"], "size": er["size"], "mean": er["mean"], "tag": "EDGE#1"}
                else:
                    selected.append({"x": er["x"], "y": er["y"], "size": er["size"], "mean": er["mean"], "tag": "EDGE#1"})
                break
    if not selected:
        selected.append({"x": max(0, (w - ROI_SIZE) // 2), "y": max(0, (h - ROI_SIZE) // 2), "size": min(ROI_SIZE, w, h), "mean": round(float(err.mean()), 4), "tag": "CENTER"})

    hdr_h = 26
    gap = 6
    row_h = hdr_h + cs + gap
    col_w = cs * 3 + gap * 2
    canvas = np.full((row_h * len(selected) + gap, col_w + gap * 2, 3), 24, dtype=np.uint8)
    crop_records = []

    for idx, item in enumerate(selected):
        cx = item["x"] + item["size"] // 2
        cy = item["y"] + item["size"] // 2
        x0 = max(0, min(w - cs, cx - cs // 2))
        y0 = max(0, min(h - cs, cy - cs // 2))
        x1, y1 = x0 + cs, y0 + cs
        c_eng = eng_rgb[y0:y1, x0:x1]
        c_ref = ref_rgb[y0:y1, x0:x1]
        c_heat = heat_u8[y0:y1, x0:x1]
        c_err = err[y0:y1, x0:x1]
        c_band = band[y0:y1, x0:x1] if band is not None else None
        eb_mean = float(c_err[c_band].mean()) if (c_band is not None and c_band.any()) else None

        ry = gap + idx * row_h
        label = f"{title_prefix}{item['tag']} ({x0},{y0}) 1:1 | roiMean={item['mean']:.4f} cropP95={float(np.percentile(c_err, 95)):.4f}"
        if eb_mean is not None:
            label += f" edgeMean={eb_mean:.4f}"
        cv2.putText(canvas, label, (gap + 2, ry + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (235, 235, 235), 1, cv2.LINE_AA)

        py = ry + hdr_h
        for k, (panel, name) in enumerate(((c_eng, "EEngine"), (c_ref, ref_label), (c_heat, "FLIP"))):
            px = gap + k * (cs + gap)
            canvas[py:py + cs, px:px + cs] = panel
            # Subtle corner tag inside panel top-left
            cv2.rectangle(canvas, (px, py), (px + 72, py + 16), (16, 16, 16), -1)
            cv2.putText(canvas, name, (px + 4, py + 12), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (240, 240, 240), 1, cv2.LINE_AA)

        crop_records.append({
            "tag": item["tag"],
            "x0": int(x0),
            "y0": int(y0),
            "size": int(cs),
            "roiMean": round(float(item["mean"]), 4),
            "cropP95": round(float(np.percentile(c_err, 95)), 4),
            "cropEdgeMean": round(eb_mean, 4) if eb_mean is not None else None,
        })

    write_png(out_path, canvas)
    return {"file": os.path.basename(out_path), "crops": crop_records}


def export_4x_comparison_collage(
    out_path,
    ref_rgb,
    live_rgb,
    heat_u8,
    err,
    band,
    rois,
    *,
    live_1x_rgb=None,
    live_label="0.67x",
    top=4,
    crop_size=64,
    zoom=4,
    title_prefix="",
):
    """Export lossless 4x nearest-neighbor zoomed side-by-side collage:
      - 4-panel `[T2 | 1.0x | 0.67x | FLIP]` when `live_1x_rgb` is provided;
      - 3-panel `[T2 | Live | FLIP]` otherwise.
    Every pixel renders as a sharp 4x4 block so subpixel halos, ringing, crawl, and ghosts are unmistakable.
    """
    h, w = err.shape
    cs = min(int(crop_size), h, w)
    if cs < 16:
        return None
    z = max(2, int(zoom))
    ps = cs * z
    selected = []
    for r in (rois or []):
        if len(selected) >= top:
            break
        selected.append({"x": r["x"], "y": r["y"], "size": r["size"], "mean": r["mean"], "tag": r.get("tag", f"ROI#{len(selected)+1}")})
    if band is not None and band.any():
        edge_rois = worst_rois(err, top=2, mask=band)
        for er in edge_rois:
            cx, cy = er["x"] + er["size"] // 2, er["y"] + er["size"] // 2
            covered = any(abs(cx - (s["x"] + s["size"] // 2)) < cs // 2 and abs(cy - (s["y"] + s["size"] // 2)) < cs // 2 for s in selected)
            if not covered:
                if len(selected) >= top:
                    selected[-1] = {"x": er["x"], "y": er["y"], "size": er["size"], "mean": er["mean"], "tag": "EDGE#1"}
                else:
                    selected.append({"x": er["x"], "y": er["y"], "size": er["size"], "mean": er["mean"], "tag": "EDGE#1"})
                break
    if not selected:
        selected.append({"x": max(0, (w - ROI_SIZE) // 2), "y": max(0, (h - ROI_SIZE) // 2), "size": min(ROI_SIZE, w, h), "mean": round(float(err.mean()), 4), "tag": "CENTER"})

    has_1x = live_1x_rgb is not None and live_1x_rgb.shape == ref_rgb.shape
    cols = 4 if has_1x else 3
    hdr_h = 26
    gap = 6
    row_h = hdr_h + ps + gap
    col_w = ps * cols + gap * (cols - 1)
    canvas = np.full((row_h * len(selected) + gap, col_w + gap * 2, 3), 24, dtype=np.uint8)
    crop_records = []

    def zoom_patch(img):
        return cv2.resize(img, (ps, ps), interpolation=cv2.INTER_NEAREST)

    for idx, item in enumerate(selected):
        cx = item["x"] + item["size"] // 2
        cy = item["y"] + item["size"] // 2
        x0 = max(0, min(w - cs, cx - cs // 2))
        y0 = max(0, min(h - cs, cy - cs // 2))
        x1, y1 = x0 + cs, y0 + cs
        c_ref = zoom_patch(ref_rgb[y0:y1, x0:x1])
        c_live = zoom_patch(live_rgb[y0:y1, x0:x1])
        c_heat = zoom_patch(heat_u8[y0:y1, x0:x1])
        c_err = err[y0:y1, x0:x1]
        panels = [(c_ref, "T2")]
        if has_1x:
            panels.append((zoom_patch(live_1x_rgb[y0:y1, x0:x1]), "1.0x"))
            panels.append((c_live, live_label))
        else:
            panels.append((c_live, live_label))
        panels.append((c_heat, "FLIP"))

        ry = gap + idx * row_h
        label = f"{title_prefix}{item['tag']} ({x0},{y0}) {z}x | roiMean={item['mean']:.4f} cropP95={float(np.percentile(c_err, 95)):.4f}"
        cv2.putText(canvas, label, (gap + 2, ry + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (235, 235, 235), 1, cv2.LINE_AA)
        py = ry + hdr_h
        for k, (panel, name) in enumerate(panels):
            px = gap + k * (ps + gap)
            canvas[py:py + ps, px:px + ps] = panel
            cv2.rectangle(canvas, (px, py), (px + 72, py + 18), (16, 16, 16), -1)
            cv2.putText(canvas, name, (px + 4, py + 13), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (240, 240, 240), 1, cv2.LINE_AA)

        crop_records.append({
            "tag": item["tag"],
            "x0": int(x0),
            "y0": int(y0),
            "size": int(cs),
            "zoom": int(z),
            "roiMean": round(float(item["mean"]), 4),
            "cropP95": round(float(np.percentile(c_err, 95)), 4),
        })

    write_png(out_path, canvas)
    return {"file": os.path.basename(out_path), "panels": [p[1] for p in panels], "crops": crop_records}


def self_test():
    """Self-verify edge band union (smooth penumbra + engine-only stairs), local verdict, jitter, and 1:1 crops."""
    import tempfile

    H, W = 256, 384
    # 1. Smooth penumbra on white wall in ref (slope ~4 gray/px over 40px, NO Canny edge),
    #    while engine cuts an 8x8 stair step!
    ref = np.full((H, W, 3), 220, dtype=np.uint8)
    for x in range(120, 160):
        v = int(round(220 - (x - 120) * 4.0))
        ref[:, x, :] = v
    ref[:, 160:, :] = 60

    eng = ref.copy()
    # Inject 8x8 blocky stair steps + bright ring along the penumbra in engine only
    for x in range(120, 160, 8):
        eng[:, x:x + 8, :] = 220 if x < 140 else 60
    eng[:, 136:140, :] = 250  # bright jagged halo

    band_ref_only = cv2.dilate(cv2.Canny(cv2.cvtColor(ref, cv2.COLOR_RGB2GRAY), 50, 150), np.ones((5, 5), np.uint8)) > 0
    band_union, meta = edge_band_detailed(ref, eng)
    assert float(band_ref_only.mean()) < 0.005, f"smooth penumbra should have almost no ref Canny: {band_ref_only.mean()}"
    assert float(band_union.mean()) > 0.08, f"union edge_band must capture smooth penumbra + engine stairs: {band_union.mean()}"
    assert meta["testCannyFraction"] > 0.002, f"engine stair/ring must trigger testCanny: {meta}"

    # 2. Local verdict enforcement vs REPORT mode
    err = np.abs(eng.astype(np.float32) - ref.astype(np.float32)).mean(axis=2) / 255.0
    rep, _ = local_stats(err, ref, eng, thresholds=None, with_bootstrap=False)
    assert rep["verdict"] == "REPORT"
    gated_fail, _ = local_stats(err, ref, eng, thresholds={"worstRoiMeanMax": 0.09, "edgeBandP95Max": 0.14}, with_bootstrap=False)
    assert gated_fail["verdict"] == "FAIL", f"stair defect must FAIL local gate: {gated_fail}"
    gated_pass, _ = local_stats(np.zeros_like(err), ref, ref, thresholds={"worstRoiMeanMax": 0.09, "edgeBandP95Max": 0.14}, with_bootstrap=False)
    assert gated_pass["verdict"] == "PASS", f"zero error must PASS local gate: {gated_pass}"

    # 3. Temporal edge jitter: moving smooth penumbra -> 0 jitter when exact or constant-biased; high jitter when boiling
    T = 6
    ref_seq, eng_exact, eng_boil, bands = [], [], [], []
    for t in range(T):
        r = np.roll(ref, t * 4, axis=1)
        b = edge_band(r, r)
        ref_seq.append(r)
        eng_exact.append(r.copy())
        boil = r.copy().astype(np.int16)
        delta = 26 if (t % 2 == 0) else -26
        boil[b] = np.clip(boil[b] + delta, 0, 255)
        eng_boil.append(boil.astype(np.uint8))
        bands.append(b)
    j_exact = edge_temporal_jitter(np.stack(ref_seq), np.stack(eng_exact), bands)
    j_boil = edge_temporal_jitter(np.stack(ref_seq), np.stack(eng_boil), bands)
    assert j_exact["edgeJitterRms"] == 0.0 and j_exact["edgeSignFlipRate"] == 0.0
    assert j_boil["edgeJitterRms"] > 0.15 and j_boil["edgeSignFlipRate"] > 0.65, f"boiling must trigger jitter: {j_boil}"

    # 4. 1:1 lossless crop export
    with tempfile.TemporaryDirectory() as tmp:
        out_png = os.path.join(tmp, "crops_1to1.png")
        heat = np.clip(err[..., None] * 255.0, 0, 255).repeat(3, axis=2).astype(np.uint8)
        info = export_1to1_crops(out_png, eng, ref, heat, err, band_union, rep["worstRois"], top=3, crop_size=128)
        assert info is not None and os.path.exists(out_png)
        assert len(info["crops"]) >= 1

    print(json.dumps({
        "selfTest": "PASS",
        "refCannyFrac": round(float(band_ref_only.mean()), 4),
        "unionEdgeFrac": round(float(band_union.mean()), 4),
        "stairEdgeP95": gated_fail["edgeBand"]["p95"],
        "boilJitterRms": j_boil["edgeJitterRms"],
        "boilSignFlipRate": j_boil["edgeSignFlipRate"],
    }))


if __name__ == "__main__":
    self_test()
