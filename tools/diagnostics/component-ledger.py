"""
Component ledger analysis (see component-ledger.mjs for the term & sub-term definitions).

  python component-ledger.py <ledger-dir> [--self-test]

Per pose:
1. Coarse 5-term + transmission closure ledger (sun, local, diffInd, specInd, emit, trans -> total).
2. Fine 10-sub-term physical breakdown:
   - Direct sub-terms reconciled 1:1 between EEngine and Cycles:
     sunDiffuse, sunSpecular, localDiffuse, localSpecular, emit
   - Indirect & transmission sub-terms from Cycles + EEngine diagnostic probes:
     diffEnvDirect (1-bounce sky/emissive), diffMultiBounce (2+ bounce GI),
     specEnvDirect (1-bounce sky/emissive), specMultiBounce (2+ bounce scene reflection),
     transDirect, transIndirect, plus sssrRaw & giSkyVis diagnostics.
3. Material-cohort breakdown (mirror r < 0.12, glossy 0.12-0.40, rough >= 0.40, metallic >= 0.5, clearcoat > 0.05).
4. Per-object breakdown and visual ratio grid (<pose>/terms.jpg, ledger.json, report.html).
"""
import html
import json
import os
import sys

import cv2
import numpy as np

TERMS = ["sun", "local", "diffInd", "specInd", "emit"]
LABEL = {
    "sun": "太阳直接光",
    "local": "局部光直接光",
    "diffInd": "间接漫反射（天空+反弹）",
    "specInd": "间接镜面（天空+反射）",
    "emit": "自发光",
    "trans": "透射（物理玻璃）",
    "total": "合计",
}
SUBTERM_LABEL = {
    "sunDiffuse": "太阳·漫反射",
    "sunSpecular": "太阳·高光",
    "localDiffuse": "局部光·漫反射",
    "localSpecular": "局部光·高光",
    "diffEnvDirect": "间接漫反射·1次天空/发光体",
    "diffMultiBounce": "间接漫反射·多次弹射GI",
    "specEnvDirect": "间接镜面·1次天空IBL",
    "specMultiBounce": "间接镜面·场景反射",
    "transDirect": "透射·直接",
    "transIndirect": "透射·间接",
    "emit": "自发光",
}
COHORT_LABEL = {
    "mirror_smooth": "镜面光滑介质 (r < 0.12)",
    "glossy_dielectric": "光泽介质 (0.12 ≤ r < 0.40)",
    "rough_dielectric": "粗糙漫射介质 (r ≥ 0.40)",
    "metallic": "金属导体 (metallic ≥ 0.5)",
    "clearcoat": "清漆涂层合计 (clearcoat > 0.05)",
    "clearcoat_rough_base": "清漆·粗糙底瓣 (coat > 0.05, r_base ≥ 0.22)",
    "clearcoat_glossy_base": "清漆·锐利底瓣 (coat > 0.05, r_base < 0.22)",
}
W709 = np.array([0.2126, 0.7152, 0.0722], np.float32)


def f32(path, shape):
    a = np.fromfile(path, dtype="<f4")
    return a.reshape(shape)


def lum(a):
    return a @ W709 if a.ndim == 3 else a


def tail_and_chroma_stats(e_arr, c_arr, mask, total_c_lum):
    """Compute P95 |log2(E/C)| (anti-cancellation) and P95 normalized RGB chromaticity error."""
    if not mask.any():
        return None, None
    le = lum(e_arr)[mask]
    lc = lum(c_arr)[mask]
    lt = total_c_lum[mask]
    active = (lc > 0.01 * np.maximum(lt, 1e-6)) & (lc > 1e-6)
    p95_log2 = None
    if active.any():
        abs_l2 = np.abs(np.log2(np.maximum(le[active], 1e-7) / np.maximum(lc[active], 1e-7)))
        p95_log2 = float(np.percentile(abs_l2, 95))
    p95_chroma = None
    if e_arr.ndim == 3 and c_arr.ndim == 3 and active.any():
        ep = np.maximum(e_arr[mask][active], 0.0)
        cp = np.maximum(c_arr[mask][active], 0.0)
        es = np.sum(ep, axis=-1, keepdims=True)
        cs = np.sum(cp, axis=-1, keepdims=True)
        both = (es[..., 0] > 1e-6) & (cs[..., 0] > 1e-6)
        if both.any():
            ce = ep[both] / es[both]
            cc = cp[both] / cs[both]
            dc = np.linalg.norm(ce - cc, axis=-1)
            p95_chroma = float(np.percentile(dc, 95))
    return p95_log2, p95_chroma


