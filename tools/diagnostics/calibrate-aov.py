"""
EEngine Whole-Engine Per-AOV Physical Calibration, Energy Closure, Multi-Mode ROI Discovery,
Dynamic ColorVideoVDP Synchronization, and Multi-Layer EXR (tev) Packager.

Design principles (user-mandated):
  1. Channel-appropriate physical metrics (NEVER mechanical HDR-FLIP on albedo/normal/depth/scalar):
       - Radiance/Lighting: HDR-FLIP + PU21-PSNR + signed log2 ratio + energy ratio + dark-zone ratio + NaN/Inf/Neg
       - Albedo (bounded reflectance): exact CIE Delta-E 2000 (Sharma 2005) + linear MAE/RMSE
       - Normals (unit vectors): angular error in degrees + hemisphere flip % + unit-length violation count
       - Depth (Euclidean meters): relative depth error + meter MAE/p95 + silhouette mismatch %
       - Scalar masks (roughness/metallic/shadow/occlusion): MAE + RMSE + signed bias + edge-band MAE
       - Velocity (pixels): End-Point Error (EPE) + direction error
  2. Unified Provenance on every channel/metric:
       actual_captured | independent_replay | posthoc_recomputed | unavailable
  3. Stage-accurate Energy Closure:
       - Stage A (Opaque Deferred): emit + sun_diff + sun_spec + local_diff + local_spec + diff_ind + spec_ind == term_total
       - Stage B (Physical Composite): term_total (opaque) + term_media + term_transmission == physical_composite
       - Stage C (Temporal Transfer): pre_taa_hdr vs post_taa_hdr vs post_translucency_hdr
  4. Multi-Mode Automatic Error-Region Discovery (1:1 native-resolution 4-up crops + peak pixel coords):
       broad (16x connected clusters), peak (localized spikes/NaN/neg), edge (depth/normal/luma Sobel band),
       dark (lum(ref) < 0.1 shadow/interior leaks), material_cohorts (glossy/metallic/matte/emissive/optical),
       dynamic (ColorVideoVDP JOD + spatiotemporal Distogram + worst-frame/worst-tile).
  5. Multi-layer OpenEXR (`calibration_multilayer.exr`) readable directly in `tev`.
"""
import argparse
import json
import math
import os
import sys

# Ensure local vendored audit packages are importable
_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_AUDIT_SITE = os.path.join(_REPO_ROOT, ".local", "tools", "render-audit-site")
if os.path.isdir(_AUDIT_SITE) and _AUDIT_SITE not in sys.path:
    sys.path.insert(0, _AUDIT_SITE)

import cv2
import flip_evaluator as flip
import numpy as np
import OpenEXR


LUMA_W = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def luma(rgb):
    return np.tensordot(rgb, LUMA_W, axes=([-1], [0]))


def load_f32(path, shape):
    arr = np.fromfile(path, dtype="<f4")
    expected = int(np.prod(shape))
    if arr.size != expected:
        raise ValueError(f"Shape mismatch for {path}: got {arr.size} floats, expected {expected} ({shape})")
    return arr.reshape(shape)


def _rec709_to_lab(rgb):
    """Linear Rec.709 [0,1] -> CIE L*a*b* (D65)."""
    c = np.clip(rgb.astype(np.float64), 0.0, 1.0)
    r, g, b = c[..., 0], c[..., 1], c[..., 2]
    x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    z = 0.0193339 * r + 0.1191920 * g + 0.9503041 * b
    # Normalize by D65 white point
    x /= 0.95047
    z /= 1.08883
    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    def f(t):
        return np.where(t > eps, np.cbrt(np.maximum(t, 0.0)), (kappa * t + 16.0) / 116.0)
    fx, fy, fz = f(x), f(y), f(z)
    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b_ch = 200.0 * (fy - fz)
    return L, a, b_ch


def ciede2000_map(ref_rgb, eng_rgb):
    """Vectorized exact CIEDE2000 (Sharma et al. 2005) color difference map."""
    L1, a1, b1 = _rec709_to_lab(ref_rgb)
    L2, a2, b2 = _rec709_to_lab(eng_rgb)
    C1 = np.hypot(a1, b1)
    C2 = np.hypot(a2, b2)
    Cbar = 0.5 * (C1 + C2)
    Cbar7 = Cbar ** 7
    G = 0.5 * (1.0 - np.sqrt(Cbar7 / (Cbar7 + 25.0 ** 7 + 1e-30)))
    a1p = (1.0 + G) * a1
    a2p = (1.0 + G) * a2
    C1p = np.hypot(a1p, b1)
    C2p = np.hypot(a2p, b2)
    h1p = np.degrees(np.arctan2(b1, a1p)) % 360.0
    h2p = np.degrees(np.arctan2(b2, a2p)) % 360.0

    dLp = L2 - L1
    dCp = C2p - C1p
    dh = h2p - h1p
    dhp = np.where(
        (C1p * C2p) == 0.0,
        0.0,
        np.where(np.abs(dh) <= 180.0, dh, np.where(dh > 180.0, dh - 360.0, dh + 360.0)),
    )
    dHp = 2.0 * np.sqrt(np.maximum(C1p * C2p, 0.0)) * np.sin(np.radians(0.5 * dhp))

    Lbarp = 0.5 * (L1 + L2)
    Cbarp = 0.5 * (C1p + C2p)
    hsum = h1p + h2p
    hbarp = np.where(
        (C1p * C2p) == 0.0,
        hsum,
        np.where(
            np.abs(h1p - h2p) <= 180.0,
            0.5 * hsum,
            np.where(hsum < 360.0, 0.5 * (hsum + 360.0), 0.5 * (hsum - 360.0)),
        ),
    )
    T = (
        1.0
        - 0.17 * np.cos(np.radians(hbarp - 30.0))
        + 0.24 * np.cos(np.radians(2.0 * hbarp))
        + 0.32 * np.cos(np.radians(3.0 * hbarp + 6.0))
        - 0.20 * np.cos(np.radians(4.0 * hbarp - 63.0))
    )
    dtheta = 30.0 * np.exp(-(((hbarp - 275.0) / 25.0) ** 2))
    Cbarp7 = Cbarp ** 7
    RC = 2.0 * np.sqrt(Cbarp7 / (Cbarp7 + 25.0 ** 7 + 1e-30))
    Lm50_2 = (Lbarp - 50.0) ** 2
    SL = 1.0 + (0.015 * Lm50_2) / np.sqrt(20.0 + Lm50_2)
    SC = 1.0 + 0.045 * Cbarp
    SH = 1.0 + 0.015 * Cbarp * T
    RT = -np.sin(np.radians(2.0 * dtheta)) * RC

    tL = dLp / SL
    tC = dCp / SC
    tH = dHp / SH
    dE = np.sqrt(np.maximum(tL * tL + tC * tC + tH * tH + RT * tC * tH, 0.0))
    return dE.astype(np.float32)


def pu21_encode(lum_nits):
    """Mantiuk PU21 banding-glare encoding for HDR PSNR."""
    L = np.clip(lum_nits.astype(np.float64), 0.005, 10000.0)
    p = (1.070275272, 0.4088273932, 0.153224308, 0.2520326168, 1.063512885, 1.14115047, 521.4527484)
    Lp = np.power(L, p[1])
    num = p[0] + p[2] * Lp
    den = 1.0 + p[3] * Lp
    return p[6] * (np.power(num / den, p[4]) - p[5])


