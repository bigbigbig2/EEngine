#!/usr/bin/env python3
"""
Integrated-Scene Cycles + Dynamic Visual Audit Analyzer.

Evaluates EEngine `0.67x` (default standard) and `1.0x` (quality) directly against independent Blender Cycles
ground truth across Static (S0) and Dynamic (D1-D4) trajectories:
  - Alignment self-checks: Cycles vs EEngine geometry round-trip (depth/normal), Cycles seed-noise FLIP floor,
    and on-screen vs pre-tonemap display delta (isolating Bloom/LocalExposure/Vignette/RCAS).
  - Full NVIDIA FLIP (Mean / Median / P95 / P99 / <0.1%) + ColorVideoVDP Image JOD & true 60 FPS Video JOD (CUDA).
  - Worst-Tile (32x32 Top-1%) & Worst-ROI (64x64) local pathology tracking (never hiding behind full-frame means).
  - Physical partitions: Disocclusion band (depth + instance_id warp), Steady Motion sharpness & motion-compensated
    temporal shimmer excess vs Cycles, High-Contrast Edge-Band FLIP & temporal jitter, EV-band bias, AOV noise.
  - Visual evidence:
      * 0.25x slow-motion 3-way MP4s (`Cycles | 0.67x | 1.0x`) + FLIP heatmap MP4s via `ffmpeg`.
      * Top-12 worst-region 4x nearest-neighbor zoom breakdown strips (Cycles | 0.67x Screen | 0.67x Lin+AgX |
        1.0x Screen | FLIP | Pre-TAA | SunShadow | GI | SSSR | AO).
"""
import argparse
import gc
import json
import math
import os
import subprocess
import sys

import cv2
import numpy as np

DIAG_DIR = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(DIAG_DIR, "lib"))
import viewing_geometry as vg  # noqa: E402
import local_metrics as lm  # noqa: E402

VIEW = None
M709_TO_2020 = np.array([
    [0.627404, 0.329282, 0.0433136],
    [0.069097, 0.919540, 0.0113612],
    [0.0163916, 0.0880132, 0.895595],
], dtype=np.float32)
LOGC_BLACK = 0.064037658
LOGC_INV_SPAN = 1.0 / (1.0 - LOGC_BLACK)


def load_rgb(path):
    if not os.path.exists(path):
        return None
    img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB) if img is not None else None


def save_png(path, rgb):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if ok:
        buf.tofile(path)


def save_jpg(path, rgb, q=90):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, q])
    if ok:
        buf.tofile(path)


def load_f32(path, h, w, c):
    if not os.path.exists(path):
        return None
    a = np.fromfile(path, dtype="<f4")
    if a.size != h * w * c:
        return None
    return a.reshape(h, w, c) if c > 1 else a.reshape(h, w)


def load_u32(path, h, w):
    if not os.path.exists(path):
        return None
    a = np.fromfile(path, dtype="<u4")
    return a.reshape(h, w) if a.size == h * w else None


def load_agx_lut(root):
    lut_path = os.path.join(root, "agx_lut_32.u8")
    raw = np.fromfile(lut_path, dtype=np.uint8)
    return raw.reshape(32, 32, 32, 4)[..., :3].astype(np.float32)


def apply_engine_agx(hdr_rgb, exposure, lut32):
    """Exact numpy port of tools/diagnostics/lib/engine-display.mjs (Rec.709 -> *exp -> Rec.2020 -> LogC -> 32^3 AgX LUT)."""
    x = np.nan_to_num(hdr_rgb * float(exposure), nan=0.0, posinf=0.0, neginf=0.0)
    x = np.maximum(x, 0.0)
    x2020 = np.maximum(x @ M709_TO_2020.T, 0.0)
    logc = (0.244161 * np.log2(5.555556 * x2020 + 0.047996)) / math.log2(10.0) + 0.386036
    u = np.clip((logc - LOGC_BLACK) * LOGC_INV_SPAN, 0.0, 1.0)
    N = 32
    f = u * (N - 1)
    i0 = np.minimum(N - 2, np.floor(f).astype(np.int32))
    t = f - i0
    x0, y0, z0 = i0[..., 0], i0[..., 1], i0[..., 2]
    tx, ty, tz = t[..., 0:1], t[..., 1:2], t[..., 2:3]
    # lut layout is [z, y, x, rgb]
    c000 = lut32[z0, y0, x0]
    c100 = lut32[z0, y0, x0 + 1]
    c010 = lut32[z0, y0 + 1, x0]
    c110 = lut32[z0, y0 + 1, x0 + 1]
    c001 = lut32[z0 + 1, y0, x0]
    c101 = lut32[z0 + 1, y0, x0 + 1]
    c011 = lut32[z0 + 1, y0 + 1, x0]
    c111 = lut32[z0 + 1, y0 + 1, x0 + 1]
    c00 = c000 * (1.0 - tx) + c100 * tx
    c10 = c010 * (1.0 - tx) + c110 * tx
    c01 = c001 * (1.0 - tx) + c101 * tx
    c11 = c011 * (1.0 - tx) + c111 * tx
    c0 = c00 * (1.0 - ty) + c10 * ty
    c1 = c01 * (1.0 - ty) + c11 * ty
    out = c0 * (1.0 - tz) + c1 * tz
    return np.clip(np.rint(out), 0, 255).astype(np.uint8)


def flip_eval(ref_u8, test_u8):
    import flip_evaluator
    r = ref_u8.astype(np.float32) / 255.0
    t = test_u8.astype(np.float32) / 255.0
    params = vg.flip_parameters(VIEW[0])
    err, mean, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=False, computeMeanError=True, parameters=params)
    heat, _, _ = flip_evaluator.evaluate(r, t, "LDR", inputsRGB=True, applyMagma=True, computeMeanError=False, parameters=params)
    err = np.asarray(err, dtype=np.float32)
    if err.ndim == 3:
        err = err[..., 0]
    heat_u8 = np.clip(np.asarray(heat, dtype=np.float32) * 255.0, 0, 255).astype(np.uint8)
    return float(mean), err, heat_u8


_CVVDP = None


def image_jod(ref_u8, test_u8):
    global _CVVDP
    import pycvvdp
    import torch
    if _CVVDP is None:
        dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        _CVVDP = pycvvdp.cvvdp(display_name=VIEW[0]["cvvdpDisplay"], heatmap=None, quiet=True, device=dev)
    with torch.inference_mode():
        q, _ = _CVVDP.predict(test_u8, ref_u8, dim_order="HWC")
    return round(float(q), 3)


