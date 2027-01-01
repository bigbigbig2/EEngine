"""
Independent Truth-Lab Comparator: EEngine linear float32 AOVs vs Cycles 32-bit Multilayer EXR.

Audits TWO things explicitly:
  1. Instrument Self-Check (never blindly trust engine debug views!):
     - Does set_lighting_terms alter physical_composite? (prod_composite vs terms_composite)
     - Do term sub-components sum cleanly to term_total?
     - Does term_total match physical_composite on opaque pixels?
  2. Physical Truth Audit vs Independent Cycles EXR:
     - Combined vs prod_composite
     - Diffuse Direct (Diffuse Direct * Diffuse Color) vs (term_sun_diff + term_local_diff)
     - Diffuse Indirect (Diffuse Indirect * Diffuse Color) vs term_diff_ind (= term_env_diff + term_gi_diff)
     - Specular / Glossy ((Glossy Direct + Glossy Indirect) * Glossy Color) vs (term_sun_spec + term_local_spec + term_spec_ind)
     - Emission vs term_emit
     - Transmission vs term_transmission
  Writes linear JSON metrics + fixed-exposure comparison PNG strips ([Cycles | Engine | 4x AbsDiff]).

Usage:
  python tools/truth-lab/compare_truth.py --cycles <cycles.exr> --engine <engine_dir> [--out <report_dir>] [--exposure 1.0] [--roi name:x0,y0,x1,y1 ...]
"""
import argparse
import hashlib
import json
import os

import cv2
import numpy as np
import OpenEXR


def load_exr(path):
    f = OpenEXR.File(path)
    out = {}
    for part in f.parts:
        for name, ch in part.channels.items():
            out[name.replace("ViewLayer.", "")] = np.asarray(ch.pixels, dtype=np.float32)
    return out


def load_engine_channel(engine_dir, manifest, key):
    meta = manifest["channels"].get(key)
    if not meta or not meta.get("available"):
        return None
    raw = np.fromfile(os.path.join(engine_dir, meta["file"]), dtype=np.float32)
    a = raw.reshape((meta["height"], meta["width"], meta["stride"]))
    if not np.isfinite(a).all():
        raise ValueError(f"Non-finite engine channel: {key}")
    return a


def rgb(a):
    return a[..., :3]


def srgb(x):
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)


def to_u8(img_rgb, exposure):
    return (srgb(img_rgb * exposure) * 255.0 + 0.5).astype(np.uint8)


def save_strip(path, cyc_rgb, eng_rgb, exposure, diff_gain=4.0):
    if eng_rgb.shape != cyc_rgb.shape:
        raise ValueError(f"Native comparison shape mismatch: {eng_rgb.shape} vs {cyc_rgb.shape}")
    diff = np.abs(eng_rgb - cyc_rgb) * diff_gain
    strip = np.concatenate([to_u8(cyc_rgb, exposure), to_u8(eng_rgb, exposure), to_u8(diff, exposure)], axis=1)
    cv2.imwrite(path, cv2.cvtColor(strip, cv2.COLOR_RGB2BGR))