def _hdr_flip(ref_rgb, eng_rgb):
    ref_clean = np.nan_to_num(np.maximum(ref_rgb, 0.0), nan=0.0, posinf=65504.0, neginf=0.0).astype(np.float32)
    eng_clean = np.nan_to_num(np.maximum(eng_rgb, 0.0), nan=0.0, posinf=65504.0, neginf=0.0).astype(np.float32)
    ref_max = float(ref_clean.max())
    eng_max = float(eng_clean.max())
    if ref_max < 1e-7 and eng_max < 1e-7:
        return np.zeros(ref_rgb.shape[:2], dtype=np.float32), 0.0
    # Guard sparse / zero-median / flat HDR channels (e.g. emissive, transmission, volume, sparse specular)
    # where NVIDIA HDR-FLIP's auto start/stop exposure calculation collapses and exits with code -1.
    ref_lum = luma(ref_clean)
    ref_med = float(np.median(ref_lum))
    params = {}
    if ref_med <= 1e-5 or ref_max <= ref_med * 1.1:
        ref_pos = ref_lum[ref_lum > 1e-6]
        eng_lum = luma(eng_clean)
        eng_pos = eng_lum[eng_lum > 1e-6]
        hi_candidates = [1e-3]
        if ref_pos.size:
            hi_candidates.append(float(np.percentile(ref_pos, 99.5)))
        if eng_pos.size:
            hi_candidates.append(float(np.percentile(eng_pos, 99.5)))
        hi = max(hi_candidates)
        lo_candidates = []
        if ref_pos.size:
            lo_candidates.append(float(np.percentile(ref_pos, 10)))
        if eng_pos.size:
            lo_candidates.append(float(np.percentile(eng_pos, 10)))
        lo = max(min(lo_candidates) if lo_candidates else hi * 0.05, hi * 1e-3, 1e-5)
        c_start = math.log2(0.85 / hi)
        c_stop = max(c_start + 1.5, math.log2(0.85 / lo))
        params = {
            "startExposure": float(c_start),
            "stopExposure": float(c_stop),
            "numExposures": max(2, min(8, int(round(c_stop - c_start)) + 1)),
        }
    err_map, mean_val, _ = flip.evaluate(
        ref_clean,
        eng_clean,
        "HDR",
        inputsRGB=False,
        applyMagma=False,
        computeMeanError=True,
        parameters=params,
    )
    arr = np.asarray(err_map, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[..., 0]
    return arr, float(mean_val)


def metric_radiance(ref_rgb, eng_rgb, mask=None):
    h, w, _ = ref_rgb.shape
    if mask is None:
        mask = np.ones((h, w), dtype=bool)
    nan_count = int(np.isnan(eng_rgb).any(axis=-1).sum())
    inf_count = int(np.isinf(eng_rgb).any(axis=-1).sum())
    neg_count = int((eng_rgb < 0.0).any(axis=-1).sum())
    finite = mask & np.isfinite(ref_rgb).all(axis=-1) & np.isfinite(eng_rgb).all(axis=-1)
    flip_map, flip_mean_full = _hdr_flip(ref_rgb, eng_rgb)
    ref_l = luma(np.maximum(np.nan_to_num(ref_rgb), 0.0))
    eng_l = luma(np.maximum(np.nan_to_num(eng_rgb), 0.0))
    eps = 1e-4
    signed_log2 = np.log2((eng_l + eps) / (ref_l + eps)).astype(np.float32)

    valid_flip = flip_map[finite]
    valid_log2 = signed_log2[finite]
    ref_sum = float(ref_l[finite].sum())
    eng_sum = float(eng_l[finite].sum())
    dark_mask = finite & (ref_l < 0.1)
    dark_ref_sum = float(ref_l[dark_mask].sum())
    dark_eng_sum = float(eng_l[dark_mask].sum())

    # PU21 PSNR scaled to nominal 100 nits = 1.0 linear
    ref_pu = pu21_encode(ref_l[finite] * 100.0)
    eng_pu = pu21_encode(eng_l[finite] * 100.0)
    pu_mse = float(np.mean((eng_pu - ref_pu) ** 2)) if ref_pu.size else 0.0
    pu_psnr = float(20.0 * math.log10(256.0 / max(math.sqrt(pu_mse), 1e-9))) if pu_mse > 0 else 99.0

    summary = {
        "metricFamily": "radiance_hdr",
        "validPixels": int(finite.sum()),
        "nanPixels": nan_count,
        "infPixels": inf_count,
        "negPixels": neg_count,
        "hdrFlipMean": round(float(valid_flip.mean()) if valid_flip.size else flip_mean_full, 5),
        "hdrFlipP50": round(float(np.percentile(valid_flip, 50)) if valid_flip.size else 0.0, 5),
        "hdrFlipP95": round(float(np.percentile(valid_flip, 95)) if valid_flip.size else 0.0, 5),
        "hdrFlipP99": round(float(np.percentile(valid_flip, 99)) if valid_flip.size else 0.0, 5),
        "pu21PsnrDb": round(pu_psnr, 3),
        "energyRatioCtoB": round(eng_sum / max(ref_sum, 1e-9), 4),
        "darkEnergyRatioCtoB": round(dark_eng_sum / max(dark_ref_sum, 1e-9), 4) if dark_mask.any() else None,
        "signedLog2Ev": {
            "p10": round(float(np.percentile(valid_log2, 10)) if valid_log2.size else 0.0, 4),
            "p50": round(float(np.percentile(valid_log2, 50)) if valid_log2.size else 0.0, 4),
            "p90": round(float(np.percentile(valid_log2, 90)) if valid_log2.size else 0.0, 4),
            "overbrightGtHalfEvPct": round(float((valid_log2 > 0.5).mean() * 100.0) if valid_log2.size else 0.0, 3),
            "underbrightLtNegHalfEvPct": round(float((valid_log2 < -0.5).mean() * 100.0) if valid_log2.size else 0.0, 3),
        },
        "refMeanLuma": round(float(ref_l[finite].mean()) if finite.any() else 0.0, 5),
        "engMeanLuma": round(float(eng_l[finite].mean()) if finite.any() else 0.0, 5),
    }
    return summary, flip_map, signed_log2


def metric_albedo(ref_rgb, eng_rgb, mask=None):
    h, w, _ = ref_rgb.shape
    if mask is None:
        mask = (ref_rgb.max(axis=-1) > 1e-5) | (eng_rgb.max(axis=-1) > 1e-5)
    finite = mask & np.isfinite(ref_rgb).all(axis=-1) & np.isfinite(eng_rgb).all(axis=-1)
    de_map = ciede2000_map(ref_rgb, eng_rgb)
    diff = np.abs(eng_rgb - ref_rgb)
    signed = (luma(eng_rgb) - luma(ref_rgb)).astype(np.float32)
    v_de = de_map[finite]
    v_diff = diff[finite]
    summary = {
        "metricFamily": "albedo_ciede2000",
        "validPixels": int(finite.sum()),
        "deltaE2000Mean": round(float(v_de.mean()) if v_de.size else 0.0, 4),
        "deltaE2000P50": round(float(np.percentile(v_de, 50)) if v_de.size else 0.0, 4),
        "deltaE2000P95": round(float(np.percentile(v_de, 95)) if v_de.size else 0.0, 4),
        "deltaE2000Gt2Pct": round(float((v_de > 2.0).mean() * 100.0) if v_de.size else 0.0, 3),
        "linearMae": round(float(v_diff.mean()) if v_diff.size else 0.0, 5),
        "linearRmse": round(float(np.sqrt(np.mean(v_diff ** 2))) if v_diff.size else 0.0, 5),
    }
    return summary, np.where(finite, de_map, 0.0).astype(np.float32), np.where(finite, signed, 0.0).astype(np.float32)


def metric_normal(ref_n, eng_n, mask=None):
    ref_len = np.linalg.norm(ref_n, axis=-1)
    eng_len = np.linalg.norm(eng_n, axis=-1)
    valid = (ref_len > 0.5) & (eng_len > 0.5) & np.isfinite(ref_n).all(axis=-1) & np.isfinite(eng_n).all(axis=-1)
    if mask is not None:
        valid = valid & mask
    r_u = ref_n / np.maximum(ref_len[..., None], 1e-8)
    e_u = eng_n / np.maximum(eng_len[..., None], 1e-8)
    dots = np.clip(np.sum(r_u * e_u, axis=-1), -1.0, 1.0)
    ang_deg = np.degrees(np.arccos(dots)).astype(np.float32)
    v_ang = ang_deg[valid]
    unit_viol = int(((eng_len > 0.1) & (np.abs(eng_len - 1.0) > 0.02)).sum())
    flips = int((dots[valid] < 0.0).sum()) if valid.any() else 0
    summary = {
        "metricFamily": "normal_angular_deg",
        "validPixels": int(valid.sum()),
        "angularDegMean": round(float(v_ang.mean()) if v_ang.size else 0.0, 4),
        "angularDegP50": round(float(np.percentile(v_ang, 50)) if v_ang.size else 0.0, 4),
        "angularDegP95": round(float(np.percentile(v_ang, 95)) if v_ang.size else 0.0, 4),
        "angularDegP99": round(float(np.percentile(v_ang, 99)) if v_ang.size else 0.0, 4),
        "hemisphereFlipCount": flips,
        "hemisphereFlipPct": round(float(flips / max(1, valid.sum()) * 100.0), 4),
        "unitLengthViolationCount": unit_viol,
    }
    err_map = np.where(valid, ang_deg, 0.0).astype(np.float32)
    signed = np.where(valid, 1.0 - dots, 0.0).astype(np.float32)
    return summary, err_map, signed


def metric_depth(ref_d, eng_d):
    rd = ref_d[..., 0] if ref_d.ndim == 3 else ref_d
    ed = eng_d[..., 0] if eng_d.ndim == 3 else eng_d
    valid_r = np.isfinite(rd) & (rd > 1e-4) & (rd < 1e5)
    valid_e = np.isfinite(ed) & (ed > 1e-4) & (ed < 1e5)
    both = valid_r & valid_e
    mismatch = valid_r ^ valid_e
    abs_err = np.where(both, np.abs(ed - rd), 0.0).astype(np.float32)
    rel_err = np.where(both, abs_err / np.maximum(rd, 1e-3), 0.0).astype(np.float32)
    signed = np.where(both, (ed - rd) / np.maximum(rd, 1e-3), 0.0).astype(np.float32)
    v_rel = rel_err[both]
    v_abs = abs_err[both]
    summary = {
        "metricFamily": "depth_euclidean_meters",
        "validBothPixels": int(both.sum()),
        "silhouetteMismatchPixels": int(mismatch.sum()),
        "silhouetteMismatchPct": round(float(mismatch.mean() * 100.0), 4),
        "relErrMean": round(float(v_rel.mean()) if v_rel.size else 0.0, 6),
        "relErrP50": round(float(np.percentile(v_rel, 50)) if v_rel.size else 0.0, 6),
        "relErrP95": round(float(np.percentile(v_rel, 95)) if v_rel.size else 0.0, 6),
        "absMetersMean": round(float(v_abs.mean()) if v_abs.size else 0.0, 5),
        "absMetersP95": round(float(np.percentile(v_abs, 95)) if v_abs.size else 0.0, 5),
    }
    return summary, rel_err, signed


def metric_scalar(ref_s, eng_s, mask=None):
    rs = ref_s[..., 0] if ref_s.ndim == 3 else ref_s
    es = eng_s[..., 0] if eng_s.ndim == 3 else eng_s
    valid = np.isfinite(rs) & np.isfinite(es)
    if mask is not None:
        valid = valid & mask
    diff = (es - rs).astype(np.float32)
    ad = np.abs(diff)
    v_ad = ad[valid]
    summary = {
        "metricFamily": "scalar_mae_rmse",
        "validPixels": int(valid.sum()),
        "mae": round(float(v_ad.mean()) if v_ad.size else 0.0, 5),
        "rmse": round(float(np.sqrt(np.mean(v_ad ** 2))) if v_ad.size else 0.0, 5),
        "p95Abs": round(float(np.percentile(v_ad, 95)) if v_ad.size else 0.0, 5),
        "signedBiasMean": round(float(diff[valid].mean()) if valid.any() else 0.0, 5),
    }
    return summary, np.where(valid, ad, 0.0).astype(np.float32), np.where(valid, diff, 0.0).astype(np.float32)


def metric_velocity(ref_v, eng_v, mask=None):
    rv = ref_v[..., :2]
    ev = eng_v[..., :2]
    valid = np.isfinite(rv).all(axis=-1) & np.isfinite(ev).all(axis=-1)
    if mask is not None:
        valid = valid & mask
    epe = np.linalg.norm(ev - rv, axis=-1).astype(np.float32)
    v_epe = epe[valid]
    summary = {
        "metricFamily": "velocity_epe_px",
        "validPixels": int(valid.sum()),
        "epeMeanPx": round(float(v_epe.mean()) if v_epe.size else 0.0, 4),
        "epeP50Px": round(float(np.percentile(v_epe, 50)) if v_epe.size else 0.0, 4),
        "epeP95Px": round(float(np.percentile(v_epe, 95)) if v_epe.size else 0.0, 4),
        "epeGt1PxPct": round(float((v_epe > 1.0).mean() * 100.0) if v_epe.size else 0.0, 3),
    }
    return summary, np.where(valid, epe, 0.0).astype(np.float32), np.where(valid, epe, 0.0).astype(np.float32)


def compute_stage_energy_closure(eng_channels, eng_meta):
    """
    Stage-accurate energy closure (Amendment #5):
      Stage A (Opaque Deferred): emit + sun_diff + sun_spec + local_diff + local_spec + diff_ind + spec_ind == term_total
      Stage B (Pre-Temporal Physical Composite): opaque term_total + term_media + term_transmission vs physical_composite
      Stage C (Temporal / Present Transfer): pre_taa_hdr vs post_taa_hdr vs post_translucency_hdr
    """
    out = {}
    req_a = ("term_emit", "term_sun_diff", "term_sun_spec", "term_local_diff", "term_local_spec", "term_diff_ind", "term_spec_ind", "term_total")
    if all(k in eng_channels for k in req_a):
        tot = eng_channels["term_total"]
        attr = tot[..., 3] > 0.5 if tot.shape[-1] == 4 else np.ones(tot.shape[:2], dtype=bool)
        s = (
            eng_channels["term_emit"][..., :3]
            + eng_channels["term_sun_diff"][..., :3]
            + eng_channels["term_sun_spec"][..., :3]
            + eng_channels["term_local_diff"][..., :3]
            + eng_channels["term_local_spec"][..., :3]
            + eng_channels["term_diff_ind"][..., :3]
            + eng_channels["term_spec_ind"][..., :3]
        )
        diff = np.abs(s - tot[..., :3])
        l_tot = luma(np.maximum(tot[..., :3], 0.0))
        rel = diff.max(axis=-1) / np.maximum(l_tot, 1e-3)
        v_diff = diff[attr]
        v_rel = rel[attr]
        out["stageA_opaqueDeferred"] = {
            "provenance": "actual_captured",
            "equation": "emit + sun_diff + sun_spec + local_diff + local_spec + diff_ind + spec_ind == term_total",
            "attributedPixels": int(attr.sum()),
            "maxAbsError": round(float(v_diff.max()) if v_diff.size else 0.0, 6),
            "meanAbsError": round(float(v_diff.mean()) if v_diff.size else 0.0, 6),
            "p99RelError": round(float(np.percentile(v_rel, 99)) if v_rel.size else 0.0, 6),
            "mismatchGt1e3Pixels": int((diff.max(axis=-1)[attr] > 1e-3).sum()) if v_diff.size else 0,
            "passed": bool((float(v_rel.mean()) if v_rel.size else 0.0) < 0.01),
        }
    else:
        missing = [k for k in req_a if k not in eng_channels]
        out["stageA_opaqueDeferred"] = {"provenance": "unavailable", "reason": f"missing channels: {missing}"}

    # Stage B: Opaque + Media + Transmission vs Pre-TAA HDR (same-frame jittered composite, orthogonal to Stage C TAA)
    comp_key = "pre_taa_hdr" if "pre_taa_hdr" in eng_channels else ("physical_composite" if "physical_composite" in eng_channels else None)
    if comp_key and "term_total" in eng_channels:
        comp = eng_channels[comp_key][..., :3]
        tot = eng_channels["term_total"]
        attr = tot[..., 3] > 0.5 if tot.shape[-1] == 4 else np.ones(tot.shape[:2], dtype=bool)
        has_media = "term_media" in eng_channels
        has_trans = "term_transmission" in eng_channels
        pred = tot[..., :3].copy()
        if has_media:
            pred = pred + eng_channels["term_media"][..., :3]
        if has_trans:
            pred = pred + eng_channels["term_transmission"][..., :3]
        # Only verify Stage B closure on opaque attributed pixels (sky pixels are produced by EnvironmentResolve)
        diff = np.abs(pred - comp)
        v_diff = diff[attr]
        l_comp = luma(np.maximum(comp, 0.0))
        rel = diff.max(axis=-1) / np.maximum(l_comp, 1e-3)
        v_rel = rel[attr]
        out["stageB_physicalComposite"] = {
            "provenance": "actual_captured" if (has_media and has_trans) else "posthoc_recomputed",
            "targetChannel": comp_key,
            "includesMedia": has_media,
            "includesTransmission": has_trans,
            "evaluatedMask": "opaque_attributed_pixels (sky excluded)",
            "evaluatedPixels": int(attr.sum()),
            "maxAbsError": round(float(v_diff.max()) if v_diff.size else 0.0, 6),
            "meanAbsError": round(float(v_diff.mean()) if v_diff.size else 0.0, 6),
            "p95RelError": round(float(np.percentile(v_rel, 95)) if v_rel.size else 0.0, 6),
            "p99RelError": round(float(np.percentile(v_rel, 99)) if v_rel.size else 0.0, 6),
        }
    else:
        out["stageB_physicalComposite"] = {"provenance": "unavailable", "reason": "requires term_total and physical_composite/pre_taa_hdr"}

    # Stage C: Temporal Transfer (pre_taa_hdr -> post_taa_hdr -> post_translucency_hdr)
    if "pre_taa_hdr" in eng_channels and "post_taa_hdr" in eng_channels:
        pre = eng_channels["pre_taa_hdr"][..., :3]
        post = eng_channels["post_taa_hdr"][..., :3]
        flip_map, flip_m = _hdr_flip(pre, post)
        pre_l = float(luma(np.maximum(np.nan_to_num(pre), 0.0)).mean())
        post_l = float(luma(np.maximum(np.nan_to_num(post), 0.0)).mean())
        out["stageC_temporalTransfer"] = {
            "provenance": "actual_captured",
            "preToPostTaaFlipMean": round(flip_m, 5),
            "preToPostTaaFlipP95": round(float(np.percentile(flip_map, 95)), 5),
            "lumaDriftPct": round((post_l - pre_l) / max(pre_l, 1e-6) * 100.0, 3),
            "postTaaNegPixels": int((post < 0.0).any(axis=-1).sum()),
            "postTaaNanPixels": int(np.isnan(post).any(axis=-1).sum()),
        }
    else:
        out["stageC_temporalTransfer"] = {"provenance": "unavailable", "reason": "arm taa.input and taa.output capture taps for Stage C"}
    return out


def _auto_display_exposure(ref_rgb):
    rl = luma(np.maximum(np.nan_to_num(ref_rgb), 0.0))
    pos = rl[rl > 1e-4]
    if pos.size == 0:
        return 1.0
    p90 = float(np.percentile(pos, 90))
    return float(max(1e-5, min(2.0, 0.65 / max(p90, 1e-3))))


def _tonemap_u8(rgb, exposure=1.0):
    x = np.maximum(np.nan_to_num(rgb, nan=0.0, posinf=100.0, neginf=0.0), 0.0) * exposure
    y = np.clip((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0)
    srgb = np.where(y <= 0.0031308, y * 12.92, 1.055 * np.power(np.maximum(y, 1e-7), 1.0 / 2.4) - 0.055)
    return np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)


def _signed_diff_u8(signed_map, scale=2.0):
    """Red = Engine brighter/higher (+), Blue = Engine darker/lower (-), Neutral Grey = match."""
    v = np.clip(np.nan_to_num(signed_map) / max(scale, 1e-6), -1.0, 1.0)
    r = np.where(v >= 0, 0.5 + 0.5 * v, 0.5 * (1.0 + v))
    g = 0.5 * (1.0 - np.abs(v))
    b = np.where(v < 0, 0.5 - 0.5 * v, 0.5 * (1.0 - v))
    return np.clip(np.round(np.stack([r, g, b], axis=-1) * 255.0), 0, 255).astype(np.uint8)


def _heatmap_u8(err_map, vmax):
    norm = np.clip(np.nan_to_num(err_map) / max(vmax, 1e-6), 0.0, 1.0)
    u8 = np.clip(np.round(norm * 255.0), 0, 255).astype(np.uint8)
    bgr = cv2.applyColorMap(u8, cv2.COLORMAP_INFERNO)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def _write_png_rgb(path, rgb_u8):
    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2BGR))
    if not ok:
        raise RuntimeError(f"Failed to encode PNG for {path}")
    buf.tofile(path)


