#!/usr/bin/env python3
"""
Judge-tier reference floor in GATE units (refactoring plan V2 §2.9 R0b / Q14).

t1-seed-noise.mjs reports the Cycles self-noise as an RGB relative MAD, which is not the unit the parity gate uses.
This tool scores two independent-seed (or two disjoint multi-seed ensemble) Cycles references against each other with
the SAME FLIP / ColorVideoVDP setup and viewing geometry as compare-metrics.py, so the gate's resolving power is
known before any engine result is read against it:

  seedPair    FLIP (mean, median, p95, <0.1) / JOD of Cycles B against Cycles A (both through the engine display transform)
  engine      engine against each reference (engine image of run A)
  resolvable  whether the gate thresholds (jodMin, flipMeanMax, flipMedianMax, flipBelow01Min) sit outside the
              reference-pair floor.

Usage: python t1-judge-floor.py <compare-dir A> <compare-dir B> [--out file.json] [--thresholds file]
Exit: 0 measured, 2 INVALID (identity mismatch or overlapping seeds), 3 error.
"""
import argparse
import importlib.util
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("compare_metrics", os.path.join(HERE, "compare-metrics.py"))
cm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cm)

IGNORED_META = {"seed", "renderSeconds", "outputs", "planes"}


def ref_identity(cycles_rec):
    ens = cycles_rec.get("seedEnsemble")
    if isinstance(ens, dict) and isinstance(ens.get("seeds"), list) and isinstance(ens.get("dirs"), list) and ens["dirs"]:
        seeds = [int(s) for s in ens["seeds"]]
        _, cfg0 = single_dir_identity(ens["dirs"][0])
        for d in ens["dirs"][1:]:
            _, cfg_k = single_dir_identity(d)
            if cfg_k != cfg0:
                diff = sorted(k for k in set(cfg0) | set(cfg_k) if cfg0.get(k) != cfg_k.get(k))
                raise ValueError(f"ensemble member identity differs: {diff}")
        return seeds, {**cfg0, "seedCount": len(seeds)}
    seed, cfg = single_dir_identity(cycles_rec["dir"])
    return [seed], {**cfg, "seedCount": 1}


def single_dir_identity(dir_):
    with open(os.path.join(dir_, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)
    cfg = {k: v for k, v in meta.items() if k not in IGNORED_META}
    if isinstance(cfg.get("settings"), dict):
        cfg["settings"] = {k: v for k, v in cfg["settings"].items() if k != "seed"}
    return meta.get("seed"), cfg


def stats(ref, test):
    mean, err, _ = cm.flip_ldr(ref, test)
    return {
        "flipMean": round(mean, 4),
        "flipMedian": round(float(np.median(err)), 4),
        "flipP95": round(float(np.percentile(err, 95)), 4),
        "flipBelow01": round(float((err < 0.1).mean()), 4),
        "jod": cm.jod(ref, test),
    }


def pose_entry(summary, pid):
    rows = [p for p in summary.get("poses", []) if p.get("id") == pid]
    return rows[0] if len(rows) == 1 else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("a")
    ap.add_argument("b")
    ap.add_argument("--out", default="")
    ap.add_argument("--thresholds", default="")
    ap.add_argument("--max-floor-flip", type=float, default=0.025)
    ap.add_argument("--min-floor-jod", type=float, default=9.75)
    args = ap.parse_args()
    cm.VIEW = cm.vg.require()
    th = dict(cm.DEFAULT_PARITY_THRESHOLDS)
    if args.thresholds and os.path.exists(args.thresholds):
        with open(args.thresholds, encoding="utf-8") as f:
            raw = json.load(f)
            th.update(raw.get("parity", {}) if isinstance(raw.get("parity"), dict) else {})
    roots = [os.path.abspath(args.a), os.path.abspath(args.b)]
    sums = []
    for r in roots:
        with open(os.path.join(r, "summary.json"), encoding="utf-8") as f:
            sums.append(json.load(f))
    ids = [p["id"] for p in sums[0].get("poses", []) if pose_entry(sums[1], p["id"])]
    poses, statuses = {}, []
    for pid in ids:
        ea, eb = pose_entry(sums[0], pid), pose_entry(sums[1], pid)
        try:
            sa, ia = ref_identity(ea["cycles"])
            sb, ib = ref_identity(eb["cycles"])
            if set(sa) & set(sb):
                raise ValueError(f"not independent: overlapping seeds {sorted(set(sa) & set(sb))}")
            if ia != ib:
                diff = sorted(k for k in set(ia) | set(ib) if ia.get(k) != ib.get(k))
                raise ValueError(f"reference identity differs beyond seed: {diff}")
            ca = cm.load_rgb(os.path.join(roots[0], pid, "cycles.png"))
            cb = cm.load_rgb(os.path.join(roots[1], pid, "cycles.png"))
            eng = cm.load_rgb(os.path.join(roots[0], pid, "engine.png"))
            if ca is None or cb is None or eng is None:
                raise ValueError("cycles.png / engine.png missing")
            pair = stats(ca, cb)
            vs_a, vs_b = stats(ca, eng), stats(cb, eng)
            jod_ok = isinstance(pair["jod"], (int, float))
            med_cap = th.get("flipMedianMax", th["flipMeanMax"])
            resolvable = {
                "jod": bool(jod_ok and pair["jod"] > th["jodMin"]),
                "flipMean": pair["flipMean"] < th["flipMeanMax"],
                "flipMedian": pair["flipMedian"] < med_cap,
                "flipBelow01": pair["flipBelow01"] > th["flipBelow01Min"],
            }
            half_gate = {
                "jod": bool(jod_ok and pair["jod"] >= args.min_floor_jod),
                "flipMean": pair["flipMean"] <= args.max_floor_flip,
                "flipMedian": pair["flipMedian"] <= args.max_floor_flip,
            }
            poses[pid] = {
                "status": "PASS",
                "seeds": [sa[0], sb[0]] if len(sa) == 1 and len(sb) == 1 else [sa, sb],
                "tier": ia.get("tier"),
                "materialModel": ia.get("materialModel", "legacy"),
                "samples": ia.get("samples"),
                "effectiveSamples": int(ia.get("samples", 0)) * int(ia.get("seedCount", 1)),
                "seedPair": pair,
                "engineVsSeedA": vs_a,
                "engineVsSeedB": vs_b,
                "resolvable": resolvable,
                "gateResolvable": all(resolvable.values()),
                "halfGateFloor": {"maxFloorFlip": args.max_floor_flip, "minFloorJod": args.min_floor_jod, "checks": half_gate},
                "halfGateResolvable": all(half_gate.values()),
            }
            statuses.append("PASS")
        except Exception as e:  # identity problems are INVALID, never a silent pass
            poses[pid] = {"status": "INVALID", "reason": str(e)}
            statuses.append("INVALID")
        print(json.dumps({"pose": pid, **poses[pid]}, ensure_ascii=False), flush=True)
    status = "INVALID" if (not statuses or "INVALID" in statuses) else "PASS"
    out = {
        "protocol": "eengine-r0b-judge-floor-v2",
        "status": status,
        "runs": roots,
        "thresholds": th,
        "viewingGeometry": cm.VIEW[1],
        "poses": poses,
    }
    path = args.out or os.path.join(os.path.dirname(os.path.dirname(HERE)), ".local", "validation", "r0b-q14-judge-floor.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print(json.dumps({"stage": "done", "status": status, "out": path}, ensure_ascii=False))
    sys.exit(0 if status == "PASS" else 2)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        print(json.dumps({"stage": "error", "error": str(e)}, ensure_ascii=False))
        sys.exit(3)