def video_jod(ref_fhwc, test_fhwc, fps=60.0):
    import pycvvdp
    import torch
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    metric = pycvvdp.cvvdp(display_name=VIEW[0]["cvvdpDisplay"], heatmap=None, quiet=True, device=dev)
    try:
        with torch.inference_mode():
            qv, _ = metric.predict(test_fhwc, ref_fhwc, dim_order="FHWC", frames_per_second=float(fps))
            T = ref_fhwc.shape[0]
            idxs = sorted(set([0, T // 2, max(0, T - 1)]))
            stills = [float(metric.predict(test_fhwc[k], ref_fhwc[k], dim_order="HWC")[0]) for k in idxs]
        still_mean = float(np.mean(stills))
        return {
            "videoJod": round(float(qv), 3),
            "staticSampleJodMean": round(still_mean, 3),
            "temporalPenaltyJod": round(still_mean - float(qv), 3),
            "device": str(dev),
        }
    finally:
        del metric
        gc.collect()
        if dev.type == "cuda":
            torch.cuda.empty_cache()


def worst_tiles(err, tile=32, top_k=5):
    h, w = err.shape
    ty, tx = h // tile, w // tile
    grid = err[:ty * tile, :tx * tile].reshape(ty, tile, tx, tile).mean(axis=(1, 3))
    flat = grid.ravel()
    top1_pct = float(np.percentile(flat, 99))
    order = np.argsort(flat)[::-1]
    picked = []
    for idx in order:
        gy, gx = divmod(int(idx), tx)
        cx, cy = gx * tile + tile // 2, gy * tile + tile // 2
        if any(abs(cx - p["cx"]) < tile * 2 and abs(cy - p["cy"]) < tile * 2 for p in picked):
            continue
        picked.append({"x": gx * tile, "y": gy * tile, "cx": cx, "cy": cy, "mean": round(float(flat[idx]), 4)})
        if len(picked) >= top_k:
            break
    return {"tileSize": tile, "top1PctTileMean": round(top1_pct, 4), "worstTiles": picked}


def laplacian_energy(rgb):
    g = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    lap = cv2.Laplacian(g, cv2.CV_32F)[2:-2, 2:-2]
    return float(np.sqrt(max(0.0, float(np.mean(lap ** 2)))))


def nearest_grid(data, height, width):
    rows = np.minimum(((np.arange(height) + 0.5) * data.shape[0] / height).astype(int), data.shape[0] - 1)
    cols = np.minimum(((np.arange(width) + 0.5) * data.shape[1] / width).astype(int), data.shape[1] - 1)
    return data[rows[:, None], cols]


def velocity_grid(data, height, width):
    if data.ndim != 3 or data.shape[2] != 4:
        raise ValueError("velocity requires xy, valid, path")
    result = nearest_grid(data, height, width).copy()
    result[..., 0] *= width / data.shape[1]
    result[..., 1] *= height / data.shape[0]
    return result


def projected_history(velocity):
    height, width = velocity.shape[:2]
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    return xx - velocity[..., 0], yy - velocity[..., 1]


def compute_disocclusion_and_shimmer(prev_u8, cur_u8, prev_depth, cur_depth, prev_id, cur_id, velocity):
    h, w = cur_u8.shape[:2]
    if any(plane is None or plane.shape[:2] != (h, w) for plane in (prev_u8, prev_depth, cur_depth, prev_id, cur_id, velocity)):
        raise ValueError("missing or misaligned motion input")
    dx, dy = velocity[..., 0], velocity[..., 1]
    map_x, map_y = projected_history(velocity)
    valid = (velocity[..., 2] == 1) & np.isfinite(map_x) & np.isfinite(map_y) & np.isfinite(cur_depth) & (cur_depth > 0)
    oob = (map_x < 1) | (map_x > w - 2) | (map_y < 1) | (map_y > h - 2)
    valid &= ~oob
    map_x, map_y = np.where(valid, map_x, 0), np.where(valid, map_y, 0)
    xp, yp = np.rint(map_x).astype(int), np.rint(map_y).astype(int)
    wd = prev_depth[yp, xp]
    rel_d = np.abs(cur_depth - wd) / np.maximum(np.minimum(cur_depth, wd), 0.1)
    disocc = valid & ((wd <= 0) | ~np.isfinite(wd) | (rel_d > 0.08) | (cur_id != prev_id[yp, xp]))
    disocc_u8 = valid & (cv2.dilate(disocc.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0)
    steady = valid & ~disocc_u8
    warped = cv2.remap(prev_u8, map_x, map_y, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    # Motion-compensated temporal shimmer on steady pixels (luminance diff)
    cur_y = (0.2126 * cur_u8[..., 0] + 0.7152 * cur_u8[..., 1] + 0.0722 * cur_u8[..., 2]) / 255.0
    wrp_y = (0.2126 * warped[..., 0] + 0.7152 * warped[..., 1] + 0.0722 * warped[..., 2]) / 255.0
    diff_y = np.abs(cur_y - wrp_y)
    # High-pass to focus on shimmer/boil rather than slow lighting drift
    hp = np.abs(diff_y - cv2.GaussianBlur(diff_y.astype(np.float32), (5, 5), 1.0))
    shimmer_p99 = round(float(np.percentile(hp[steady], 99)), 5) if steady.any() else None
    shimmer_rms = round(float(np.sqrt(np.mean((diff_y[steady]) ** 2))), 5) if steady.any() else None
    speed_px = np.hypot(dx[valid], dy[valid])
    return {
        "disoccMask": disocc_u8,
        "steadyMask": steady,
        "disoccFraction": round(float(disocc_u8.mean()), 4),
        "shimmerRms": shimmer_rms,
        "validPixels": int(valid.sum()),
        "steadyPixels": int(steady.sum()),
        "invalidPixels": int((~valid).sum()),
        "shimmerP99": shimmer_p99,
        "shimmerMap": hp,
        "speedP95Px": round(float(np.percentile(speed_px, 95)), 2) if speed_px.size else None,
        "speedMeanPx": round(float(np.mean(speed_px)), 2) if speed_px.size else None,
    }


def load_channel_resized(dir_path, filename, fmeta, ch_key, target_h, target_w, comps, is_u32=False):
    fp = os.path.join(dir_path, filename)
    if not os.path.exists(fp):
        return None
    ch_info = (fmeta.get("channels") or {}).get(ch_key) or (fmeta.get("aovs") or {}).get(ch_key) or {}
    h = int(ch_info.get("height", target_h))
    w = int(ch_info.get("width", target_w))
    arr = load_u32(fp, h, w) if is_u32 else load_f32(fp, h, w, comps)
    if arr is None:
        return None
    if ch_key == "velocity":
        if ch_info.get("convention") != "cur-minus-prev-px-unjittered" or ch_info.get("components") != 4:
            raise ValueError("missing velocity convention or valid bit")
        return velocity_grid(arr, target_h, target_w)
    if h == target_h and w == target_w:
        return arr
    if is_u32 or ch_key == "depth":
        return nearest_grid(arr, target_h, target_w)
    return cv2.resize(arr, (target_w, target_h), interpolation=cv2.INTER_LINEAR)


def motion_planes(directory, meta, height, width):
    depth = load_channel_resized(directory, "depth.f32", meta, "depth", height, width, 1)
    velocity = load_channel_resized(directory, "velocity.f32", meta, "velocity", height, width, 4)
    identity = load_channel_resized(directory, "instance_id.u32", meta, "instance_id", height, width, 1, is_u32=True)
    if depth is None or velocity is None or identity is None:
        raise ValueError(f"missing motion channels: {directory}")
    return depth, velocity, identity


def check_pair(trajectory, native, reference, frame):
    entries = [trajectory["entries"][frame]]
    if native is not None:
        entries.append(native["entries"][frame])
    identity = reference.get("identity", {})
    if identity.get("tier") != "integrated-fast" or identity.get("trajectory") != trajectory["id"] or identity.get("frame") != frame:
        raise ValueError("reference tier, trajectory or frame mismatch")
    for entry in entries:
        capture = entry.get("identity", {})
        if entry.get("frame") != frame or capture.get("sample") != frame or capture.get("event") != trajectory["id"]:
            raise ValueError("wrong capture frame")
        for field in ("cameraHash", "configHash", "worldHash"):
            if not capture.get(field) or identity.get("capture", {}).get(field) != capture[field]:
                raise ValueError(f"{field} mismatch at frame {frame}")


def geometry_roundtrip(eng_depth, eng_normal, cyc_pos, cyc_nrm, cam_dict):
    if eng_depth is None or cyc_pos is None:
        return None
    h, w = eng_depth.shape
    valid = (eng_depth > 0.05) & (eng_depth < 500.0) & np.isfinite(eng_depth)
    cam_pos = np.array(cam_dict["position"], dtype=np.float32).reshape(1, 1, 3)
    # EEngine depth_linear stores Euclidean camera-to-surface distance (verified 0.009% match on s0_atrium)
    cyc_dist = np.linalg.norm(cyc_pos - cam_pos, axis=2)
    cyc_hit = (np.linalg.norm(cyc_pos, axis=2) > 1e-5) & (cyc_dist > 0.05)
    m = valid & cyc_hit
    if not m.any():
        return {"validPx": 0, "depthMatch": 0.0}
    gx = np.abs(cv2.Sobel(eng_depth, cv2.CV_32F, 1, 0, ksize=3))
    gy = np.abs(cv2.Sobel(eng_depth, cv2.CV_32F, 0, 1, ksize=3))
    interior = m & ((gx + gy) < eng_depth * 0.15)
    if not interior.any():
        interior = m
    rel_err = np.abs(eng_depth[interior] - cyc_dist[interior]) / np.maximum(cyc_dist[interior], 0.25)
    depth_match = float((rel_err < 0.02).mean())
    nrm_match = None
    if eng_normal is not None and cyc_nrm is not None:
        en = eng_normal[interior]
        cn = cyc_nrm[interior]
        el = np.linalg.norm(en, axis=1, keepdims=True)
        cl = np.linalg.norm(cn, axis=1, keepdims=True)
        ok = (el[:, 0] > 0.5) & (cl[:, 0] > 0.5)
        if ok.any():
            dots = np.abs(np.sum((en[ok] / el[ok]) * (cn[ok] / cl[ok]), axis=1))
            nrm_match = round(float((dots > 0.90).mean()), 4)
    return {
        "interiorPx": int(interior.sum()),
        "depthRelMedian": round(float(np.median(rel_err)), 4),
        "depthMatch2Pct": round(depth_match, 4),
        "normalMatch090": nrm_match,
    }


def aov_pathology_metrics(aov_dir, fmeta, h, w, cyc_ao=None):
    out = {}
    ss = load_channel_resized(aov_dir, "aov_sun_shadow.f32", fmeta, "sun_shadow", h, w, 1)
    if ss is not None:
        penumbra = (ss > 0.03) & (ss < 0.97)
        if penumbra.sum() > 200:
            lap = np.abs(cv2.Laplacian(ss, cv2.CV_32F))
            out["sunShadowPenumbra"] = {
                "pixels": int(penumbra.sum()),
                "fraction": round(float(penumbra.mean()), 4),
                "highFreqNoiseMean": round(float(lap[penumbra].mean()), 4),
                "highFreqNoiseP95": round(float(np.percentile(lap[penumbra], 95)), 4),
            }
    ao = load_channel_resized(aov_dir, "aov_ao.f32", fmeta, "ao", h, w, 1)
    if ao is not None:
        out["ao"] = {"mean": round(float(np.nanmean(ao)), 4), "p05": round(float(np.nanpercentile(ao, 5)), 4)}
        if cyc_ao is not None:
            out["ao"]["cyclesContactAoMean"] = round(float(np.nanmean(cyc_ao)), 4)
            out["ao"]["absDiffVsCyclesAo"] = round(float(np.nanmean(np.abs(ao - cyc_ao))), 4)
    sssr = load_channel_resized(aov_dir, "aov_sssr_raw.f32", fmeta, "sssr_raw", h, w, 3)
    if sssr is not None:
        lum = 0.2126 * sssr[..., 0] + 0.7152 * sssr[..., 1] + 0.0722 * sssr[..., 2]
        active = lum > 0.005
        if active.sum() > 200:
            med = cv2.medianBlur(lum.astype(np.float32), 3)
            speckle = np.abs(lum - med) / np.maximum(med, 0.05)
            out["sssrRaw"] = {
                "activeFraction": round(float(active.mean()), 4),
                "speckleP95": round(float(np.percentile(speckle[active], 95)), 4),
                "speckleOver0_5Frac": round(float((speckle[active] > 0.5).mean()), 4),
            }
    gi = load_channel_resized(aov_dir, "aov_indirect_diffuse.f32", fmeta, "indirect_diffuse", h, w, 3)
    if gi is not None:
        lum = 0.2126 * gi[..., 0] + 0.7152 * gi[..., 1] + 0.0722 * gi[..., 2]
        out["indirectDiffuse"] = {"meanLum": round(float(np.nanmean(lum)), 5), "p99Lum": round(float(np.nanpercentile(lum, 99)), 5)}
    return out


def tone_vis_aov(arr, exposure=1.0, is_scalar=False):
    if arr is None:
        return None
    if is_scalar:
        v = np.clip(np.nan_to_num(arr, 0.0), 0.0, 1.0)
        g = (v * 255.0).astype(np.uint8)
        return np.stack([g, g, g], axis=2)
    x = np.maximum(np.nan_to_num(arr, 0.0) * exposure, 0.0)
    tm = x / (1.0 + x)
    srgb = np.power(np.clip(tm, 0.0, 1.0), 1.0 / 2.2)
    return (srgb * 255.0).astype(np.uint8)


def crop_4x(img, cx, cy, patch=96, zoom=4):
    h, w = img.shape[:2]
    half = patch // 2
    x0 = max(0, min(w - patch, int(cx) - half))
    y0 = max(0, min(h - patch, int(cy) - half))
    sub = img[y0:y0 + patch, x0:x0 + patch]
    return cv2.resize(sub, (patch * zoom, patch * zoom), interpolation=cv2.INTER_NEAREST)


def make_breakdown_strip(out_path, title, cx, cy, panels_row1, panels_row2, patch=96, zoom=4):
    cell = patch * zoom
    cols = max(len(panels_row1), len(panels_row2))
    gap = 6
    hdr = 34
    lbl_h = 26
    total_w = cols * cell + (cols + 1) * gap
    rows = 2 if panels_row2 else 1
    total_h = hdr + rows * (cell + lbl_h + gap) + gap
    canvas = np.full((total_h, total_w, 3), 18, dtype=np.uint8)
    cv2.putText(canvas, title, (10, 23), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (240, 240, 245), 1, cv2.LINE_AA)
    for r_idx, row_panels in enumerate([panels_row1, panels_row2] if panels_row2 else [panels_row1]):
        y_top = hdr + r_idx * (cell + lbl_h + gap)
        for c_idx, (label, img) in enumerate(row_panels):
            x_left = gap + c_idx * (cell + gap)
            cv2.putText(canvas, label, (x_left + 4, y_top + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.50, (215, 222, 235), 1, cv2.LINE_AA)
            if img is not None:
                # Resize AOV if captured at internal resolution
                if img.shape[0] != 1080 or img.shape[1] != 1920:
                    img_full = cv2.resize(img, (1920, 1080), interpolation=cv2.INTER_NEAREST)
                else:
                    img_full = img
                canvas[y_top + lbl_h:y_top + lbl_h + cell, x_left:x_left + cell] = crop_4x(img_full, cx, cy, patch=patch, zoom=zoom)
            else:
                cv2.putText(canvas, "N/A", (x_left + cell // 2 - 20, y_top + lbl_h + cell // 2), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (120, 120, 130), 2, cv2.LINE_AA)
    save_png(out_path, canvas)


def encode_mp4_from_frames(frame_dir, pattern, out_mp4, fps=15):
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", str(fps),
        "-i", os.path.join(frame_dir, pattern),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16",
        out_mp4,
    ]
    subprocess.run(cmd, check=True)


def annotate_tile(img, text, w_out, h_out, box=None):
    im = img.copy()
    if box is not None:
        cv2.rectangle(im, (box[0], box[1]), (box[0] + box[2], box[1] + box[3]), (255, 60, 60), 3)
    small = cv2.resize(im, (w_out, h_out), interpolation=cv2.INTER_AREA)
    cv2.rectangle(small, (0, 0), (w_out, 30), (15, 16, 20), -1)
    cv2.putText(small, text, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.56, (240, 242, 248), 1, cv2.LINE_AA)
    return small


def main():
    global VIEW
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True, help="Scene audit directory (contains scale_067, scale_100, cycles_out)")
    ap.add_argument("--reference-exposure", type=float, default=1.0)
    args = ap.parse_args()
    if not math.isfinite(args.reference_exposure) or args.reference_exposure <= 0:
        raise ValueError("reference exposure must be finite and positive")
    root = os.path.abspath(args.root)
    VIEW = vg.require()
    lut32 = load_agx_lut(root)

    with open(os.path.join(root, "scale_067", "capture_manifest.json"), "r", encoding="utf-8") as f:
        m067 = json.load(f)
    m100_path = os.path.join(root, "scale_100", "capture_manifest.json")
    m100 = json.load(open(m100_path, "r", encoding="utf-8")) if os.path.exists(m100_path) else None
    W, H = m067["viewport"]
    cyc_root = os.path.join(root, "cycles_out")
    crops_dir = os.path.join(root, "crops")
    os.makedirs(crops_dir, exist_ok=True)

    report = {
        "scene": m067["scene"],
        "referenceTier": "integrated-fast",
        "referenceExposure": args.reference_exposure,
        "judgeEligible": False,
        "viewport": [W, H],
        "viewingGeometry": VIEW[0],
        "cyclesTiming": json.load(open(os.path.join(cyc_root, "cycles_timing.json"), "r", encoding="utf-8")) if os.path.exists(os.path.join(cyc_root, "cycles_timing.json")) else None,
        "alignment": {},
        "s0": {},
        "trajectories": {},
        "d5": json.load(open(os.path.join(root, "d5_realtime", "d5_realtime.json"), "r", encoding="utf-8")) if os.path.exists(os.path.join(root, "d5_realtime", "d5_realtime.json")) else None,
        "worstCropCandidates": [],
    }

    all_crop_jobs = []  # (severity_score, metadata_dict)

    # =========================================================================
    # 1. S0 Static Precision Analysis vs Cycles
    # =========================================================================
    for idx, pose in enumerate(m067["s0"]):
        pid = pose["id"]
        d067 = os.path.join(root, "scale_067", "s0", pid)
        d100 = os.path.join(root, "scale_100", "s0", pid) if m100 else None
        dcyc = os.path.join(cyc_root, "s0", pid)

        f067 = json.load(open(os.path.join(d067, "frame.json"), "r", encoding="utf-8"))
        exp067 = float(f067["exposure"]["exposure"]) * float(f067["exposure"].get("displayExposure", 1.0))
        cyc_hdr = load_f32(os.path.join(dcyc, "combined.f32"), H, W, 3)
        eng067_hdr = load_f32(os.path.join(d067, "hdr.f32"), H, W, 3)
        scr067 = load_rgb(os.path.join(d067, "screen.png"))
        cyc_agx = apply_engine_agx(cyc_hdr, exp067, lut32)
        eng067_agx = apply_engine_agx(eng067_hdr, exp067, lut32)
        save_png(os.path.join(dcyc, "cycles_agx.png"), cyc_agx)
        save_png(os.path.join(d067, "engine_linear_agx.png"), eng067_agx)

        # Alignment & noise floor checks
        if idx == 0:
            s1_hdr = load_f32(os.path.join(dcyc, "seed1_combined.f32"), H, W, 3)
            if s1_hdr is not None:
                s1_agx = apply_engine_agx(s1_hdr, exp067, lut32)
                sf_m, sf_err, _ = flip_eval(cyc_agx, s1_agx)
                report["alignment"]["cyclesSelfNoiseFloor"] = {
                    "pose": pid,
                    "flipMean": round(sf_m, 4),
                    "flipP95": round(float(np.percentile(sf_err, 95)), 4),
                    "pixelsBelow0_1": round(float((sf_err < 0.1).mean()), 4),
                    "jod": image_jod(cyc_agx, s1_agx),
                }
        rt = geometry_roundtrip(
            load_channel_resized(d067, "depth.f32", f067, "depth", H, W, 1),
            load_channel_resized(d067, "normal.f32", f067, "normal", H, W, 3),
            load_f32(os.path.join(dcyc, "position.f32"), H, W, 3),
            load_f32(os.path.join(dcyc, "normal.f32"), H, W, 3),
            f067["camera"],
        )
        report["alignment"][pid] = rt

        # Post-process delta (Screen vs Pre-Present Linear+AgX)
        pp_m, pp_err, _ = flip_eval(eng067_agx, scr067)

        # Score 0.67x Screen & Linear+AgX vs Cycles
        m_067_scr, err_067_scr, heat_067_scr = flip_eval(cyc_agx, scr067)
        m_067_lin, err_067_lin, heat_067_lin = flip_eval(cyc_agx, eng067_agx)
        loc_067, _ = lm.local_stats(err_067_scr, cyc_agx, test_rgb=scr067, with_bootstrap=False)
        wt_067 = worst_tiles(err_067_scr, tile=32, top_k=4)
        save_jpg(os.path.join(d067, "flip_vs_cycles_screen.jpg"), heat_067_scr)
        save_jpg(os.path.join(d067, "flip_vs_cycles_linear.jpg"), heat_067_lin)

        entry = {
            "label": pose["label"],
            "exposure067": round(exp067, 4),
            "postProcessDeltaScreenVsLin": {
                "flipMean": round(pp_m, 4),
                "flipP95": round(float(np.percentile(pp_err, 95)), 4),
            },
            "scale067_screen_vs_cycles": {
                "flipMean": round(m_067_scr, 4),
                "flipMedian": round(float(np.median(err_067_scr)), 4),
                "flipP95": round(float(np.percentile(err_067_scr, 95)), 4),
                "flipP99": round(float(np.percentile(err_067_scr, 99)), 4),
                "pixelsBelow0_1": round(float((err_067_scr < 0.1).mean()), 4),
                "jod": image_jod(cyc_agx, scr067),
                "sharpRatioVsCycles": round(laplacian_energy(scr067) / max(laplacian_energy(cyc_agx), 1e-6), 4),
                "local": loc_067,
                "worstTiles": wt_067,
            },
            "scale067_linearAgx_vs_cycles": {
                "flipMean": round(m_067_lin, 4),
                "flipP95": round(float(np.percentile(err_067_lin, 95)), 4),
                "pixelsBelow0_1": round(float((err_067_lin < 0.1).mean()), 4),
                "jod": image_jod(cyc_agx, eng067_agx),
            },
            "aovs067": aov_pathology_metrics(d067, f067, H, W, load_f32(os.path.join(dcyc, "contactAo.f32"), H, W, 1)),
        }

        scr100 = None
        if d100 and os.path.exists(os.path.join(d100, "screen.png")):
            f100 = json.load(open(os.path.join(d100, "frame.json"), "r", encoding="utf-8"))
            exp100 = float(f100["exposure"]["exposure"]) * float(f100["exposure"].get("displayExposure", 1.0))
            eng100_hdr = load_f32(os.path.join(d100, "hdr.f32"), H, W, 3)
            scr100 = load_rgb(os.path.join(d100, "screen.png"))
            cyc_agx_100 = apply_engine_agx(cyc_hdr, exp100, lut32)
            eng100_agx = apply_engine_agx(eng100_hdr, exp100, lut32)
            m_100_scr, err_100_scr, heat_100_scr = flip_eval(cyc_agx_100, scr100)
            m_100_lin, err_100_lin, _ = flip_eval(cyc_agx_100, eng100_agx)
            m_067_100, err_067_100, _ = flip_eval(scr100, scr067)
            loc_100, _ = lm.local_stats(err_100_scr, cyc_agx_100, test_rgb=scr100, with_bootstrap=False)
            save_jpg(os.path.join(d100, "flip_vs_cycles_screen.jpg"), heat_100_scr)
            entry["exposure100"] = round(exp100, 4)
            entry["scale100_screen_vs_cycles"] = {
                "flipMean": round(m_100_scr, 4),
                "flipMedian": round(float(np.median(err_100_scr)), 4),
                "flipP95": round(float(np.percentile(err_100_scr, 95)), 4),
                "flipP99": round(float(np.percentile(err_100_scr, 99)), 4),
                "pixelsBelow0_1": round(float((err_100_scr < 0.1).mean()), 4),
                "jod": image_jod(cyc_agx_100, scr100),
                "sharpRatioVsCycles": round(laplacian_energy(scr100) / max(laplacian_energy(cyc_agx_100), 1e-6), 4),
                "local": loc_100,
            }
            entry["scale100_linearAgx_vs_cycles"] = {
                "flipMean": round(m_100_lin, 4),
                "flipP95": round(float(np.percentile(err_100_lin, 95)), 4),
                "pixelsBelow0_1": round(float((err_100_lin < 0.1).mean()), 4),
                "jod": image_jod(cyc_agx_100, eng100_agx),
            }
            entry["scale067_vs_100_screen"] = {
                "flipMean": round(m_067_100, 4),
                "flipP95": round(float(np.percentile(err_067_100, 95)), 4),
                "jod": image_jod(scr100, scr067),
                "sharpRatio067Over100": round(laplacian_energy(scr067) / max(laplacian_energy(scr100), 1e-6), 4),
            }

        report["s0"][pid] = entry
        print(f"[analyze] S0 {pid}: 0.67x JOD={entry['scale067_screen_vs_cycles']['jod']} FLIP={entry['scale067_screen_vs_cycles']['flipMean']} (<0.1={entry['scale067_screen_vs_cycles']['pixelsBelow0_1']*100:.1f}%) | 1.0x JOD={entry.get('scale100_screen_vs_cycles',{}).get('jod')} FLIP={entry.get('scale100_screen_vs_cycles',{}).get('flipMean')}", flush=True)

        # Register top-2 worst static regions per view for 4x AOV breakdown strips
        for rank_t, wt in enumerate(wt_067["worstTiles"][:2]):
            all_crop_jobs.append((wt["mean"], {
                "tag": f"S0_{pid}_t{rank_t}",
                "desc": f"S0 {pid} | tile FLIP={wt['mean']:.3f} @ ({wt['cx']},{wt['cy']})",
                "cx": wt["cx"], "cy": wt["cy"],
                "exp": exp067,
                "cyc": cyc_agx, "scr067": scr067, "lin067": eng067_agx, "scr100": scr100, "heat": heat_067_scr,
                "aovDir": d067,
            }))

    # =========================================================================
    # 2. Dynamic Trajectories (D1..D4) vs Cycles + Slow-Mo MP4s + Worst Regions
    # =========================================================================
    for traj in m067["trajectories"]:
        tid = traj["id"]
        n_frames = int(traj["frames"])
        tdir_cyc = os.path.join(cyc_root, tid)
        tdir_067 = os.path.join(root, "scale_067", tid)
        tdir_100 = os.path.join(root, "scale_100", tid) if m100 else None
        vid_tmp_tri = os.path.join(root, "_tmp_tri", tid)
        vid_tmp_flp = os.path.join(root, "_tmp_flp", tid)
        os.makedirs(vid_tmp_tri, exist_ok=True)
        os.makedirs(vid_tmp_flp, exist_ok=True)

        seq_cyc, seq_067, seq_067_lin, seq_100, seq_100_lin = [], [], [], [], []
        native = next((entry for entry in m100["trajectories"] if entry["id"] == tid), None) if m100 else None
        if m100 and (not native or native["frames"] != n_frames):
            raise ValueError("native trajectory missing or incomplete")
        per_frame = []
        exposures_067 = []
        prev_067, prev_100, prev_cyc = None, None, None
        prev_d067, prev_id067, prev_d100, prev_id100 = None, None, None, None

        worst_frame_idx = 0
        worst_frame_score = -1.0
        worst_frame_data = None
        best_aov_frame_data = None
        best_aov_score = -1.0

        for fi in range(n_frames):
            fn = f"f{fi:03d}"
            f067_dir = os.path.join(tdir_067, fn)
            f100_dir = os.path.join(tdir_100, fn) if tdir_100 else None
            fcyc_dir = os.path.join(tdir_cyc, fn)

            fmeta = json.load(open(os.path.join(f067_dir, "frame.json"), "r", encoding="utf-8"))
            exp067 = float(fmeta["exposure"]["exposure"]) * float(fmeta["exposure"].get("displayExposure", 1.0))
            exposures_067.append(exp067)

            with open(os.path.join(fcyc_dir, "reference.json"), encoding="utf-8") as source:
                reference = json.load(source)
            check_pair(traj, native, reference, fi)
            if reference["identity"]["input"] != report["cyclesTiming"]["inputHash"]:
                raise ValueError("reference and batch mismatch")
            cyc_hdr = load_f32(os.path.join(fcyc_dir, "combined.f32"), H, W, 3)
            hdr067 = load_f32(os.path.join(f067_dir, "hdr.f32"), H, W, 3)
            scr067 = load_rgb(os.path.join(f067_dir, "screen.png"))
            cyc_agx = apply_engine_agx(cyc_hdr, args.reference_exposure, lut32)
            lin067 = apply_engine_agx(hdr067, args.reference_exposure, lut32)
            scr100 = load_rgb(os.path.join(f100_dir, "screen.png")) if (f100_dir and os.path.exists(os.path.join(f100_dir, "screen.png"))) else None

            if m100 and scr100 is None:
                raise ValueError(f"missing native screen at frame {fi}")
            seq_cyc.append(cyc_agx)
            seq_067.append(scr067)
            seq_067_lin.append(lin067)
            if scr100 is not None:
                seq_100.append(scr100)

            m067_f, err067, heat067 = flip_eval(cyc_agx, scr067)
            m067_lin_f, err067_lin, _ = flip_eval(cyc_agx, lin067)
            wt = worst_tiles(err067, tile=32, top_k=3)
            loc_f, edge_m = lm.local_stats(err067, cyc_agx, test_rgb=scr067, with_bootstrap=False)

            m100_f, err100 = (None, None)
            m_scale_diff = None
            if scr100 is not None:
                f100_meta = json.load(open(os.path.join(f100_dir, "frame.json"), "r", encoding="utf-8"))
                exp100 = float(f100_meta["exposure"]["exposure"]) * float(f100_meta["exposure"].get("displayExposure", 1.0))
                lin100 = apply_engine_agx(load_f32(os.path.join(f100_dir, "hdr.f32"), H, W, 3), args.reference_exposure, lut32)
                seq_100_lin.append(lin100)
                m100_f, err100, _ = flip_eval(cyc_agx, scr100)
                m_scale_diff, _, _ = flip_eval(scr100, scr067)

            cur_d067, cur_v067, cur_id067 = motion_planes(f067_dir, fmeta, H, W)
            cur_d100, cur_v100, cur_id100 = motion_planes(f100_dir, f100_meta, H, W) if scr100 is not None else (None, None, None)
            dyn_part = None
            if fi > 0 and prev_067 is not None and cur_v067 is not None:
                p067 = compute_disocclusion_and_shimmer(prev_067, scr067, prev_d067, cur_d067, prev_id067, cur_id067, cur_v067)
                pcyc = compute_disocclusion_and_shimmer(prev_cyc, cyc_agx, prev_d067, cur_d067, prev_id067, cur_id067, cur_v067)
                p100 = compute_disocclusion_and_shimmer(prev_100, scr100, prev_d100, cur_d100, prev_id100, cur_id100, cur_v100) if (scr100 is not None and prev_100 is not None) else None
                dm100 = p100["disoccMask"] if p100 else None
                dm = p067["disoccMask"]
                sm = p067["steadyMask"]
                dyn_part = {
                    "speedP95Px": p067["speedP95Px"],
                    "disoccFraction": p067["disoccFraction"],
                    "disoccFlipP95_067": round(float(np.percentile(err067[dm], 95)), 4) if dm.any() else None,
                    "disoccFlipMean_067": round(float(err067[dm].mean()), 4) if dm.any() else None,
                    "disoccFlipP95_100": round(float(np.percentile(err100[dm100], 95)), 4) if dm100 is not None and dm100.any() else None,
                    "support067": [p067["validPixels"], p067["steadyPixels"], p067["invalidPixels"]],
                    "support100": [p100["validPixels"], p100["steadyPixels"], p100["invalidPixels"]] if p100 else None,
                    "steadyFlipMean_067": round(float(err067[sm].mean()), 4) if sm.any() else None,
                    "shimmerP99_067": p067["shimmerP99"],
                    "shimmerP99_100": p100["shimmerP99"] if p100 else None,
                    "shimmerP99_cycles": pcyc["shimmerP99"],
                    "shimmerExcess_067_over_cycles": round(p067["shimmerP99"] - pcyc["shimmerP99"], 5) if p067["steadyPixels"] else None,
                }

            rec = {
                "frame": fi,
                "exposure067": round(exp067, 4),
                "exposure100": round(exp100, 4) if scr100 is not None else None,
                "flipMean_067": round(m067_f, 4),
                "flipP95_067": round(float(np.percentile(err067, 95)), 4),
                "flipP99_067": round(float(np.percentile(err067, 99)), 4),
                "pixelsBelow0_1_067": round(float((err067 < 0.1).mean()), 4),
                "flipMean_067_lin": round(m067_lin_f, 4),
                "edgeBandP95_067": loc_f.get("edgeBand", {}).get("p95"),
                "worstTileTop1Pct_067": wt["top1PctTileMean"],
                "worstTile": wt["worstTiles"][0] if wt["worstTiles"] else None,
                "sharpRatio_067": round(laplacian_energy(scr067) / max(laplacian_energy(cyc_agx), 1e-6), 4),
                "flipMean_100": round(m100_f, 4) if m100_f is not None else None,
                "flipP95_100": round(float(np.percentile(err100, 95)), 4) if err100 is not None else None,
                "pixelsBelow0_1_100": round(float((err100 < 0.1).mean()), 4) if err100 is not None else None,
                "sharpRatio_100": round(laplacian_energy(scr100) / max(laplacian_energy(cyc_agx), 1e-6), 4) if scr100 is not None else None,
                "scaleDiff_067_vs_100": round(m_scale_diff, 4) if m_scale_diff is not None else None,
                "dynamic": dyn_part,
            }
            per_frame.append(rec)

            # Track worst dynamic frame & worst AOV-equipped dynamic frame for 4x crops
            score = wt["top1PctTileMean"] + (dyn_part["disoccFlipP95_067"] * 0.5 if (dyn_part and dyn_part["disoccFlipP95_067"]) else 0.0)
            if score > worst_frame_score:
                worst_frame_score = score
                worst_frame_idx = fi
                worst_frame_data = (wt["worstTiles"][0], exp067, cyc_agx, scr067, lin067, scr100, heat067, f067_dir)
            if os.path.exists(os.path.join(f067_dir, "aov_pre_taa_hdr.f32")) and score > best_aov_score:
                best_aov_score = score
                best_aov_frame_data = (fi, wt["worstTiles"][0], exp067, cyc_agx, scr067, lin067, scr100, heat067, f067_dir)

            # Render MP4 frames (3-way triptych 640x360x3 = 1920x390 + 2-way FLIP 960x540x2 = 1920x570)
            box = (wt["worstTiles"][0]["x"] - 32, wt["worstTiles"][0]["y"] - 32, 96, 96) if wt["worstTiles"] else None
            c_tile = annotate_tile(cyc_agx, f"Cycles Fast | f{fi:02d}", 640, 360)
            e67_tile = annotate_tile(scr067, f"EEngine 0.67x | FLIP={m067_f:.3f} P95={rec['flipP95_067']:.3f}", 640, 360, box=box)
            e100_tile = annotate_tile(scr100 if scr100 is not None else scr067, f"EEngine 1.0x | FLIP={m100_f:.3f}" if m100_f is not None else "1.0x N/A", 640, 360)
            save_jpg(os.path.join(vid_tmp_tri, f"frame_{fi:03d}.jpg"), np.hstack([c_tile, e67_tile, e100_tile]), q=92)

            fl_left = annotate_tile(scr067, f"{tid} f{fi:02d} | 0.67x Screen (Top1%={wt['top1PctTileMean']:.3f})", 960, 540, box=box)
            fl_right = annotate_tile(heat067, f"0.67x vs Cycles FLIP | <0.1={rec['pixelsBelow0_1_067']*100:.1f}%", 960, 540, box=box)
            save_jpg(os.path.join(vid_tmp_flp, f"frame_{fi:03d}.jpg"), np.hstack([fl_left, fl_right]), q=92)

            prev_067, prev_100, prev_cyc = scr067, scr100, cyc_agx
            prev_d067, prev_id067 = cur_d067, cur_id067
            prev_d100, prev_id100 = cur_d100, cur_id100

        # Video JOD (true 60 FPS FHWC on CUDA!)
        arr_cyc = np.stack(seq_cyc, axis=0)
        arr_067 = np.stack(seq_067, axis=0)
        arr_067_lin = np.stack(seq_067_lin, axis=0)
        vj_067 = video_jod(arr_cyc, arr_067, fps=60.0)
        vj_067_lin = video_jod(arr_cyc, arr_067_lin, fps=60.0)
        vj_100 = video_jod(arr_cyc, np.stack(seq_100, axis=0), fps=60.0) if len(seq_100) == n_frames else None
        vj_100_lin = video_jod(arr_cyc, np.stack(seq_100_lin, axis=0), fps=60.0) if m100 else None
        vj_scale = video_jod(np.stack(seq_100, axis=0), arr_067, fps=60.0) if len(seq_100) == n_frames else None

        # Encode 0.25x slow-motion MP4 videos (15 fps = 0.25x of 60 FPS)
        mp4_tri = os.path.join(root, f"{tid}_triptych_025x.mp4")
        mp4_flp = os.path.join(root, f"{tid}_flip_025x.mp4")
        encode_mp4_from_frames(vid_tmp_tri, "frame_%03d.jpg", mp4_tri, fps=15)
        encode_mp4_from_frames(vid_tmp_flp, "frame_%03d.jpg", mp4_flp, fps=15)

        # Exposure pumping stats
        ev_log = [math.log2(max(e, 1e-6)) for e in exposures_067]
        ev_steps = [abs(ev_log[k] - ev_log[k - 1]) for k in range(1, len(ev_log))]
        dyn_valid = [r["dynamic"] for r in per_frame if r["dynamic"] is not None]
        disocc_p95s = [d["disoccFlipP95_067"] for d in dyn_valid if d["disoccFlipP95_067"] is not None]

        tsum = {
            "label": traj["label"],
            "frames": n_frames,
            "videoJod_067_screen_vs_cycles": vj_067,
            "videoJod_067_linAgx_vs_cycles": vj_067_lin,
            "videoJod_100_screen_vs_cycles": vj_100,
            "videoJod_100_linAgx_vs_cycles": vj_100_lin,
            "referenceShimmerSupport": "paired live 0.67 motion; not independent ground truth",
            "motionCoverage": "COMPLETE" if len(dyn_valid) == n_frames - 1 and dyn_valid and all(row["shimmerP99_067"] is not None and (not m100 or row["shimmerP99_100"] is not None) for row in dyn_valid) else "UNCOVERED",
            "videoJod_067_vs_100_screen": vj_scale,
            "flipMean_067": round(float(np.mean([r["flipMean_067"] for r in per_frame])), 4),
            "flipP95Max_067": round(float(np.max([r["flipP95_067"] for r in per_frame])), 4),
            "pixelsBelow0_1Min_067": round(float(np.min([r["pixelsBelow0_1_067"] for r in per_frame])), 4),
            "worstTileTop1PctMax_067": round(float(np.max([r["worstTileTop1Pct_067"] for r in per_frame])), 4),
            "sharpRatioMedian_067": round(float(np.median([r["sharpRatio_067"] for r in per_frame])), 4),
            "flipMean_100": round(float(np.mean([r["flipMean_100"] for r in per_frame if r["flipMean_100"] is not None])), 4) if vj_100 else None,
            "flipP95Max_100": round(float(np.max([r["flipP95_100"] for r in per_frame if r["flipP95_100"] is not None])), 4) if vj_100 else None,
            "sharpRatioMedian_100": round(float(np.median([r["sharpRatio_100"] for r in per_frame if r["sharpRatio_100"] is not None])), 4) if vj_100 else None,
            "disoccFlipP95Max_067": round(float(np.max(disocc_p95s)), 4) if disocc_p95s else None,
            "shimmerP99Max_067": max((d["shimmerP99_067"] for d in dyn_valid if d["shimmerP99_067"] is not None), default=None),
            "shimmerP99Max_100": max((d["shimmerP99_100"] for d in dyn_valid if d["shimmerP99_100"] is not None), default=None),
            "shimmerP99Max_cycles": max((d["shimmerP99_cycles"] for d in dyn_valid if d["shimmerP99_cycles"] is not None), default=None),
            "shimmerExcessMax_067": max((d["shimmerExcess_067_over_cycles"] for d in dyn_valid if d["shimmerExcess_067_over_cycles"] is not None), default=None),
            "exposureSwingEv": round(max(ev_log) - min(ev_log), 4) if ev_log else 0.0,
            "exposureMaxStepEv": round(max(ev_steps), 4) if ev_steps else 0.0,
            "worstFrameIndex": worst_frame_idx,
            "mp4Triptych": mp4_tri,
            "mp4Flip": mp4_flp,
            "perFrame": per_frame,
        }
        report["trajectories"][tid] = tsum
        print(f"[analyze] {tid}: 0.67x VJOD={vj_067['videoJod']} (pen={vj_067['temporalPenaltyJod']}) FLIP={tsum['flipMean_067']} disoccP95={tsum['disoccFlipP95Max_067']} shimmer067={tsum['shimmerP99Max_067']} (cyc={tsum['shimmerP99Max_cycles']}) | 1.0x VJOD={vj_100['videoJod'] if vj_100 else None}", flush=True)

        # Register worst AOV-equipped dynamic frame for 4x AOV breakdown strip
        if best_aov_frame_data is not None:
            fi_b, wt_b, exp_b, cyc_b, s67_b, l67_b, s100_b, h_b, d_b = best_aov_frame_data
            all_crop_jobs.append((wt_b["mean"] + 0.05, {
                "tag": f"{tid}_f{fi_b:02d}",
                "desc": f"{tid} f{fi_b:02d} | tile FLIP={wt_b['mean']:.3f} @ ({wt_b['cx']},{wt_b['cy']})",
                "cx": wt_b["cx"], "cy": wt_b["cy"],
                "exp": exp_b,
                "cyc": cyc_b, "scr067": s67_b, "lin067": l67_b, "scr100": s100_b, "heat": h_b,
                "aovDir": d_b,
            }))

    # =========================================================================
    # 3. Export Top-12 Worst-Region 4x Nearest-Neighbor Zoom Breakdown Strips
    # =========================================================================
    all_crop_jobs.sort(key=lambda x: x[0], reverse=True)
    exported_crops = []
    for rank, (sev, job) in enumerate(all_crop_jobs[:12], start=1):
        d = job["aovDir"]
        exp = job["exp"]
        pre_taa = tone_vis_aov(load_f32(os.path.join(d, "aov_pre_taa_hdr.f32"), H, W, 3), exp)
        if pre_taa is None:
            # pre_taa_hdr is often internal resolution (e.g. 1286x724); read resolution from frame.json
            fm = json.load(open(os.path.join(d, "frame.json"), "r", encoding="utf-8"))
            pm = fm.get("aovs", {}).get("pre_taa_hdr", {})
            if pm.get("width") and pm.get("height"):
                pre_taa = tone_vis_aov(load_f32(os.path.join(d, "aov_pre_taa_hdr.f32"), pm["height"], pm["width"], 3), exp)

        def read_aov_any(name, is_scalar):
            fm = json.load(open(os.path.join(d, "frame.json"), "r", encoding="utf-8"))
            am = fm.get("aovs", {}).get(name, {})
            if not am.get("width") or not am.get("height"):
                return None
            c = 1 if is_scalar else 3
            arr = load_f32(os.path.join(d, f"aov_{name}.f32"), am["height"], am["width"], c)
            return tone_vis_aov(arr, exp, is_scalar=is_scalar)

        sun_sh = read_aov_any("sun_shadow", True)
        gi_ind = read_aov_any("indirect_diffuse", False)
        sssr_v = read_aov_any("sssr_raw", False)
        ao_v = read_aov_any("ao", True)

        out_png = os.path.join(crops_dir, f"worst_{rank:02d}_{job['tag']}.png")
        make_breakdown_strip(
            out_png,
            f"#{rank:02d} {m067['scene']} · {job['desc']}",
            job["cx"], job["cy"],
            [
                ("1. Cycles Truth (4x)", job["cyc"]),
                ("2. 0.67x Screen (4x)", job["scr067"]),
                ("3. 0.67x Lin+AgX (4x)", job["lin067"]),
                ("4. 1.0x Screen (4x)", job["scr100"]),
                ("5. 0.67x vs Cycles FLIP", job["heat"]),
            ],
            [
                ("6. Pre-TAA HDR", pre_taa),
                ("7. SunShadow AOV", sun_sh),
                ("8. Indirect Diffuse GI", gi_ind),
                ("9. SSSR Raw", sssr_v),
                ("10. AO AOV", ao_v),
            ],
            patch=96,
            zoom=4,
        )
        exported_crops.append({"rank": rank, "tag": job["tag"], "desc": job["desc"], "path": out_png})

    report["worstCrops"] = exported_crops
    out_json = os.path.join(root, "audit-report.json")
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(f"[analyze] DONE -> {out_json} (crops={len(exported_crops)})", flush=True)


if __name__ == "__main__":
    main()