def cycles_terms(t1_dir, h, w):
    meta = json.load(open(os.path.join(t1_dir, "meta.json"), encoding="utf-8"))
    main_planes = meta["planes"]["main"]

    def plane(group, key, folder=t1_dir, planes=None):
        p = (planes or meta["planes"][group])[key]
        return f32(os.path.join(folder, p["file"]), (h, w, p["components"]))

    m = lambda k: plane("main", k)
    s = lambda k: plane("sun", k)
    sun_planes = meta["planes"].get("sun") or {}
    comp = os.path.join(t1_dir, "components")
    lm = json.load(open(os.path.join(comp, "local.meta.json"), encoding="utf-8"))
    loc_planes = lm.get("planes") or {}
    l = lambda k: plane(None, k, comp, loc_planes)

    if all(k in sun_planes for k in ("diffDir", "diffCol", "glossDir", "glossCol")):
        sunD, sunG = s("diffDir") * s("diffCol"), s("glossDir") * s("glossCol")
    else:
        sunD = np.zeros((h, w, 3), np.float32)
        sunG = np.zeros((h, w, 3), np.float32)
    if all(k in loc_planes for k in ("diffDir", "diffCol", "glossDir", "glossCol")):
        locD, locG = l("diffDir") * l("diffCol"), l("glossDir") * l("glossCol")
    else:
        locD = np.zeros((h, w, 3), np.float32)
        locG = np.zeros((h, w, 3), np.float32)
    mainD, mainG = m("diffDir") * m("diffCol"), m("glossDir") * m("glossCol")
    resD, resG = mainD - sunD - locD, mainG - sunG - locG

    has_trans = all(k in main_planes for k in ("transDir", "transInd", "transCol"))
    if has_trans:
        trans_col = m("transCol")
        transD = m("transDir") * trans_col
        transI = m("transInd") * trans_col
    else:
        transD = np.zeros((h, w, 3), np.float32)
        transI = np.zeros((h, w, 3), np.float32)

    terms = {
        "sun": sunD + sunG,
        "local": locD + locG,
        "diffInd": m("diffInd") * m("diffCol") + resD,
        "specInd": m("glossInd") * m("glossCol") + resG,
        "emit": m("emit"),
        "trans": transD + transI,
        "total": m("combined"),
        "diffColor": m("diffCol"),
    }
    extra = {
        "sunDiffuse": sunD,
        "sunSpecular": sunG,
        "localDiffuse": locD,
        "localSpecular": locG,
        "diffEnvDirect": resD,
        "diffMultiBounce": m("diffInd") * m("diffCol"),
        "specEnvDirect": resG,
        "specMultiBounce": m("glossInd") * m("glossCol"),
        "transDirect": transD,
        "transIndirect": transI,
        "emit": m("emit"),
    }
    info = {
        "samples": meta.get("samples"),
        "sunSamples": meta.get("sunSamples"),
        "localSamples": lm.get("samples"),
        "denoise": meta.get("denoise"),
        "hasTransmissionPasses": has_trans,
    }
    return terms, extra, info