def pair_metrics(ref, est, mask=None):
    if ref.shape[:2] != est.shape[:2]:
        raise ValueError(f"Native comparison shape mismatch: {ref.shape} vs {est.shape}")
    if not np.isfinite(ref).all() or not np.isfinite(est).all():
        raise ValueError("Non-finite physical signal; cannot compute a meaningful error")
    r = ref[..., :3]
    e = est[..., :3]
    if mask is not None:
        r = r[mask]
        e = e[mask]
    else:
        r = r.reshape(-1, 3)
        e = e.reshape(-1, 3)
    if r.shape[0] == 0:
        return {"pixels": 0}
    diff = e - r
    abs_d = np.abs(diff)
    r_mean = r.mean(axis=0)
    e_mean = e.mean(axis=0)
    r_lum = float(0.2126 * r_mean[0] + 0.7152 * r_mean[1] + 0.0722 * r_mean[2])
    e_lum = float(0.2126 * e_mean[0] + 0.7152 * e_mean[1] + 0.0722 * e_mean[2])
    rmse = float(np.sqrt(np.mean(diff ** 2)))
    mae = float(np.mean(abs_d))
    p99 = float(np.percentile(abs_d, 99))
    max_err = float(np.max(abs_d))
    return {
        "pixels": int(r.shape[0]),
        "cycles_mean": [round(float(v), 5) for v in r_mean],
        "engine_mean": [round(float(v), 5) for v in e_mean],
        "cycles_lum": round(r_lum, 5),
        "engine_lum": round(e_lum, 5),
        "ratio_eng_over_cyc": round(e_lum / r_lum, 4) if r_lum > 1e-6 else None,
        "bias_lum": round(e_lum - r_lum, 5),
        "rmse": round(rmse, 5),
        "mae": round(mae, 5),
        "p99_abs": round(p99, 5),
        "max_abs": round(max_err, 5),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cycles", required=True)
    ap.add_argument("--engine", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--exposure", type=float, default=1.0)
    ap.add_argument("--roi", action="append", default=[])
    a = ap.parse_args()

    out_dir = a.out or a.engine
    if os.path.exists(os.path.join(out_dir, "truth_report.json")):
        raise FileExistsError("Refusing to replace an existing physical receipt")
    os.makedirs(out_dir, exist_ok=True)
    cyc = load_exr(a.cycles)
    with open(os.path.join(a.engine, "engine_manifest.json"), "r", encoding="utf-8") as f:
        man = json.load(f)

    if man.get("status") != "OBSERVED" or not man.get("evidence", {}).get("sameSource"):
        raise ValueError("Current engine observation must be complete and source-bound")
    receipt_path = os.path.join(os.path.dirname(a.cycles), "cycles_receipt.json")
    with open(receipt_path, "r", encoding="utf-8") as f:
        reference_receipt = json.load(f)
    scene_path = man["sourceScene"]["path"]
    with open(scene_path, "rb") as f:
        scene_bytes = f.read()
    if hashlib.sha256(scene_bytes).hexdigest() != man["sourceScene"]["sha256"]:
        raise ValueError("Scene source changed since engine capture")
    if json.loads(scene_bytes) != reference_receipt["scene"]:
        raise ValueError("Reference and production did not render the identical scene specification")

    def eng(k):
        return load_engine_channel(a.engine, man, k)

    prod = eng("prod_composite")
    terms_comp = eng("terms_composite")
    t_total = eng("term_total")
    t_emit = eng("term_emit")
    t_sun = eng("term_sun")
    t_sun_d = eng("term_sun_diff")
    t_sun_s = eng("term_sun_spec")
    t_loc = eng("term_local")
    t_loc_d = eng("term_local_diff")
    t_loc_s = eng("term_local_spec")
    t_di = eng("term_diff_ind")
    t_env_d = eng("term_env_diff")
    t_gi_d = eng("term_gi_diff")
    t_si = eng("term_spec_ind")
    t_env_s = eng("term_env_spec")
    t_gi_s = eng("term_gi_spec")
    t_trans = eng("term_transmission")

    # Mask of deferred-covered pixels (alpha > 0.5 in term_total).
    cov_mask = (t_total[..., 3] > 0.5) if (t_total is not None and t_total.shape[-1] >= 4) else None

    # 1. INSTRUMENT SELF-CHECK
    instrument = {}
    if prod is not None and terms_comp is not None:
        instrument["terms_variant_vs_prod_composite"] = pair_metrics(prod, terms_comp)
    if all(x is not None for x in [t_total, t_emit, t_sun, t_loc, t_di, t_si]):
        rebuilt = rgb(t_emit) + rgb(t_sun) + rgb(t_loc) + rgb(t_di) + rgb(t_si)
        instrument["sum_of_5_terms_vs_term_total"] = pair_metrics(t_total, rebuilt, cov_mask)
    if t_total is not None and prod is not None:
        instrument["term_total_vs_prod_composite_on_covered"] = pair_metrics(prod, t_total, cov_mask)
    if all(x is not None for x in [t_di, t_env_d, t_gi_d]):
        instrument["env_diff_plus_gi_diff_vs_diff_ind"] = pair_metrics(t_di, rgb(t_env_d) + rgb(t_gi_d), cov_mask)
    if all(x is not None for x in [t_sun, t_sun_d, t_sun_s]):
        instrument["sun_diff_plus_sun_spec_vs_sun"] = pair_metrics(t_sun, rgb(t_sun_d) + rgb(t_sun_s), cov_mask)

    # 2. CYCLES GROUND-TRUTH CHANNELS
    cyc_comb = cyc["Combined"][..., :3]
    dc = cyc["Diffuse Color"][..., :3]
    gc = cyc["Glossy Color"][..., :3]
    tc = cyc["Transmission Color"][..., :3]
    cyc_diff_dir = cyc["Diffuse Direct"][..., :3] * dc
    cyc_diff_ind = cyc["Diffuse Indirect"][..., :3] * dc
    cyc_glossy_dir = cyc["Glossy Direct"][..., :3] * gc
    cyc_glossy_ind = cyc["Glossy Indirect"][..., :3] * gc
    cyc_glossy_all = cyc_glossy_dir + cyc_glossy_ind
    cyc_trans = (cyc["Transmission Direct"][..., :3] + cyc["Transmission Indirect"][..., :3]) * tc
    cyc_emit = cyc["Emission"][..., :3]

    # Build ROI list (always includes full frame + covered opaque surface mask).
    h, w, _ = cyc_comb.shape
    rois = [("full", None)]
    if cov_mask is not None:
        rois.append(("opaque_surface", cov_mask))
    for spec in a.roi:
        name, coords = spec.split(":")
        x0, y0, x1, y1 = [int(v) for v in coords.split(",")]
        m = np.zeros((h, w), dtype=bool)
        m[y0:y1, x0:x1] = True
        rois.append((name, m))

    comparison = {}
    for rname, mask in rois:
        entry = {}
        if prod is not None:
            entry["combined_vs_prod"] = pair_metrics(cyc_comb, prod, mask)
        if t_sun_d is not None and t_loc_d is not None and t_env_d is not None:
            # Cycles Diffuse Direct = direct lights (sun+local) + 0-bounce direct sky!
            entry["cyc_diff_direct_vs_eng_sun_local_env"] = pair_metrics(
                cyc_diff_dir, rgb(t_sun_d) + rgb(t_loc_d) + rgb(t_env_d), mask
            )
            entry["eng_sun_diff_lum"] = pair_metrics(cyc_diff_dir, rgb(t_sun_d), mask)
            entry["eng_local_diff_lum"] = pair_metrics(cyc_diff_dir, rgb(t_loc_d), mask)
            entry["eng_env_diff_lum"] = pair_metrics(cyc_diff_dir, rgb(t_env_d), mask)
        if t_gi_d is not None:
            # Cycles Diffuse Indirect = pure 1+ bounce surface-to-surface GI (no direct sky)!
            entry["cyc_diff_indirect_vs_eng_gi_diff"] = pair_metrics(cyc_diff_ind, t_gi_d, mask)
        if t_di is not None and t_sun_d is not None and t_loc_d is not None:
            entry["total_diffuse_vs_eng_total_diffuse"] = pair_metrics(
                cyc_diff_dir + cyc_diff_ind, rgb(t_sun_d) + rgb(t_loc_d) + rgb(t_di), mask
            )
        if t_si is not None and t_sun_s is not None and t_loc_s is not None:
            entry["cyc_glossy_all_vs_eng_spec_all"] = pair_metrics(
                cyc_glossy_all, rgb(t_sun_s) + rgb(t_loc_s) + rgb(t_si), mask
            )
            if t_env_s is not None:
                entry["cyc_glossy_direct_vs_eng_direct_plus_env_spec"] = pair_metrics(
                    cyc_glossy_dir, rgb(t_sun_s) + rgb(t_loc_s) + rgb(t_env_s), mask
                )
            if t_gi_s is not None:
                entry["cyc_glossy_indirect_vs_eng_gi_spec"] = pair_metrics(cyc_glossy_ind, t_gi_s, mask)
        if t_emit is not None and float(cyc_emit.max()) > 1e-5:
            entry["emit_vs_term_emit"] = pair_metrics(cyc_emit, t_emit, mask)
        if t_trans is not None and float(cyc_trans.max()) > 1e-5:
            entry["transmission_vs_term_transmission"] = pair_metrics(cyc_trans, t_trans, mask)
        # Also report ablation diffs if present
        for ab_id, ab_meta in man.get("ablations", {}).items():
            if ab_meta.get("available"):
                raw = np.fromfile(os.path.join(a.engine, ab_meta["file"]), dtype=np.float32).reshape(
                    (ab_meta["height"], ab_meta["width"], ab_meta["stride"])
                )
                entry[f"ablate_{ab_id}_vs_cycles"] = pair_metrics(cyc_comb, raw, mask)
                if prod is not None:
                    entry[f"ablate_{ab_id}_delta_from_prod"] = pair_metrics(raw, prod, mask)
        comparison[rname] = entry

    # Save visual strips (exact 1:1 Cycles<->EEngine semantics!)
    if prod is not None:
        save_strip(os.path.join(out_dir, "strip_combined.png"), cyc_comb, rgb(prod), a.exposure)
    if t_sun_d is not None and t_loc_d is not None and t_env_d is not None:
        save_strip(
            os.path.join(out_dir, "strip_diff_direct_plus_sky.png"),
            cyc_diff_dir,
            rgb(t_sun_d) + rgb(t_loc_d) + rgb(t_env_d),
            a.exposure,
        )
    if t_gi_d is not None:
        save_strip(os.path.join(out_dir, "strip_pure_bounce_gi.png"), cyc_diff_ind, rgb(t_gi_d), a.exposure)
    if t_si is not None and t_sun_s is not None and t_loc_s is not None:
        save_strip(
            os.path.join(out_dir, "strip_glossy_all.png"),
            cyc_glossy_all,
            rgb(t_sun_s) + rgb(t_loc_s) + rgb(t_si),
            a.exposure,
        )
    if t_gi_s is not None:
        save_strip(os.path.join(out_dir, "strip_glossy_indirect.png"), cyc_glossy_ind, rgb(t_gi_s), a.exposure)
    if t_trans is not None and float(cyc_trans.max()) > 1e-5:
        save_strip(os.path.join(out_dir, "strip_transmission.png"), cyc_trans, rgb(t_trans), a.exposure)
    if prod is not None and terms_comp is not None:
        save_strip(os.path.join(out_dir, "strip_prod_vs_terms.png"), rgb(terms_comp), rgb(prod), a.exposure)

    with open(a.cycles, "rb") as f:
        reference_sha = hashlib.file_digest(f, "sha256").hexdigest()
    with open(os.path.join(a.engine, "engine_manifest.json"), "rb") as f:
        engine_sha = hashlib.file_digest(f, "sha256").hexdigest()
    report = {
        "scene": man["scene"],
        "qualification": "INDEPENDENT_MATCHED_SCENE_OBSERVATION_NOT_FORMAL_C",
        "production_result": "combined_vs_prod is from the pure production capture",
        "attribution_result": "UNPAIRED_DIAGNOSTIC_VARIANT_NOT_PRODUCTION_QUALIFIED",
        "attribution_limit": "The lighting-terms variant was captured on later frames; report its disagreement but do not assign its terms to the pure production frame or treat counterfactual transmission deltas as signed physical light.",
        "reference": {"path": a.cycles, "sha256": reference_sha, "samples": reference_receipt.get("samples"), "bounces": reference_receipt.get("bounces"), "blender": reference_receipt.get("blender")},
        "engine_manifest_sha256": engine_sha,
        "comparison_exposure": a.exposure,
        "instrument_audit": instrument,
        "comparison": comparison,
        "transport_availability": man.get("transportAvailability"),
        "historical_gi_evidence": man.get("giEvidence"),
        "console_errors": man.get("consoleErrors", []),
    }
    report_path = os.path.join(out_dir, "truth_report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, allow_nan=False)

    print(f"=== TRUTH AUDIT: {man['scene']} ===")
    print("-- Instrument Self-Check --")
    for k, v in instrument.items():
        print(f"  {k:44s} rmse={v.get('rmse')} max={v.get('max_abs')} eng={v.get('engine_lum')} ref={v.get('cycles_lum')}")
    for rname, entry in comparison.items():
        print(f"-- ROI: {rname} --")
        for k, v in entry.items():
            if not k.startswith("ablate_") or rname == "opaque_surface":
                print(
                    f"  {k:44s} cyc={v.get('cycles_lum')} eng={v.get('engine_lum')} "
                    f"ratio={v.get('ratio_eng_over_cyc')} rmse={v.get('rmse')}"
                )
    print("Report:", report_path)


main()