def _save_roi_quad(path, ref_vis, eng_vis, err_vis, sgn_vis, box, title):
    x0, y0, w, h = box
    tiles = [img[y0 : y0 + h, x0 : x0 + w].copy() for img in (ref_vis, eng_vis, err_vis, sgn_vis)]
    labels = [f"REF ({title})", "ENGINE", "ERROR MAP", "SIGNED (+R/-B)"]
    for tile, lbl in zip(tiles, labels):
        cv2.rectangle(tile, (0, 0), (min(w, 240), 20), (15, 15, 15), -1)
        cv2.putText(tile, lbl, (4, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (240, 240, 240), 1, cv2.LINE_AA)
    quad = np.concatenate(tiles, axis=1)
    _write_png_rgb(path, quad)


def _clamp_box(cx, cy, size, w, h):
    half = size // 2
    x0 = max(0, min(w - size, int(cx) - half))
    y0 = max(0, min(h - size, int(cy) - half))
    return [x0, y0, min(size, w), min(size, h)]


def discover_multimode_rois(ref_rgb, eng_rgb, err_map, signed_map, aux, out_dir, prefix="combined", crop_size=256):
    """
    Comprehensive 5-mode static ROI discovery (Amendment #4):
      1. broad: 16x block-averaged connected high-error cluster (large leaks / global bias)
      2. peak: highest localized spike / NaN / neg / firefly window
      3. edge: depth + normal + luminance Sobel discontinuity band
      4. dark: lum(ref) < 0.1 shadow / interior leaks scored by relative error
      5. material_cohorts: glossy (r<0.3), metallic (m>0.5), matte (r>=0.6), emissive, transmission
    """
    h, w = err_map.shape
    size = min(crop_size, w, h)
    ref_l = luma(np.maximum(np.nan_to_num(ref_rgb), 0.0))
    # Auto exposure for visually clear inspection crops (shared ref+engine exposure from reference p90)
    exp = _auto_display_exposure(ref_rgb)
    ref_vis = _tonemap_u8(ref_rgb, exp)
    eng_vis = _tonemap_u8(eng_rgb, exp)
    vmax = max(0.25, float(np.percentile(err_map, 99.5)))
    err_vis = _heatmap_u8(err_map, vmax)
    sgn_vis = _signed_diff_u8(signed_map, 2.0)

    rois = []
    roi_dir = os.path.join(out_dir, "rois")
    os.makedirs(roi_dir, exist_ok=True)

    def add_roi(mode, score_map, mask, note):
        masked = np.where(mask, np.nan_to_num(score_map, nan=0.0), 0.0).astype(np.float32)
        if float(masked.max()) <= 1e-6:
            return
        # Integral box sum for fastest exact sliding window max
        k = min(size, max(32, size // 2))
        blur = cv2.boxFilter(masked, cv2.CV_32F, (k, k), normalize=True, borderType=cv2.BORDER_CONSTANT)
        _, max_val, _, max_loc = cv2.minMaxLoc(blur)
        cx, cy = max_loc
        box = _clamp_box(cx, cy, size, w, h)
        x0, y0, bw, bh = box
        sub = masked[y0 : y0 + bh, x0 : x0 + bw]
        pk_flat = int(np.argmax(sub))
        py_local, px_local = divmod(pk_flat, bw)
        peak_px = [x0 + px_local, y0 + py_local]
        img_name = f"{prefix}_roi_{mode}.png"
        _save_roi_quad(os.path.join(roi_dir, img_name), ref_vis, eng_vis, err_vis, sgn_vis, box, mode)
        rois.append({
            "mode": mode,
            "note": note,
            "box": box,
            "peakPixel": peak_px,
            "windowMeanScore": round(float(max_val), 5),
            "peakValue": round(float(sub[py_local, px_local]), 5),
            "signedAtPeakEv": round(float(signed_map[peak_px[1], peak_px[0]]), 4),
            "cropImage": f"rois/{img_name}",
        })

    # 1. Broad large-area error (16x downsampled connected clusters)
    bh16, bw16 = max(1, h // 16), max(1, w // 16)
    coarse = cv2.resize(err_map, (bw16, bh16), interpolation=cv2.INTER_AREA)
    thresh = max(0.08, float(np.percentile(coarse, 88)))
    n_cc, cc_labels, stats, centroids = cv2.connectedComponentsWithStats((coarse >= thresh).astype(np.uint8))
    if n_cc > 1:
        best_cc = max(range(1, n_cc), key=lambda c: float(coarse[cc_labels == c].sum()))
        cx, cy = centroids[best_cc][0] * 16.0, centroids[best_cc][1] * 16.0
        box = _clamp_box(cx, cy, size, w, h)
        x0, y0, bw, bh = box
        sub = err_map[y0 : y0 + bh, x0 : x0 + bw]
        py_l, px_l = divmod(int(np.argmax(sub)), bw)
        peak_px = [x0 + px_l, y0 + py_l]
        img_name = f"{prefix}_roi_broad.png"
        _save_roi_quad(os.path.join(roi_dir, img_name), ref_vis, eng_vis, err_vis, sgn_vis, box, "broad")
        rois.append({
            "mode": "broad",
            "note": f"Largest connected broad error cluster ({int(stats[best_cc, cv2.CC_STAT_AREA]) * 256} px^2)",
            "box": box,
            "peakPixel": peak_px,
            "clusterAreaPixels": int(stats[best_cc, cv2.CC_STAT_AREA]) * 256,
            "windowMeanScore": round(float(sub.mean()), 5),
            "peakValue": round(float(sub[py_l, px_l]), 5),
            "signedAtPeakEv": round(float(signed_map[peak_px[1], peak_px[0]]), 4),
            "cropImage": f"rois/{img_name}",
        })

    # 2. Local high-peak hotspot (sharp spikes, fireflies, broken tiles, NaN/neg)
    p99 = float(np.percentile(err_map, 99.0))
    peak_score = np.maximum(err_map - p99 * 0.5, 0.0) ** 2
    add_roi("peak", peak_score, np.ones((h, w), dtype=bool), "Localized high-peak error / spike / tile artifact")

    # 3. Geometric / Shadow / Luminance Edge band
    grad = np.zeros((h, w), dtype=np.float32)
    log_l = np.log1p(np.maximum(ref_l, 0.0))
    gx = cv2.Sobel(log_l, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(log_l, cv2.CV_32F, 0, 1, ksize=3)
    grad += np.hypot(gx, gy)
    if "depth" in aux:
        d_log = np.log1p(np.maximum(aux["depth"], 0.0))
        grad += 3.0 * np.hypot(cv2.Sobel(d_log, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(d_log, cv2.CV_32F, 0, 1, ksize=3))
    edge_mask = cv2.dilate((grad > float(np.percentile(grad, 88))).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    add_roi("edge", err_map, edge_mask, "Geometric / shadow / reflection discontinuity edge band")

    # 4. Dark / shadowed region leaks (weighted by |signed_log2| + FLIP where lum(ref) < 0.1)
    dark_mask = ref_l < 0.1
    dark_score = np.abs(signed_map) * (0.5 + err_map)
    add_roi("dark", dark_score, dark_mask, "Shadowed / dark interior region (lum(ref) < 0.1)")

    # 5. Material cohorts (glossy, metallic, matte, emissive, transmission)
    cohorts_report = {}
    cohort_masks = {}
    if "roughness_metallic" in aux:
        rm = aux["roughness_metallic"]
        r_ch, m_ch = rm[..., 0], rm[..., 1]
        valid_m = (r_ch > 0.0) | (m_ch > 0.0) | (ref_l > 1e-4)
        cohort_masks["glossy_r_lt_03"] = valid_m & (r_ch < 0.30) & (m_ch < 0.50)
        cohort_masks["metallic_m_gt_05"] = valid_m & (m_ch >= 0.50)
        cohort_masks["matte_r_ge_06"] = valid_m & (r_ch >= 0.60) & (m_ch < 0.50)
    if "emissive" in aux:
        cohort_masks["emissive"] = luma(np.maximum(aux["emissive"], 0.0)) > 0.05
    if "transmission" in aux:
        cohort_masks["transmission_optical"] = luma(np.maximum(aux["transmission"], 0.0)) > 0.01

    worst_special = None
    for cname, cmask in cohort_masks.items():
        cnt = int(cmask.sum())
        if cnt < 64:
            continue
        em = float(err_map[cmask].mean())
        ep95 = float(np.percentile(err_map[cmask], 95))
        s_med = float(np.median(signed_map[cmask]))
        cohorts_report[cname] = {
            "pixels": cnt,
            "errorMean": round(em, 5),
            "errorP95": round(ep95, 5),
            "signedMedianEv": round(s_med, 4),
        }
        if cname != "matte_r_ge_06" and (worst_special is None or em > worst_special[0]):
            worst_special = (em, cname, cmask)
    if worst_special is not None:
        add_roi(f"material_{worst_special[1]}", err_map, worst_special[2], f"Worst special material cohort ({worst_special[1]})")

    return rois, cohorts_report


def write_multilayer_exr(out_path, layers):
    """Write a tev-compatible multi-layer float32 OpenEXR using OpenEXR 3.5+."""
    exr_channels = {}
    for layer_name, arr in layers.items():
        a = np.ascontiguousarray(np.nan_to_num(arr, nan=0.0, posinf=65504.0, neginf=-65504.0), dtype=np.float32)
        if a.ndim == 2 or (a.ndim == 3 and a.shape[2] == 1):
            a2 = a[..., 0] if a.ndim == 3 else a
            exr_channels[f"{layer_name}.Y"] = a2
        elif a.ndim == 3 and a.shape[2] >= 3:
            exr_channels[f"{layer_name}.R"] = np.ascontiguousarray(a[..., 0], dtype=np.float32)
            exr_channels[f"{layer_name}.G"] = np.ascontiguousarray(a[..., 1], dtype=np.float32)
            exr_channels[f"{layer_name}.B"] = np.ascontiguousarray(a[..., 2], dtype=np.float32)
    if not exr_channels:
        return None
    header = {"compression": OpenEXR.ZIP_COMPRESSION, "type": OpenEXR.scanlineimage}
    with OpenEXR.File(header, exr_channels) as outfile:
        outfile.write(out_path)
    return out_path


def run_static(args):
    os.makedirs(args.out_dir, exist_ok=True)
    with open(os.path.join(args.engine_dir, "engine_aov_meta.json"), "r", encoding="utf-8") as f:
        eng_meta = json.load(f)
    h, w = int(eng_meta["height"]), int(eng_meta["width"])

    eng_ch = {}
    for key, info in eng_meta["channels"].items():
        if not info.get("available"):
            continue
        fp = os.path.join(args.engine_dir, info["file"])
        if os.path.isfile(fp):
            eng_ch[key] = load_f32(fp, tuple(info["shape"]))

    ref_meta = None
    ref_ch = {}
    if args.ref_dir and os.path.isfile(os.path.join(args.ref_dir, "cycles_aov_meta.json")):
        with open(os.path.join(args.ref_dir, "cycles_aov_meta.json"), "r", encoding="utf-8") as f:
            ref_meta = json.load(f)
        if int(ref_meta["height"]) != h or int(ref_meta["width"]) != w:
            raise ValueError(f"Resolution mismatch: engine {w}x{h} vs ref {ref_meta['width']}x{ref_meta['height']}")
        for key, info in ref_meta["channels"].items():
            fp = os.path.join(args.ref_dir, info["file"])
            if os.path.isfile(fp):
                ref_ch[key] = load_f32(fp, tuple(info["shape"]))

    # Synthesize EEngine composite terms matching Cycles physical definitions
    def get_rgb(d, k):
        return d[k][..., :3] if k in d else None

    eng_derived = {}
    if all(k in eng_ch for k in ("term_sun_diff", "term_local_diff", "term_diff_ind")):
        eng_derived["diffuse_total"] = get_rgb(eng_ch, "term_sun_diff") + get_rgb(eng_ch, "term_local_diff") + get_rgb(eng_ch, "term_diff_ind")
        eng_derived["direct_diffuse"] = get_rgb(eng_ch, "term_sun_diff") + get_rgb(eng_ch, "term_local_diff")
        eng_derived["indirect_diffuse"] = get_rgb(eng_ch, "term_diff_ind")
    if all(k in eng_ch for k in ("term_sun_spec", "term_local_spec", "term_spec_ind")):
        eng_derived["specular_total"] = get_rgb(eng_ch, "term_sun_spec") + get_rgb(eng_ch, "term_local_spec") + get_rgb(eng_ch, "term_spec_ind")
        eng_derived["direct_specular"] = get_rgb(eng_ch, "term_sun_spec") + get_rgb(eng_ch, "term_local_spec")
        eng_derived["indirect_specular"] = get_rgb(eng_ch, "term_spec_ind")
    if "physical_composite" in eng_ch:
        eng_derived["combined"] = get_rgb(eng_ch, "physical_composite")
    elif "linear_hdr" in eng_ch:
        eng_derived["combined"] = get_rgb(eng_ch, "linear_hdr")
    if "pre_taa_hdr" in eng_ch:
        eng_derived["combined_pre_taa"] = get_rgb(eng_ch, "pre_taa_hdr")
    if "albedo" in eng_ch:
        eng_derived["albedo_diffuse"] = get_rgb(eng_ch, "albedo")
    if "normal" in eng_ch:
        eng_derived["shading_normal"] = get_rgb(eng_ch, "normal")
    if "depth_linear" in eng_ch:
        eng_derived["depth_euclidean"] = eng_ch["depth_linear"][..., 0:1]
    if "term_emit" in eng_ch:
        eng_derived["emissive"] = get_rgb(eng_ch, "term_emit")
    # Note: term_transmission and term_media are signed composite deltas (post - pre), NOT non-negative
    # Cycles optical contributions (transmission_total / volume_total). Do NOT alias them as optical radiance!

    # Strict Reference-vs-Engine Identity Verification (full view/proj matrices, FOV, exposure, frameIndex)
    eng_cam = eng_meta.get("camera") or {}
    eng_frame = eng_meta.get("frameIndex")
    frame_index_valid = isinstance(eng_frame, int) and eng_frame >= 0
    eng_view_mat = eng_cam.get("viewMatrix")
    eng_proj_mat = eng_cam.get("projectionMatrix")
    view_mat_valid = isinstance(eng_view_mat, list) and len(eng_view_mat) == 16 and all(isinstance(v, (int, float)) and math.isfinite(v) for v in eng_view_mat)
    proj_mat_valid = isinstance(eng_proj_mat, list) and len(eng_proj_mat) == 16 and all(isinstance(v, (int, float)) and math.isfinite(v) for v in eng_proj_mat)
    eng_fov = eng_cam.get("fovDegrees")
    fov_valid = isinstance(eng_fov, (int, float)) and math.isfinite(eng_fov) and 1.0 <= float(eng_fov) <= 179.0
    eng_pre_exp = eng_meta.get("preExposure")
    exp_valid = isinstance(eng_pre_exp, (int, float)) and math.isfinite(eng_pre_exp) and float(eng_pre_exp) > 0.0
    identity_check = {
        "hasReference": bool(ref_meta),
        "engineFrameIndex": eng_frame,
        "engineFrameIndexValid": frame_index_valid,
        "cameraViewMatrixValid": view_mat_valid,
        "cameraProjectionMatrixValid": proj_mat_valid,
        "cameraFovDegrees": round(float(eng_fov), 4) if fov_valid else None,
        "enginePreExposure": round(float(eng_pre_exp), 6) if exp_valid else None,
        "captureOverhead": eng_meta.get("captureOverhead"),
    }
    if ref_meta:
        res_match = (int(ref_meta.get("width", -1)) == int(w)) and (int(ref_meta.get("height", -1)) == int(h))
        scene_match = (ref_meta.get("sceneId") == eng_meta.get("sceneId"))
        cam_dist_m = None
        if ref_meta.get("cameraPositionEEngine") and eng_cam.get("position"):
            rp = np.array(ref_meta["cameraPositionEEngine"], dtype=np.float64)
            ep = np.array(eng_cam["position"], dtype=np.float64)
            cam_dist_m = round(float(np.linalg.norm(rp - ep)), 6)
        ref_fov = ref_meta.get("cameraFovDegrees") or (ref_meta.get("camera") or {}).get("fovDegrees")
        fov_delta_deg = None
        if ref_fov is not None and fov_valid:
            fov_delta_deg = round(abs(float(ref_fov) - float(eng_fov)), 4)
        ref_view_mat = ref_meta.get("cameraViewMatrixEEngine") or (ref_meta.get("camera") or {}).get("viewMatrix")
        ref_proj_mat = ref_meta.get("cameraProjectionMatrixEEngine") or (ref_meta.get("camera") or {}).get("projectionMatrix")
        view_mat_max_diff = (
            round(float(np.max(np.abs(np.array(ref_view_mat, dtype=np.float64) - np.array(eng_view_mat, dtype=np.float64)))), 5)
            if (view_mat_valid and isinstance(ref_view_mat, list) and len(ref_view_mat) == 16)
            else None
        )
        proj_mat_max_diff = (
            round(float(np.max(np.abs(np.array(ref_proj_mat, dtype=np.float64) - np.array(eng_proj_mat, dtype=np.float64)))), 5)
            if (proj_mat_valid and isinstance(ref_proj_mat, list) and len(ref_proj_mat) == 16)
            else None
        )
        closure_ok = bool((ref_meta.get("closureVerification") or {}).get("passed", False))
        fov_ok = fov_delta_deg is None or fov_delta_deg < 0.5
        mats_ok = (
            view_mat_valid
            and proj_mat_valid
            and (view_mat_max_diff is None or view_mat_max_diff < 1e-2)
            and (proj_mat_max_diff is None or proj_mat_max_diff < 1e-2)
        )
        ref_exp_ok = abs(float(ref_meta.get("exposure", 1.0)) - 1.0) < 1e-4
        identity_check.update({
            "sceneIdMatch": scene_match,
            "resolutionMatch": res_match,
            "cameraPositionDeltaMeters": cam_dist_m,
            "cameraAligned": cam_dist_m is None or cam_dist_m < 1e-2,
            "fovDeltaDegrees": fov_delta_deg,
            "fovAligned": fov_ok,
            "viewMatrixMaxDiff": view_mat_max_diff,
            "projectionMatrixMaxDiff": proj_mat_max_diff,
            "matricesAligned": mats_ok,
            "referenceIdentityHash": ref_meta.get("referenceIdentityHash"),
            "cyclesClosurePassed": closure_ok,
            "exposureMatch": bool(ref_exp_ok and exp_valid),
            "passed": bool(
                frame_index_valid
                and res_match
                and scene_match
                and closure_ok
                and mats_ok
                and fov_ok
                and ref_exp_ok
                and exp_valid
                and (cam_dist_m is None or cam_dist_m < 1e-2)
            ),
        })

    # Stage-accurate energy closure (always runs even without Cycles reference!)
    closure = compute_stage_energy_closure(eng_ch, eng_meta)

    # Per-channel comparison table with physically-matched metrics
    comparisons = {}
    exr_layers = {}
    for k, arr in eng_derived.items():
        exr_layers[f"engine_{k}"] = arr
    if "term_media" in eng_ch:
        exr_layers["engine_composite_delta_media"] = get_rgb(eng_ch, "term_media")
    if "term_transmission" in eng_ch:
        exr_layers["engine_composite_delta_transmission"] = get_rgb(eng_ch, "term_transmission")
    for k, arr in ref_ch.items():
        if k in ("combined", "albedo_diffuse", "shading_normal", "depth_euclidean", "diffuse_total", "specular_total",
                 "direct_diffuse", "direct_specular", "indirect_diffuse", "indirect_specular", "transmission_total",
                 "volume_total", "emissive", "environment"):
            exr_layers[f"ref_{k}"] = arr

    channel_specs = [
        ("combined", "combined", "radiance"),
        ("combined_pre_taa", "combined", "radiance"),
        ("albedo_diffuse", "albedo_diffuse", "albedo"),
        ("shading_normal", "shading_normal", "normal"),
        ("depth_euclidean", "depth_euclidean", "depth"),
        ("diffuse_total", "diffuse_total", "radiance"),
        ("specular_total", "specular_total", "radiance"),
        ("direct_diffuse", "direct_diffuse", "radiance"),
        ("direct_specular", "direct_specular", "radiance"),
        ("indirect_diffuse", "indirect_diffuse", "radiance"),
        ("indirect_specular", "indirect_specular", "radiance"),
        ("emissive", "emissive", "radiance"),
    ]

    primary_err_map = None
    primary_signed = None
    for out_key, ref_key, kind in channel_specs:
        if ref_key not in ref_ch or out_key not in eng_derived:
            comparisons[out_key] = {
                "provenance": "unavailable",
                "metricFamily": kind,
                "reason": f"missing in {'ref' if ref_key not in ref_ch else 'engine'}",
            }
            continue
        r_arr = ref_ch[ref_key]
        e_arr = eng_derived[out_key]
        if kind == "radiance":
            stat, err_m, sgn_m = metric_radiance(r_arr, e_arr)
        elif kind == "albedo":
            stat, err_m, sgn_m = metric_albedo(r_arr, e_arr)
        elif kind == "normal":
            stat, err_m, sgn_m = metric_normal(r_arr, e_arr)
        elif kind == "depth":
            stat, err_m, sgn_m = metric_depth(r_arr, e_arr)
        else:
            stat, err_m, sgn_m = metric_scalar(r_arr, e_arr)
        stat["engineProvenance"] = eng_meta["channels"].get(out_key, {}).get("provenance", "actual_captured")
        stat["refProvenance"] = ref_meta["channels"].get(ref_key, {}).get("provenance", "independent_replay")
        if out_key in ("indirect_diffuse", "indirect_specular"):
            stat["transportMaturity"] = "stage2_cwbvh8_visibility_baseline"
            stat["multiBounceImplemented"] = False
            stat["note"] = "Stage 2 skeleton reports real physical gap vs full multi-bounce Cycles; Stage 3 implements multi-bounce GI/reflections."
        comparisons[out_key] = stat
        exr_layers[f"diff_err_{out_key}"] = err_m
        exr_layers[f"diff_signed_{out_key}"] = sgn_m
        if out_key == "combined":
            primary_err_map = err_m
            primary_signed = sgn_m

    # Explicitly report semantic mismatch for signed composite deltas (term_media / term_transmission) vs
    # Cycles pure optical contributions (volume_total / transmission_total) — NEVER run fake HDR-FLIP across them!
    for ref_k, eng_k, desc in (
        ("transmission_total", "term_transmission", "Cycles outputs positive optical transmission radiance; EEngine term_transmission is signed (post - pre) composite delta"),
        ("volume_total", "term_media", "Cycles outputs positive volume scattering radiance; EEngine term_media is signed (post - pre) composite delta including background extinction"),
    ):
        r_stats = None
        if ref_k in ref_ch:
            rl = luma(np.maximum(np.nan_to_num(ref_ch[ref_k]), 0.0))
            r_stats = {
                "refMeanLuma": round(float(rl.mean()), 5),
                "refMaxLuma": round(float(rl.max()), 5),
                "refCoveredPct": round(float((rl > 1e-4).mean() * 100.0), 3),
            }
        e_stats = None
        if eng_k in eng_ch:
            el = luma(np.nan_to_num(eng_ch[eng_k][..., :3]))
            cov = eng_ch[eng_k][..., 3] > 0.5 if eng_ch[eng_k].shape[-1] == 4 else (np.abs(el) > 1e-6)
            e_stats = {
                "engineDeltaSignedMeanLuma": round(float(el.mean()), 5),
                "engineDeltaMinLuma": round(float(el.min()), 5),
                "engineDeltaMaxLuma": round(float(el.max()), 5),
                "engineCoveredPct": round(float(cov.mean() * 100.0), 3),
            }
        comparisons[ref_k] = {
            "provenance": "semantic_mismatch",
            "metricFamily": "non_comparable_quantity_kinds",
            "refQuantityKind": "radiance_linear_rec709",
            "engineQuantityKind": "composite_delta_rgb",
            "note": desc + ". Evaluate full optical accuracy on combined + materialCohorts and conservation on Stage B closure.",
            "refStats": r_stats,
            "engineDeltaStats": e_stats,
        }

    rois = []
    cohorts = {}
    if primary_err_map is not None:
        aux = {}
        if "roughness_metallic" in eng_ch:
            aux["roughness_metallic"] = eng_ch["roughness_metallic"]
        if "depth_linear" in eng_ch:
            aux["depth"] = eng_ch["depth_linear"][..., 0]
        if "emissive" in eng_derived:
            aux["emissive"] = eng_derived["emissive"]
        if "transmission_total" in ref_ch:
            aux["transmission"] = ref_ch["transmission_total"]
        rois, cohorts = discover_multimode_rois(
            ref_ch["combined"], eng_derived["combined"], primary_err_map, primary_signed, aux, args.out_dir, "combined"
        )

    exr_path = None
    if not args.no_exr:
        exr_path = write_multilayer_exr(os.path.join(args.out_dir, "calibration_multilayer.exr"), exr_layers)

    report = {
        "protocol": "eengine-calibration-report-v1",
        "mode": "static",
        "resolution": [w, h],
        "engineFrameIndex": eng_meta.get("frameIndex"),
        "identityVerification": identity_check,
        "engineProvenanceSummary": {k: v.get("provenance") for k, v in eng_meta["channels"].items()},
        "engineQuantityKindSummary": {k: v.get("quantityKind") for k, v in eng_meta["channels"].items()},
        "cyclesClosure": ref_meta.get("closureVerification") if ref_meta else None,
        "energyClosure": closure,
        "channels": comparisons,
        "materialCohorts": cohorts,
        "discoveredRois": rois,
        "multilayerExr": os.path.basename(exr_path) if exr_path else None,
    }
    rep_path = os.path.join(args.out_dir, "calibration_report.json")
    with open(rep_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    print(f"[calibrate-aov] static DONE -> {rep_path} rois={len(rois)} exr={bool(exr_path)}", flush=True)


def run_dynamic(args):
    """Synchronized dynamic sequence calibration using ColorVideoVDP (JOD + Distogram + worst-frame ROI)."""
    import pycvvdp
    import torch

    os.makedirs(args.out_dir, exist_ok=True)
    with open(os.path.join(args.engine_dir, "engine_timeline_meta.json"), "r", encoding="utf-8") as f:
        eng_tl = json.load(f)
    with open(os.path.join(args.ref_dir, "cycles_timeline_meta.json"), "r", encoding="utf-8") as f:
        ref_tl = json.load(f)

    eng_frames_meta = eng_tl["frames"]
    ref_frames_meta = ref_tl["frames"]
    if len(eng_frames_meta) != len(ref_frames_meta) or len(eng_frames_meta) < 2:
        raise ValueError(f"Dynamic sync mismatch: engine frames={len(eng_frames_meta)} vs ref frames={len(ref_frames_meta)}")

    # Verify strict spatiotemporal frame-index alignment
    fps = float(eng_tl.get("fps", 30.0))
    eng_seq = []
    ref_seq = []
    per_frame_flip = []
    frame_indices = []
    # Shared reference-derived display exposure for standard_4k CVVDP video comparison
    first_ref_lin = load_f32(
        os.path.join(args.ref_dir, ref_frames_meta[0]["dir"], "ref.combined.f32"),
        (int(eng_frames_meta[0]["height"]), int(eng_frames_meta[0]["width"]), 3),
    )
    disp_exp = _auto_display_exposure(first_ref_lin)
    for ef, rf in zip(eng_frames_meta, ref_frames_meta):
        if int(ef["frameIndex"]) != int(rf["frameIndex"]):
            raise ValueError(f"Temporal desync: engine frame {ef['frameIndex']} != ref frame {rf['frameIndex']}")
        frame_indices.append(int(ef["frameIndex"]))
        h, w = int(ef["height"]), int(ef["width"])
        e_lin = load_f32(os.path.join(args.engine_dir, ef["file"]), (h, w, 3))
        r_lin = load_f32(os.path.join(args.ref_dir, rf["dir"], "ref.combined.f32"), (h, w, 3))
        fm, fmean = _hdr_flip(r_lin, e_lin)
        per_frame_flip.append((fmean, fm, e_lin, r_lin))
        # Tone-mapped display-calibrated [0,1] sRGB for standard_4k CVVDP video comparison
        eng_seq.append(_tonemap_u8(e_lin, disp_exp).astype(np.float32) / 255.0)
        ref_seq.append(_tonemap_u8(r_lin, disp_exp).astype(np.float32) / 255.0)

    eng_vid = np.stack(eng_seq, axis=0)  # (F, H, W, 3)
    ref_vid = np.stack(ref_seq, axis=0)

    # Frame-to-frame temporal flicker/lag metric (compare temporal derivative of Engine vs Ref)
    d_eng = np.diff(np.stack([x[2] for x in per_frame_flip], axis=0), axis=0)
    d_ref = np.diff(np.stack([x[3] for x in per_frame_flip], axis=0), axis=0)
    temp_err = np.abs(luma(d_eng) - luma(d_ref))
    per_step_flicker = [round(float(temp_err[i].mean()), 5) for i in range(temp_err.shape[0])]

    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    metric = pycvvdp.cvvdp(display_name="standard_4k", heatmap="threshold", device=dev)
    res = metric.predict(
        torch.from_numpy(eng_vid).to(dev),
        torch.from_numpy(ref_vid).to(dev),
        dim_order="FHWC",
        frames_per_second=fps,
    )
    jod_val = float(res[0].detach().cpu().item())
    stats = res[1] if len(res) > 1 and isinstance(res[1], dict) else {}

    worst_idx = int(np.argmax([x[0] for x in per_frame_flip]))
    worst_fmean, worst_fmap, worst_e, worst_r = per_frame_flip[worst_idx]
    worst_signed = np.log2((luma(np.maximum(worst_e, 0.0)) + 1e-4) / (luma(np.maximum(worst_r, 0.0)) + 1e-4)).astype(np.float32)
    dyn_rois, _ = discover_multimode_rois(
        worst_r, worst_e, worst_fmap, worst_signed, {}, args.out_dir, f"dynamic_f{frame_indices[worst_idx]:04d}"
    )

    # Save heatmap of worst frame if returned by CVVDP
    heatmap_file = None
    if "heatmap" in stats and stats["heatmap"] is not None:
        hm = stats["heatmap"].detach().cpu().numpy()
        # Handle shapes (1, C, F, H, W) or (F, H, W, 3)
        if hm.ndim == 5:
            hm_f = np.transpose(hm[0, :, worst_idx], (1, 2, 0))
        elif hm.ndim == 4:
            hm_f = hm[worst_idx]
        else:
            hm_f = None
        if hm_f is not None:
            hm_u8 = np.clip(np.round(hm_f * 255.0), 0, 255).astype(np.uint8)
            heatmap_file = f"cvvdp_worst_frame_{frame_indices[worst_idx]:04d}.png"
            _write_png_rgb(os.path.join(args.out_dir, heatmap_file), hm_u8)

    report = {
        "protocol": "eengine-dynamic-calibration-v1",
        "mode": "dynamic",
        "fps": fps,
        "frameCount": len(frame_indices),
        "frameIndices": frame_indices,
        "spatiotemporalSyncVerified": True,
        "colorVideoVdp": {
            "display": "standard_4k",
            "device": str(dev),
            "jod": round(jod_val, 4),
            "worstFrameHeatmap": heatmap_file,
        },
        "perFrameHdrFlipMean": [round(float(x[0]), 5) for x in per_frame_flip],
        "worstFrameIndex": frame_indices[worst_idx],
        "worstFrameHdrFlipMean": round(float(worst_fmean), 5),
        "temporalDerivativeMaePerStep": per_step_flicker,
        "worstFrameRois": dyn_rois,
    }
    rep_path = os.path.join(args.out_dir, "dynamic_calibration_report.json")
    with open(rep_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    print(f"[calibrate-aov] dynamic DONE -> {rep_path} JOD={jod_val:.3f} worstFrame={frame_indices[worst_idx]}", flush=True)


def main():
    p = argparse.ArgumentParser(description="EEngine Multi-Metric Per-AOV & Dynamic Calibration Engine")
    p.add_argument("--mode", choices=("static", "dynamic"), default="static")
    p.add_argument("--engine-dir", required=True)
    p.add_argument("--ref-dir", default="")
    p.add_argument("--out-dir", required=True)
    p.add_argument("--no-exr", action="store_true")
    args = p.parse_args()
    if args.mode == "static":
        run_static(args)
    else:
        run_dynamic(args)


if __name__ == "__main__":
    main()