def engine_terms(d, h, w):
    """Per-pixel engine terms and optional sub-terms written by component-ledger.mjs."""
    e = lambda k: f32(os.path.join(d, f"engine.{k}.f32"), (h, w, 3))
    terms = {t: e(t) for t in TERMS}
    trans_p = os.path.join(d, "engine.trans.f32")
    terms["trans"] = f32(trans_p, (h, w, 3)) if os.path.exists(trans_p) else None
    media_p = os.path.join(d, "engine.media.f32")
    terms["media"] = f32(media_p, (h, w, 3)) if os.path.exists(media_p) else None
    terms["total"] = e("all")
    attributed = np.fromfile(os.path.join(d, "engine.attributed.u8"), dtype=np.uint8).reshape(h, w) > 0

    sub = {}
    sun_diff_rgb_p = os.path.join(d, "engine.sunDiff.f32")
    sun_spec_rgb_p = os.path.join(d, "engine.sunSpec.f32")
    sun_diff_p = os.path.join(d, "engine.sunDiffLum.f32")
    if os.path.exists(sun_diff_rgb_p):
        sub["sunDiffuse"] = f32(sun_diff_rgb_p, (h, w, 3))
        if os.path.exists(sun_spec_rgb_p):
            sub["sunSpecular"] = f32(sun_spec_rgb_p, (h, w, 3))
    elif os.path.exists(sun_diff_p):
        sd_lum = f32(sun_diff_p, (h, w))
        sub["sunDiffuseLum"] = sd_lum
    loc_diff_p = os.path.join(d, "engine.localDiff.f32")
    loc_spec_p = os.path.join(d, "engine.localSpec.f32")
    if os.path.exists(loc_diff_p):
        ld = f32(loc_diff_p, (h, w, 3))
        sub["localDiffuse"] = ld
        if os.path.exists(loc_spec_p):
            sub["localSpecular"] = f32(loc_spec_p, (h, w, 3))
    for key, fname in (
        ("diffEnvDirect", "engine.envDiff.f32"),
        ("diffMultiBounce", "engine.giDiff.f32"),
        ("specEnvDirect", "engine.envSpec.f32"),
        ("specMultiBounce", "engine.giSpec.f32"),
    ):
        p = os.path.join(d, fname)
        if os.path.exists(p):
            sub[key] = f32(p, (h, w, 3))
    sssr_p = os.path.join(d, "engine.sssrRaw.f32")
    if os.path.exists(sssr_p):
        raw_s = np.fromfile(sssr_p, dtype="<f4")
        if raw_s.size == h * w * 3:
            sub["sssrRaw"] = raw_s.reshape((h, w, 3))
        elif raw_s.size == ((h + 1) // 2) * ((w + 1) // 2) * 3:
            sh, sw = (h + 1) // 2, (w + 1) // 2
            sub["sssrRaw"] = cv2.resize(raw_s.reshape((sh, sw, 3)), (w, h), interpolation=cv2.INTER_LINEAR)
        elif raw_s.size == ((h + 3) // 4) * ((w + 3) // 4) * 3:
            sh, sw = (h + 3) // 4, (w + 3) // 4
            sub["sssrRaw"] = cv2.resize(raw_s.reshape((sh, sw, 3)), (w, h), interpolation=cv2.INTER_LINEAR)
    rm_p = os.path.join(d, "engine.rm.f32")
    if os.path.exists(rm_p):
        sub["rm"] = f32(rm_p, (h, w, 2))
    ao_p = os.path.join(d, "engine.ao.f32")
    if os.path.exists(ao_p):
        raw_ao = np.fromfile(ao_p, dtype="<f4")
        if raw_ao.size == h * w:
            sub["ao"] = raw_ao.reshape((h, w))
        elif raw_ao.size == ((h + 1) // 2) * ((w + 1) // 2):
            ah, aw = (h + 1) // 2, (w + 1) // 2
            sub["ao"] = cv2.resize(raw_ao.reshape((ah, aw)), (w, h), interpolation=cv2.INTER_LINEAR)
        elif raw_ao.size == ((h + 3) // 4) * ((w + 3) // 4):
            ah, aw = (h + 3) // 4, (w + 3) // 4
            sub["ao"] = cv2.resize(raw_ao.reshape((ah, aw)), (w, h), interpolation=cv2.INTER_LINEAR)
    sky_p = os.path.join(d, "engine.giSkyVis.f32")
    sky_m = os.path.join(d, "engine.giSkyVis.json")
    if os.path.exists(sky_p) and os.path.exists(sky_m):
        sm = json.load(open(sky_m, encoding="utf-8"))
        sv = f32(sky_p, (sm["height"], sm["width"]))
        if sv.shape != (h, w):
            sv = cv2.resize(sv, (w, h), interpolation=cv2.INTER_LINEAR)
        sub["giSkyVis"] = sv
    return terms, sub, attributed


def gi_split(d, h, w, E, C, valid):
    gp = os.path.join(d, "engine.giIrr.f32")
    if not os.path.exists(gp):
        return None, None, None
    gm = json.load(open(os.path.join(d, "engine.giIrr.json"), encoding="utf-8"))
    gi = np.fromfile(gp, dtype="<f4").reshape(gm["height"], gm["width"], 3)
    gi = cv2.resize(gi, (w, h), interpolation=cv2.INTER_LINEAR)
    alb = np.fromfile(os.path.join(d, "engine.albedo.f32"), dtype="<f4").reshape(h, w, 3)
    raw = gi * alb
    m = valid & (lum(alb) > 0.02)
    return raw, m, gi * C["diffColor"]


def tonemap(rgb, exposure):
    x = np.maximum(rgb, 0) * exposure
    return (np.power(x / (1 + x), 1 / 2.2) * 255).clip(0, 255).astype(np.uint8)


def ratio_map(e, c, valid, total_c):
    """log2(E/C) of luminance, blurred, masked; pixels where the term is < 1% of the local total are grey."""
    k = (0, 0)
    le, lc, lt = (cv2.GaussianBlur(lum(x) * valid, k, 5) for x in (e, c, total_c))
    vb = cv2.GaussianBlur(valid.astype(np.float32), k, 5)
    ok = (vb > 0.5) & (lc > 0.01 * np.maximum(lt, 1e-9)) & (lc > 1e-7)
    r = np.where(ok, np.log2(np.maximum(le, 1e-9) / np.maximum(lc, 1e-9)), 0).clip(-2, 2)
    t = (r + 2) / 4
    out = np.empty(r.shape + (3,), np.float32)
    lo = t < 0.5
    out[..., 0] = np.where(lo, t * 2, 1.0)
    out[..., 1] = np.where(lo, t * 2, 2 - t * 2)
    out[..., 2] = np.where(lo, 1.0, 2 - t * 2)
    out[~ok] = 0.35
    return (out * 255).astype(np.uint8)


def label(img, text):
    img = img.copy()
    cv2.rectangle(img, (0, 0), (img.shape[1], 22), (20, 20, 20), -1)
    cv2.putText(img, text, (6, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (235, 235, 235), 1, cv2.LINE_AA)
    return img


def compute_subterms(E, ES, CX, valid, ct):
    """Build 11-entry physical sub-term ledger reconciling Engine direct sub-terms + Cycles indirect/trans splits."""
    mean_l = lambda arr, m=valid: float(lum(arr)[m].mean()) if m.any() else 0.0
    eng_map = {
        "sunDiffuse": mean_l(ES["sunDiffuse"]) if "sunDiffuse" in ES else (mean_l(ES["sunDiffuseLum"]) if "sunDiffuseLum" in ES else None),
        "sunSpecular": mean_l(ES["sunSpecular"]) if "sunSpecular" in ES else (mean_l(ES["sunSpecularLum"]) if "sunSpecularLum" in ES else None),
        "localDiffuse": mean_l(ES["localDiffuse"]) if "localDiffuse" in ES else None,
        "localSpecular": mean_l(ES["localSpecular"]) if "localSpecular" in ES else None,
        "emit": mean_l(E["emit"]),
        # Card E USGRF Pillar 2: decoupled RGB 1-bounce SkyCloud (EnvDirect) vs multi-bounce local GI/reflections (MultiBounce).
        "diffEnvDirect": mean_l(ES["diffEnvDirect"]) if "diffEnvDirect" in ES else None,
        "diffMultiBounce": mean_l(ES["diffMultiBounce"]) if "diffMultiBounce" in ES else None,
        "specEnvDirect": mean_l(ES["specEnvDirect"]) if "specEnvDirect" in ES else None,
        "specMultiBounce": mean_l(ES["specMultiBounce"]) if "specMultiBounce" in ES else None,
        "transDirect": None,
        "transIndirect": None,
    }
    out = {}
    for k in SUBTERM_LABEL:
        mc = mean_l(CX[k])
        me = eng_map.get(k)
        out[k] = {
            "engine": me,
            "cycles": mc,
            "ratio": (me / mc) if (me is not None and mc > 1e-9) else None,
            "shareOfCyclesTotal": (mc / ct) if ct > 0 else None,
            "signedErrorShare": ((me - mc) / ct) if (me is not None and ct > 0) else None,
        }
    return out


def compute_material_cohorts(E, C, ES, objects, oid, valid):
    """Stratify error across physical BSDF regimes (smooth mirror, glossy, rough diffuse, metal, clearcoat)."""
    n = int(valid.sum())
    if n == 0:
        return {}
    rm = ES.get("rm")
    clearcoat_lut = np.array([(o.get("clearcoat") or 0.0) > 0.05 for o in objects] + [False])
    cc_mask = valid & clearcoat_lut[np.minimum(oid, len(objects))]

    masks = {}
    if rm is not None:
        rough = rm[..., 0]
        metal = rm[..., 1]
        non_metal = metal < 0.5
        masks["mirror_smooth"] = valid & non_metal & (rough < 0.12)
        masks["glossy_dielectric"] = valid & non_metal & (rough >= 0.12) & (rough < 0.40)
        masks["rough_dielectric"] = valid & non_metal & (rough >= 0.40)
        masks["metallic"] = valid & (metal >= 0.5)
    masks["clearcoat"] = cc_mask
    if rm is not None:
        masks["clearcoat_rough_base"] = cc_mask & (rm[..., 0] >= 0.22)
        masks["clearcoat_glossy_base"] = cc_mask & (rm[..., 0] < 0.22)

    mean_l = lambda arr, m: float(lum(arr)[m].mean()) if m.any() else 0.0
    c_tot_lum = lum(C["total"])
    total_cycles_sum = max(float(c_tot_lum[valid].sum()), 1e-9)
    cohorts = {}
    for key, m in masks.items():
        px = int(m.sum())
        if px < max(8, int(0.0005 * n)):
            continue
        cto = mean_l(C["total"], m)
        rec = {
            "label": COHORT_LABEL[key],
            "pixels": px,
            "pixelShare": float(px) / n,
            "errorShareOfView": float((lum(E["total"]) - c_tot_lum)[m].sum()) / total_cycles_sum,
            "terms": {},
        }
        for t in TERMS + ["total"]:
            me, mc = mean_l(E[t], m), mean_l(C[t], m)
            p95_l2, p95_ch = tail_and_chroma_stats(E[t], C[t], m, c_tot_lum)
            rec["terms"][t] = {
                "engine": me,
                "cycles": mc,
                "ratio": (me / mc) if mc > 1e-9 else None,
                "share": (mc / cto) if cto > 0 else None,
                "p95AbsLog2": p95_l2,
                "p95ChromaErr": p95_ch,
            }
        if "sssrRaw" in ES:
            rec["sssrMeanLum"] = mean_l(ES["sssrRaw"], m)
        cohorts[key] = rec
    return cohorts


def analyse(pose_dir):
    pose = json.load(open(os.path.join(pose_dir, "pose.json"), encoding="utf-8"))
    h, w = pose["height"], pose["width"]
    objects = json.load(open(os.path.join(pose_dir, "objects.json"), encoding="utf-8"))
    oid = np.fromfile(os.path.join(pose_dir, "objects.u16"), dtype="<u2").reshape(h, w)
    depth = f32(os.path.join(pose_dir, "depth.f32"), (h, w))
    transparent = np.array([o["transparencyMode"] == 2 for o in objects] + [True])
    base_opaque = (oid != 0xFFFF) & np.isfinite(depth) & (depth > 0)
    base_opaque &= ~transparent[np.minimum(oid, len(objects))]
    oid_lap = (cv2.Laplacian(oid.astype(np.float32), cv2.CV_32F) != 0).astype(np.uint8)
    edges = cv2.dilate(oid_lap, np.ones((3, 3), np.uint8)) > 0
    rim_band = (cv2.dilate(oid_lap, np.ones((5, 5), np.uint8)) > 0) & base_opaque
    valid = base_opaque & ~edges
    E, ES, attributed = engine_terms(pose_dir, h, w)
    candidates = int(valid.sum())
    valid &= attributed
    rim_band &= attributed
    attributed_share = float(valid.sum()) / max(candidates, 1)
    C, CX, cinfo = cycles_terms(pose["t1"], h, w)
    giRaw, giMask, giSym = gi_split(pose_dir, h, w, E, C, valid)
    n = int(valid.sum())
    mean = lambda a, m=valid: float(lum(a)[m].mean()) if m.any() else 0.0
    ct = mean(C["total"])
    c_tot_lum = lum(C["total"])
    rows = {}
    for t in TERMS + ["trans", "total"]:
        if E[t] is None:
            reference = mean(C[t])
            rows[t] = {"engine": None, "cycles": reference, "ratio": None,
                       "shareOfCyclesTotal": reference / ct if ct > 0 else None,
                       "signedErrorShare": None, "absErrorShare": None, "p95AbsLog2": None,
                       "p95ChromaErr": None, "status": "UNCOVERED"}
            continue
        me, mc = mean(E[t]), mean(C[t])
        err = lum(E[t]) - lum(C[t])
        p95_l2, p95_ch = tail_and_chroma_stats(E[t], C[t], valid, c_tot_lum)
        rows[t] = {
            "engine": me,
            "cycles": mc,
            "ratio": (me / mc) if mc > 1e-9 else None,
            "shareOfCyclesTotal": mc / ct if ct > 0 else None,
            "signedErrorShare": float(err[valid].mean()) / ct if ct > 0 and valid.any() else None,
            "absErrorShare": float(np.abs(err)[valid].mean()) / ct if ct > 0 and valid.any() else None,
            "p95AbsLog2": p95_l2,
            "p95ChromaErr": p95_ch,
        }
    contact_rim = None
    rim_px = int(rim_band.sum())
    if rim_px > 0:
        rim_ct = max(mean(C["total"], rim_band), 1e-9)
        rim_terms = {}
        for t in ("diffInd", "specInd", "total"):
            rme, rmc = mean(E[t], rim_band), mean(C[t], rim_band)
            rp95_l2, rp95_ch = tail_and_chroma_stats(E[t], C[t], rim_band, c_tot_lum)
            rim_terms[t] = {
                "engine": rme,
                "cycles": rmc,
                "ratio": (rme / rmc) if rmc > 1e-9 else None,
                "signedErrorShare": float((lum(E[t]) - lum(C[t]))[rim_band].mean()) / rim_ct,
                "p95AbsLog2": rp95_l2,
                "p95ChromaErr": rp95_ch,
            }
        contact_rim = {
            "pixels": rim_px,
            "pixelShare": float(rim_px) / max(int((base_opaque & attributed).sum()), 1),
            "terms": rim_terms,
        }
    # M0: Separate non-tautological Cycles direct-pass residual check from combined pass closure
    # (`resD/resG = mainD/G - sunD/G - locD/G` cancels sun/local in total sum; report negative residual share explicitly).
    res_d_neg = float(np.mean(lum(np.minimum(CX["diffEnvDirect"], 0.0))[valid])) if valid.any() else 0.0
    res_g_neg = float(np.mean(lum(np.minimum(CX["specEnvDirect"], 0.0))[valid])) if valid.any() else 0.0
    closure = {
        "engine": sum(mean(E[t]) for t in TERMS) / max(mean(E["total"]), 1e-9),
        "engineMediaMean": mean(E["media"]) if E["media"] is not None else None,
        "engineTransMean": mean(E["trans"]) if E["trans"] is not None else None,
        # Include transmission (`transDir*transCol + transInd*transCol`) so physical glass closes to 1.000.
        "cycles": (sum(mean(C[t]) for t in TERMS) + mean(C["trans"])) / max(ct, 1e-9),
        "cyclesOpaque5Term": sum(mean(C[t]) for t in TERMS) / max(ct, 1e-9),
        "cyclesDirectNegResidualShare": float(abs(res_d_neg + res_g_neg) / max(ct, 1e-9)),
    }
    cyclesSplit = {k: (mean(v) / ct if ct > 0 else 0.0) for k, v in CX.items()}
    subTerms = compute_subterms(E, ES, CX, valid, ct)
    materialCohorts = compute_material_cohorts(E, C, ES, objects, oid, valid)
    diagnostics = {
        "meanAo": mean(ES["ao"]) if "ao" in ES else None,
        "meanGiSkyVis": mean(ES["giSkyVis"]) if "giSkyVis" in ES else None,
        "meanSssrRawLum": mean(ES["sssrRaw"]) if "sssrRaw" in ES else None,
        "sssrShareOfSpecInd": (mean(ES["sssrRaw"]) / max(mean(E["specInd"]), 1e-9)) if "sssrRaw" in ES and mean(E["specInd"]) > 1e-6 else None,
    }
    giSplit = None
    if giRaw is not None and giMask.any():
        er, ed, cd = mean(giRaw, giMask), mean(E["diffInd"], giMask), mean(C["diffInd"], giMask)
        es = mean(giSym, giMask)
        giSplit = {
            "giInputOverCycles": er / cd if cd > 1e-9 else None,
            "compositionFactor": ed / er if er > 1e-9 else None,
            "diffIndOverCycles": ed / cd if cd > 1e-9 else None,
            "pixelShare": float(giMask.sum()) / max(n, 1),
            "giIrradianceOverCycles": es / cd if cd > 1e-9 else None,
            "cyclesColorOverAlbedo": es / er if er > 1e-9 else None,
        }
    per_object = []
    for i, o in enumerate(objects):
        m = valid & (oid == i)
        frac = m.sum() / max(n, 1)
        if frac < 0.004:
            continue
        rec = {"name": o["name"], "material": o["material"], "pixelShare": float(frac), "terms": {}}
        cto = mean(C["total"], m)
        for t in TERMS + ["total"]:
            me, mc = mean(E[t], m), mean(C[t], m)
            rec["terms"][t] = {
                "engine": me,
                "cycles": mc,
                "ratio": (me / mc) if mc > 1e-9 else None,
                "share": mc / cto if cto > 0 else None,
            }
        rec["errorShareOfView"] = float((lum(E["total"]) - lum(C["total"]))[m].sum()) / max(float(lum(C["total"])[valid].sum()), 1e-9)
        if giRaw is not None:
            mg = m & giMask
            if mg.sum() > 0.5 * m.sum():
                er, ed, cd = mean(giRaw, mg), mean(E["diffInd"], mg), mean(C["diffInd"], mg)
                es = mean(giSym, mg)
                rec["giSplit"] = {
                    "giInput": er / cd if cd > 1e-9 else None,
                    "composition": ed / er if er > 1e-9 else None,
                    "giIrradiance": es / cd if cd > 1e-9 else None,
                }
        per_object.append(rec)
    per_object.sort(key=lambda r: abs(r["errorShareOfView"]), reverse=True)

    lt = lum(C["total"])[valid]
    exposure = 0.18 / max(float(np.median(lt)) if lt.size else 1.0, 1e-6)
    tw, th = 640, 360
    rows_img = []
    for t in TERMS + ["total"]:
        if rows[t]["cycles"] < 1e-4 * ct and rows[t]["engine"] < 1e-4 * ct:
            continue
        cells = [
            label(cv2.resize(tonemap(E[t], exposure), (tw, th), interpolation=cv2.INTER_AREA), f"EEngine  {t}"),
            label(cv2.resize(tonemap(C[t], exposure), (tw, th), interpolation=cv2.INTER_AREA), f"Cycles  {t}"),
            label(
                cv2.resize(ratio_map(E[t], C[t], valid, C["total"]), (tw, th), interpolation=cv2.INTER_AREA),
                f"log2 E/C  {t}  (blue darker, red brighter, +-2)",
            ),
        ]
        rows_img.append(np.concatenate([np.pad(c, ((0, 4), (0, 4), (0, 0))) for c in cells], axis=1))
    if rows_img:
        grid = np.concatenate(rows_img, axis=0)
        ok, buf = cv2.imencode(".jpg", cv2.cvtColor(grid, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 86])
        buf.tofile(os.path.join(pose_dir, "terms.jpg"))
    summary_path = os.path.join(pose_dir, "engine.summary.json")
    eng_summary = json.load(open(summary_path, encoding="utf-8")) if os.path.exists(summary_path) else {}
    drift = eng_summary.get("drift")
    out = {
        "pose": pose["id"],
        "pixels": n,
        "attributedShare": attributed_share,
        "isolation": eng_summary.get("isolation"),
        "engineDrift": drift,
        "exposure": exposure,
        "giSplit": giSplit,
        "diagnostics": diagnostics,
        "cyclesSamples": cinfo,
        "terms": rows,
        "subTerms": subTerms,
        "materialCohorts": materialCohorts,
        "contactRim": contact_rim,
        "closure": closure,
        "cyclesSplit": cyclesSplit,
        "objects": per_object[:14],
    }
    json.dump(out, open(os.path.join(pose_dir, "ledger.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    return out


def pct(x):
    return "–" if x is None else f"{x * 100:+.1f}%"


def fmt_ratio(x):
    return "–" if x is None else f"{x:.2f}"


def report(root, results):
    rows = []
    for r in results:
        cells = "".join(
            f"<td>{fmt_ratio(r['terms'][t]['ratio'])}<br><small>{pct(r['terms'][t]['shareOfCyclesTotal']).lstrip('+')} | {pct(r['terms'][t]['signedErrorShare'])}</small></td>"
            for t in TERMS + ["total"]
        )
        drift = "–" if r["engineDrift"] is None else f"{r['engineDrift']:.3f}"
        rows.append(
            f"<tr><th>{r['pose']}</th>{cells}<td>{r['closure']['engine']:.3f} / {r['closure']['cycles']:.3f}</td><td>{drift}</td></tr>"
        )
    head = "".join(f"<th>{LABEL[t]}</th>" for t in TERMS + ["total"])
    sections = []
    for r in results:
        sub_rows = "".join(
            "<tr><td style='text-align:left'>{}</td><td>{}</td><td>{:.4f}</td><td>{}</td><td>{}</td><td>{}</td></tr>".format(
                SUBTERM_LABEL[k],
                "—" if v["engine"] is None else f"{v['engine']:.4f}",
                v["cycles"],
                fmt_ratio(v["ratio"]),
                pct(v["shareOfCyclesTotal"]).lstrip("+"),
                pct(v["signedErrorShare"]),
            )
            for k, v in r.get("subTerms", {}).items()
            if (v["cycles"] > 1e-6 or (v["engine"] or 0) > 1e-6)
        )
        cohort_rows = "".join(
            "<tr><td style='text-align:left'>{}</td><td>{:.1f}%</td><td>{}</td>{}</tr>".format(
                html.escape(c["label"]),
                c["pixelShare"] * 100,
                pct(c["errorShareOfView"]),
                "".join(
                    f"<td>{fmt_ratio(c['terms'][t]['ratio'])}<br><small>{pct(c['terms'][t]['share']).lstrip('+')}</small></td>"
                    for t in TERMS + ["total"]
                ),
            )
            for c in r.get("materialCohorts", {}).values()
        )
        objs = "".join(
            "<tr><td style='text-align:left'>{}</td><td style='text-align:left'>{}</td><td>{:.1f}%</td><td>{}</td>{}</tr>".format(
                html.escape(o["name"]),
                html.escape(o["material"]),
                o["pixelShare"] * 100,
                pct(o["errorShareOfView"]),
                "".join(
                    f"<td>{fmt_ratio(o['terms'][t]['ratio'])}<br><small>{pct(o['terms'][t]['share']).lstrip('+')}</small></td>"
                    for t in TERMS + ["total"]
                ),
            )
            for o in r["objects"]
        )
        diag = r.get("diagnostics") or {}
        diag_str = " · ".join(
            x
            for x in [
                f"AO 均值 {diag['meanAo']:.3f}" if diag.get("meanAo") is not None else "",
                f"GI 天空可见度 {diag['meanGiSkyVis']:.3f}" if diag.get("meanGiSkyVis") is not None else "",
                f"SSSR 占间接镜面 {diag['sssrShareOfSpecInd'] * 100:.1f}%" if diag.get("sssrShareOfSpecInd") is not None else "",
            ]
            if x
        )
        sections.append(
            f"""<h2>{r['pose']}</h2>
<p><small>{diag_str}</small></p>
<h3>10+ 物理子项细分对账（漫反射 / 高光 / 1次天空 / 多次弹射 / 透射）</h3>
<table><tr><th style='text-align:left'>物理子项</th><th>EEngine (lum)</th><th>Cycles (lum)</th><th>E / C 比值</th><th>占 Cycles 合计</th><th>带符号误差占比</th></tr>{sub_rows}</table>
{f"<h3>按材质粗糙度 / 金属度 / 清漆分层</h3><table><tr><th style='text-align:left'>BSDF 层</th><th>像素占比</th><th>误差占全图</th>{head}</tr>{cohort_rows}</table>" if cohort_rows else ""}
<h3>按场景物体对账</h3>
<table><tr><th style='text-align:left'>物体</th><th style='text-align:left'>材质</th><th>像素</th><th>误差占全图</th>{head}</tr>{objs}</table>
<img src="{r['pose']}/terms.jpg" style="max-width:100%">"""
        )
    doc = f"""<!doctype html><meta charset="utf-8"><title>分量对账</title>
<style>body{{font:13px system-ui;margin:16px;background:#111;color:#ddd}}table{{border-collapse:collapse;margin:8px 0}}
td,th{{border:1px solid #444;padding:3px 6px;text-align:right}}th{{background:#222}}small{{color:#999}}h3{{margin:14px 0 4px;font-size:14px;color:#bcd}}</style>
<h1>分量对账：EEngine / Cycles（5 主项闭合 + 10+ 物理子项 + 材质分层）</h1>
<p>每格：引擎/Cycles 亮度比；小字：该项占 Cycles 合计的比例 | 该项带符号误差占 Cycles 合计（负 = 引擎偏暗）。引擎分项来自同一帧全光照逐像素分项输出（<code>term_*</code> + <code>term_sun_diff</code> / <code>term_local_diff</code>），跨机位执行确定性缓存清空。闭合：各项之和 / 合计（Cycles 闭合含透射项 <code>TransDir+TransInd</code>）；引擎漂移：同一归因掩码下抓取帧与 240 帧前的亮度比。</p>
<table><tr><th>机位</th>{head}<th>闭合 E / C</th><th>引擎漂移</th></tr>{''.join(rows)}</table>
{''.join(sections)}"""
    open(os.path.join(root, "report.html"), "w", encoding="utf-8").write(doc)


def self_test():
    """Synthetic self-calibration test verifying 10-sub-term closure (incl. transmission) & material cohorts."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        pdir = os.path.join(tmp, "hall")
        t1dir = os.path.join(tmp, "t1")
        cdir = os.path.join(t1dir, "components")
        os.makedirs(pdir)
        os.makedirs(cdir)
        h, w = 16, 16

        def wf(folder, name, arr):
            arr.astype("<f4").tofile(os.path.join(folder, name))
            return {"file": name, "components": arr.shape[-1] if arr.ndim == 3 else 1}

        col = np.full((h, w, 3), 0.5, np.float32)
        sun_dd = np.full((h, w, 3), 0.4, np.float32)
        sun_gd = np.full((h, w, 3), 0.1, np.float32)
        loc_dd = np.full((h, w, 3), 0.2, np.float32)
        loc_gd = np.full((h, w, 3), 0.06, np.float32)
        env_dd = np.full((h, w, 3), 0.16, np.float32)
        env_gd = np.full((h, w, 3), 0.08, np.float32)
        mb_di = np.full((h, w, 3), 0.3, np.float32)
        mb_gi = np.full((h, w, 3), 0.04, np.float32)
        tr_d = np.full((h, w, 3), 0.1, np.float32)
        tr_i = np.full((h, w, 3), 0.02, np.float32)
        emit = np.zeros((h, w, 3), np.float32)

        combined = (sun_dd + loc_dd + env_dd + mb_di) * col + (sun_gd + loc_gd + env_gd + mb_gi) * col + (tr_d + tr_i) * col + emit
        main_planes = {
            "combined": wf(t1dir, "main.combined.f32", combined),
            "diffDir": wf(t1dir, "main.diffDir.f32", sun_dd + loc_dd + env_dd),
            "diffInd": wf(t1dir, "main.diffInd.f32", mb_di),
            "diffCol": wf(t1dir, "main.diffCol.f32", col),
            "glossDir": wf(t1dir, "main.glossDir.f32", sun_gd + loc_gd + env_gd),
            "glossInd": wf(t1dir, "main.glossInd.f32", mb_gi),
            "glossCol": wf(t1dir, "main.glossCol.f32", col),
            "transDir": wf(t1dir, "main.transDir.f32", tr_d),
            "transInd": wf(t1dir, "main.transInd.f32", tr_i),
            "transCol": wf(t1dir, "main.transCol.f32", col),
            "emit": wf(t1dir, "main.emit.f32", emit),
        }
        sun_planes = {
            "diffDir": wf(t1dir, "sun.diffDir.f32", sun_dd),
            "diffCol": wf(t1dir, "sun.diffCol.f32", col),
            "glossDir": wf(t1dir, "sun.glossDir.f32", sun_gd),
            "glossCol": wf(t1dir, "sun.glossCol.f32", col),
        }
        loc_planes = {
            "diffDir": wf(cdir, "local.diffDir.f32", loc_dd),
            "diffCol": wf(cdir, "local.diffCol.f32", col),
            "glossDir": wf(cdir, "local.glossDir.f32", loc_gd),
            "glossCol": wf(cdir, "local.glossCol.f32", col),
        }
        json.dump({"planes": {"main": main_planes, "sun": sun_planes}, "samples": 64}, open(os.path.join(t1dir, "meta.json"), "w"))
        json.dump({"planes": loc_planes, "samples": 64}, open(os.path.join(cdir, "local.meta.json"), "w"))

        # Engine exact match on opaque terms (no trans yet -> ratio 1.0 on every opaque sub-term)
        e_sun = (sun_dd + sun_gd) * col
        e_loc = (loc_dd + loc_gd) * col
        e_di = (env_dd + mb_di) * col
        e_si = (env_gd + mb_gi) * col
        e_all = e_sun + e_loc + e_di + e_si + emit
        for k, a in [("sun", e_sun), ("local", e_loc), ("diffInd", e_di), ("specInd", e_si), ("emit", emit), ("all", e_all), ("localDiff", loc_dd * col)]:
            wf(pdir, f"engine.{k}.f32", a)
        wf(pdir, "engine.sunDiffLum.f32", lum(sun_dd * col))
        rm = np.zeros((h, w, 2), np.float32)
        rm[:8, :, 0] = 0.05  # mirror_smooth
        rm[8:, :, 0] = 0.70  # rough_dielectric
        wf(pdir, "engine.rm.f32", rm)
        wf(pdir, "depth.f32", np.full((h, w), 5.0, np.float32))
        np.ones((h, w), np.uint8).tofile(os.path.join(pdir, "engine.attributed.u8"))
        np.zeros((h, w), np.uint16).tofile(os.path.join(pdir, "objects.u16"))
        json.dump([{"name": "Floor", "material": "Stone", "transparencyMode": 0, "clearcoat": 0}], open(os.path.join(pdir, "objects.json"), "w"))
        json.dump({"id": "hall", "width": w, "height": h, "t1": t1dir}, open(os.path.join(pdir, "pose.json"), "w"))
        json.dump({"drift": 1.0, "isolation": "fast-reset"}, open(os.path.join(pdir, "engine.summary.json"), "w"))

        missing, sub, _ = engine_terms(pdir, h, w)
        assert missing["trans"] is None and missing["media"] is None
        assert "localSpecular" not in sub and "sunSpecularLum" not in sub
        wf(pdir, "engine.sunDiff.f32", sun_dd * col)
        wf(pdir, "engine.sunSpec.f32", sun_gd * col)
        wf(pdir, "engine.localSpec.f32", loc_gd * col)
        res = analyse(pdir)
        assert res["terms"]["trans"]["engine"] is None and res["terms"]["trans"]["ratio"] is None
        assert res["terms"]["trans"]["status"] == "UNCOVERED"
        assert abs(res["closure"]["cycles"] - 1.0) < 1e-5, f"Cycles closure with trans failed: {res['closure']}"
        assert abs(res["closure"]["engine"] - 1.0) < 1e-5, f"Engine closure failed: {res['closure']}"
        for st in ("sunDiffuse", "sunSpecular", "localDiffuse", "localSpecular"):
            assert abs(res["subTerms"][st]["ratio"] - 1.0) < 1e-4, f"Sub-term {st} ratio != 1: {res['subTerms'][st]}"
        assert "mirror_smooth" in res["materialCohorts"] and "rough_dielectric" in res["materialCohorts"]
        assert res["terms"]["specInd"]["p95AbsLog2"] < 1e-5
        assert res["terms"]["specInd"]["p95ChromaErr"] < 1e-5

        # Negative controls:
        # 1) Multi-object boundary with a +150% contact-rim specular leak + top/bottom spatial cancellation + R/B chroma swap
        oid_arr = np.zeros((h, w), np.uint16)
        oid_arr[8:, :] = 1
        oid_arr.tofile(os.path.join(pdir, "objects.u16"))
        json.dump(
            [
                {"name": "Floor", "material": "CoatMetal", "transparencyMode": 0, "clearcoat": 0.9},
                {"name": "Leg", "material": "CoatRough", "transparencyMode": 0, "clearcoat": 0.9},
            ],
            open(os.path.join(pdir, "objects.json"), "w"),
        )
        # Top interior rows 0..4 get ~1.9x specInd (with R/B chroma skew), bottom interior rows 11..15 get 0.1x -> mean cancels, p95 catches!
        e_si_bad = e_si.copy()
        e_si_bad[:5, :, 0] = e_si[:5, :, 0] * 3.2
        e_si_bad[:5, :, 2] = e_si[:5, :, 2] * 0.1
        e_si_bad[11:, :, :] = e_si[11:, :, :] * 0.1
        # Contact rim rows 6..9 get 2.6x specular leak
        e_si_bad[6:10, :, :] = e_si[6:10, :, :] * 2.6
        wf(pdir, "engine.specInd.f32", e_si_bad)
        wf(pdir, "engine.all.f32", e_sun + e_loc + e_di + e_si_bad + emit)
        res_neg = analyse(pdir)
        assert res_neg["contactRim"] is not None and res_neg["contactRim"]["pixels"] > 0, "contactRim band must not be masked out"
        assert res_neg["contactRim"]["terms"]["specInd"]["ratio"] > 2.0, f"contactRim must catch crevice specular leak: {res_neg['contactRim']}"
        assert res_neg["terms"]["specInd"]["p95AbsLog2"] > 1.0, "p95AbsLog2 must catch spatial positive/negative cancellation"
        assert res_neg["terms"]["specInd"]["p95ChromaErr"] > 0.15, "p95ChromaErr must catch chromaticity crosstalk"
        assert "clearcoat_glossy_base" in res_neg["materialCohorts"] and "clearcoat_rough_base" in res_neg["materialCohorts"]

        report(tmp, [res, res_neg])
        assert os.path.exists(os.path.join(tmp, "report.html"))
        print(json.dumps({
            "selfTest": "PASS",
            "closure": res["closure"],
            "cohorts": list(res_neg["materialCohorts"].keys()),
            "contactRimLeakRatio": round(res_neg["contactRim"]["terms"]["specInd"]["ratio"], 3),
        }))


def main():
    if "--self-test" in sys.argv:
        self_test()
        return
    root = sys.argv[1]
    results = []
    for name in sorted(os.listdir(root)):
        d = os.path.join(root, name)
        if os.path.isdir(d) and os.path.exists(os.path.join(d, "pose.json")):
            r = analyse(d)
            results.append(r)
            print(
                json.dumps(
                    {
                        "pose": r["pose"],
                        "closure": r["closure"],
                        "drift": r["engineDrift"],
                        "giSplit": r["giSplit"],
                        "ratio": {t: r["terms"][t]["ratio"] for t in TERMS + ["total"]},
                        "subTermRatio": {k: v["ratio"] for k, v in r["subTerms"].items() if v["ratio"] is not None},
                        "share": {t: r["terms"][t]["shareOfCyclesTotal"] for t in TERMS + ["trans"]},
                        "errShare": {t: r["terms"][t]["signedErrorShare"] for t in TERMS + ["total"]},
                    },
                    ensure_ascii=False,
                )
            )
    json.dump(results, open(os.path.join(root, "ledger.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    report(root, results)


if __name__ == "__main__":
    main()
